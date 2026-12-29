/**
 * HyperionCtlClient - Native NDJSON control client for Hyperion (`hyperionctl/1.0`)
 *
 * Implements `VMControlClient` so `VMLifecycle`, `EventHandler`, `StateSync`,
 * `InstallationMonitor`, `UnattendedInstaller`, and `Infinization` work identically
 * against Hyperion VMs without QMP.
 *
 * Wire format (`hyperionctl/1.0` over AF_UNIX SOCK_STREAM, newline-delimited JSON):
 * - Request:  {"id":"<id>","op":"<op>", ...}\n
 * - Response: {"protocol":"hyperionctl/1.0","id":"<id>","ok":true,"result":{...}}\n
 *         or: {"protocol":"hyperionctl/1.0","id":"<id>","ok":false,"error":"..."}\n
 * - Events:   {"protocol":"hyperionctl/1.0","event":"HELLO|SHUTDOWN|POWERDOWN|RESET|STOP|RESUME|SUSPEND|WAKEUP|frame_ready","data":{...},"ts":<epoch_ms>}\n
 */

import { EventEmitter } from 'events'
import * as net from 'net'
import { Debugger } from '../utils/debug'
import type {
  QMPClientOptions,
  QMPStatusInfo,
  QMPVMStatus,
  QMPCpuInfo,
  QMPBlockInfo,
  QMPBalloonInfo,
  QMPTimestamp
} from '../types/qmp.types'
import type { VMControlClient } from './HypervisorBackend'

const DEFAULT_OPTIONS: Required<QMPClientOptions> = {
  connectTimeout: 5000,
  commandTimeout: 30000,
  reconnect: false,
  reconnectDelay: 1000,
  maxReconnectAttempts: 3
}

interface PendingCommand<T = unknown> {
  resolve: (value: T) => void
  reject: (error: Error) => void
  timeout: NodeJS.Timeout
}

interface HyperionCtlResponse {
  protocol?: string
  id?: string
  ok?: boolean
  result?: unknown
  error?: string
}

interface HyperionCtlEvent {
  protocol?: string
  event: string
  data?: unknown
  ts?: number
}

export interface HyperionNetFirewallStats {
  enabled: boolean
  embedded_dhcp: boolean
  assigned_ip: string
  tx_forwarded: number
  tx_dropped: number
  tx_dhcp_replied: number
  rx_forwarded: number
  rx_dropped: number
  fw_allowed: number
  fw_denied: number
  conntrack_active: number
  quota_tx_used: number
  quota_rx_used: number
  quota_drops: number
}

export interface HyperionNetAuditTail {
  count: number
  entries: Array<Record<string, unknown>>
}

export interface HyperionFramebufferInfo {
  shm_path: string
  magic: string
  version: number
  width: number
  height: number
  stride: number
  pixel_format: 'bgra' | 'rgba' | string
  dirty_seq: number
  enabled: boolean
}

export interface HyperionShmDeviceInfo {
  id: string
  path: string
  ctrl_gpa?: number
  shm_gpa?: number
  size_bytes?: number
  mapped?: boolean
  /** @deprecated Use `shm_gpa` */
  bar2_gpa?: number
  enabled?: boolean
}

export interface HyperionShmInfo {
  shm_devices: HyperionShmDeviceInfo[]
  vsock_cid: number
  vsock_present?: boolean
}

export interface HyperionHelloInfo {
  version?: string
  vm_id?: string
  capabilities?: string[]
}

const VALID_QMP_STATUSES: ReadonlySet<string> = new Set([
  'running',
  'paused',
  'shutdown',
  'inmigrate',
  'postmigrate',
  'prelaunch',
  'finish-migrate',
  'restore-vm',
  'suspended',
  'watchdog',
  'guest-panicked',
  'io-error',
  'colo'
])

function normalizeHyperionState (state: unknown, running?: boolean): QMPVMStatus {
  const s = typeof state === 'string' ? state.trim().toLowerCase() : ''
  if (s === 'stopped' || s === 'off' || s === 'exited' || s === 'halted') {
    return 'shutdown'
  }
  if (s === 'created' || s === 'starting' || s === 'booting') {
    return 'prelaunch'
  }
  if (s === 'panicked') {
    return 'guest-panicked'
  }
  if (VALID_QMP_STATUSES.has(s)) {
    return s as QMPVMStatus
  }
  return running ? 'running' : 'paused'
}

function toQmpTimestamp (tsMs?: number): QMPTimestamp {
  const ms = typeof tsMs === 'number' && Number.isFinite(tsMs) && tsMs >= 0 ? tsMs : Date.now()
  const seconds = Math.floor(ms / 1000)
  const microseconds = Math.floor((ms % 1000) * 1000)
  return { seconds, microseconds }
}

export class HyperionCtlClient extends EventEmitter implements VMControlClient {
  private static readonly DISCONNECT_TIMEOUT_MS = 5000
  private static readonly MAX_BUFFER_BYTES = 16 * 1024 * 1024

  private socket: net.Socket | null = null
  private connected: boolean = false
  private socketPath: string
  private options: Required<QMPClientOptions>
  private commandId: number = 0
  private pendingCommands: Map<string, PendingCommand> = new Map()
  private debug: Debugger
  private buffer: string = ''
  private helloInfo: HyperionHelloInfo | null = null
  private reconnectAttempts: number = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private intentionallyClosed: boolean = false
  private connectPromise: Promise<void> | null = null

  constructor (socketPath: string, options?: QMPClientOptions) {
    super()
    this.socketPath = socketPath
    this.options = { ...DEFAULT_OPTIONS, ...options }
    this.debug = new Debugger('hyperion-ctl-client')
  }

  public async connect (): Promise<void> {
    if (this.connected) {
      return
    }
    if (this.intentionallyClosed) {
      throw new Error('HyperionCtl client has been disconnected')
    }
    if (this.connectPromise) {
      return this.connectPromise
    }

    this.debug.log(`Connecting to HyperionCtl socket ${this.socketPath}`)

    const promise = new Promise<void>((resolve, reject) => {
      let settled = false

      const timeout = setTimeout(() => {
        this.cleanup()
        if (!settled) {
          settled = true
          reject(new Error(`HyperionCtl connection timeout after ${this.options.connectTimeout}ms`))
        }
      }, this.options.connectTimeout)

      if (this.socket) {
        this.socket.removeAllListeners()
        this.socket.destroy()
        this.socket = null
      }

      const sock = net.createConnection(this.socketPath)
      this.socket = sock

      sock.on('error', (err: NodeJS.ErrnoException) => {
        const message = this.getErrorMessage(err)
        this.debug.log('error', message)
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          this.cleanup()
          reject(new Error(message))
        }
      })

      sock.once('connect', () => {
        clearTimeout(timeout)
        this.connected = true
        this.reconnectAttempts = 0
        this.debug.log('HyperionCtl socket connected and ready')
        if (!settled) {
          settled = true
          resolve()
        }
      })

      sock.on('data', (data: Buffer) => this.handleData(data))
      sock.on('close', () => this.handleDisconnect())
    }).finally(() => {
      if (this.connectPromise === promise) {
        this.connectPromise = null
      }
    })

    this.connectPromise = promise
    return promise
  }

  public async disconnect (): Promise<void> {
    this.intentionallyClosed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    if (!this.socket) {
      return
    }

    for (const [id, pending] of this.pendingCommands) {
      clearTimeout(pending.timeout)
      pending.reject(new Error('HyperionCtl client disconnected'))
      this.pendingCommands.delete(id)
    }

    if (!this.socket || this.socket.destroyed || !this.connected) {
      this.cleanup()
      return
    }

    return new Promise((resolve) => {
      if (!this.socket || this.socket.destroyed) {
        this.cleanup()
        resolve()
        return
      }
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.cleanup()
        resolve()
      }
      const timer = setTimeout(finish, HyperionCtlClient.DISCONNECT_TIMEOUT_MS)
      timer.unref?.()
      this.socket.once('close', finish)
      this.socket.end()
    })
  }

  public isConnected (): boolean {
    return this.connected
  }

  public isReconnecting (): boolean {
    return (
      this.options.reconnect &&
      !this.intentionallyClosed &&
      this.reconnectAttempts < this.options.maxReconnectAttempts
    )
  }

  public getHelloInfo (): HyperionHelloInfo | null {
    return this.helloInfo
  }

  /**
   * Sends a native `hyperionctl/1.0` request: `{"id":"...","op":"<op>", ...args}\n`.
   */
  public async call<T = unknown> (op: string, args?: Record<string, unknown>): Promise<T> {
    if (!this.connected || !this.socket) {
      throw new Error('Not connected to HyperionCtl socket')
    }

    const id = String(++this.commandId)
    const payload: Record<string, unknown> = {
      ...(args ?? {}),
      id,
      op
    }

    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingCommands.delete(id)
        const error = new Error(`HyperionCtl op '${op}' timed out after ${this.options.commandTimeout}ms`)
        this.debug.log('error', error.message)
        reject(error)
      }, this.options.commandTimeout)

      this.pendingCommands.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timeout
      })

      try {
        this.socket!.write(JSON.stringify(payload) + '\n')
        this.debug.log(`Sent HyperionCtl op: ${op} (id: ${id})`)
      } catch (err) {
        clearTimeout(timeout)
        this.pendingCommands.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  /**
   * Executes either a native HyperionCtl `vm.*` op or a mapped QMP command name.
   */
  public async execute<T = unknown> (command: string, args?: Record<string, unknown>): Promise<T> {
    switch (command) {
      case 'query-status':
        return (await this.queryStatus()) as unknown as T
      case 'system_powerdown':
        await this.powerdown()
        return {} as T
      case 'system_reset':
        await this.reset()
        return {} as T
      case 'stop':
        await this.stop()
        return {} as T
      case 'cont':
        await this.cont()
        return {} as T
      case 'quit':
        await this.quit()
        return {} as T
      case 'query-cpus-fast':
        return (await this.queryCpus()) as unknown as T
      case 'query-block':
        return (await this.queryBlock()) as unknown as T
      case 'balloon':
        await this.balloon(Number(args?.value ?? 0))
        return {} as T
      case 'query-balloon':
        return (await this.queryBalloon()) as unknown as T
      case 'eject':
        await this.eject(String(args?.device ?? ''), args?.force as boolean | undefined)
        return {} as T
      default:
        return this.call<T>(command, args)
    }
  }

  // ===========================================================================
  // VMControlClient Lifecycle Methods
  // ===========================================================================

  public async queryStatus (): Promise<QMPStatusInfo> {
    const raw = await this.call<Record<string, unknown>>('vm.status')
    const rawRunning = typeof raw?.running === 'boolean' ? raw.running : undefined
    const status = normalizeHyperionState(raw?.state ?? raw?.status, rawRunning)
    const running = rawRunning ?? status === 'running'
    return {
      running,
      singlestep: false,
      status
    }
  }

  public async powerdown (): Promise<void> {
    await this.call('vm.powerdown')
  }

  public async reset (): Promise<void> {
    await this.call('vm.reset')
  }

  public async stop (): Promise<void> {
    await this.call('vm.pause')
  }

  public async cont (): Promise<void> {
    await this.call('vm.resume')
  }

  public async quit (options?: { ignoreErrors?: boolean }): Promise<void> {
    try {
      await this.call('vm.stop')
    } catch (err) {
      const errCode = (err as NodeJS.ErrnoException).code
      const message = err instanceof Error ? err.message : 'Unknown error'
      const expectedShutdownErrors = ['EAGAIN', 'ECONNREFUSED', 'ENOENT', 'EPIPE', 'ENOTCONN']
      if (expectedShutdownErrors.includes(errCode ?? '')) {
        this.debug.log('debug', `Expected socket error during vm.stop: ${errCode} - ${message}`)
        return
      }
      if (options?.ignoreErrors) {
        this.debug.log('warn', `Ignoring vm.stop error: ${message}`)
        return
      }
      throw err
    }
  }

  public async eject (device: string, force?: boolean): Promise<void> {
    // Map legacy QEMU IDE CD-ROM device names to Hyperion's canonical 'cdrom0'.
    const mappedDevice = (device === 'ide1-cd0' || device === 'ide0-cd0') ? 'cdrom0' : device
    const args: Record<string, unknown> = { device: mappedDevice }
    if (force !== undefined) {
      args.force = force
    }
    await this.call('vm.media_eject', args)
  }

  public async insertMedia (device: string, mediaPath: string): Promise<void> {
    await this.call('vm.media_insert', { device, path: mediaPath })
  }

  public async queryCpus (): Promise<QMPCpuInfo[]> {
    const raw = await this.call<{ vcpus?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>>('vm.vcpus')
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.vcpus) ? raw.vcpus : [])
    return list.map((cpu, idx) => ({
      'cpu-index': typeof cpu.vcpu_id === 'number' ? cpu.vcpu_id : idx,
      'qom-path': `/machine/vcpu/${typeof cpu.vcpu_id === 'number' ? cpu.vcpu_id : idx}`,
      'thread-id': typeof cpu.thread_id === 'number' ? cpu.thread_id : 0
    }))
  }

  public async queryBlock (): Promise<QMPBlockInfo[]> {
    const raw = await this.call<{ blocks?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>>('vm.block_list')
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.blocks) ? raw.blocks : [])
    return list.map((b) => {
      const insertedRaw = b.inserted as Record<string, unknown> | null | undefined
      return {
        device: String(b.device ?? b.id ?? ''),
        type: String(b.type ?? (b.removable ? 'cdrom' : 'disk')),
        removable: Boolean(b.removable),
        locked: Boolean(b.locked),
        tray_open: typeof b.tray_open === 'boolean' ? b.tray_open : undefined,
        inserted: insertedRaw
          ? {
              file: String(insertedRaw.file ?? insertedRaw.path ?? ''),
              ro: Boolean(insertedRaw.ro ?? insertedRaw.readonly ?? false),
              drv: String(insertedRaw.drv ?? insertedRaw.format ?? 'raw'),
              encrypted: Boolean(insertedRaw.encrypted ?? false)
            }
          : undefined
      }
    })
  }

  public async balloon (valueBytes: number): Promise<void> {
    const targetMib = Math.max(0, Math.round(valueBytes / (1024 * 1024)))
    await this.call('vm.balloon', {
      target_bytes: valueBytes,
      target_mib: targetMib
    })
  }

  public async queryBalloon (): Promise<QMPBalloonInfo> {
    const raw = await this.call<Record<string, unknown>>('vm.balloon_info')
    let actual = 0
    if (typeof raw?.actual_bytes === 'number') {
      actual = raw.actual_bytes
    } else if (typeof raw?.actual === 'number') {
      actual = raw.actual
    } else if (typeof raw?.actual_mib === 'number') {
      actual = raw.actual_mib * 1024 * 1024
    } else if (typeof raw?.actual_pages === 'number') {
      actual = raw.actual_pages * 4096
    }
    return { actual }
  }

  // ===========================================================================
  // Native HyperionCtl Helpers (Display / Input / SHM / Stats)
  // ===========================================================================

  public async framebufferInfo (): Promise<HyperionFramebufferInfo> {
    return this.call<HyperionFramebufferInfo>('vm.framebuffer_info')
  }

  public async shmInfo (): Promise<HyperionShmInfo> {
    return this.call<HyperionShmInfo>('vm.shm_info')
  }

  public async stats (): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>('vm.stats')
  }

  public async setDisplaySize (width: number, height: number): Promise<void> {
    await this.call('vm.set_display_size', { width, height })
  }

  public async injectInput (payload: Record<string, unknown>): Promise<void> {
    await this.call('vm.inject_input', payload)
  }

  // ===========================================================================
  // Native HyperionCtl Network Security, Firewall & Quota Controls
  // ===========================================================================

  public async netFirewallStats (): Promise<HyperionNetFirewallStats> {
    return this.call<HyperionNetFirewallStats>('net.firewall.stats')
  }

  public async netFirewallAuditTail (limit: number = 64): Promise<HyperionNetAuditTail> {
    return this.call<HyperionNetAuditTail>('net.firewall.audit_tail', { limit })
  }

  public async setNetFirewallPolicy (options: {
    defaultDeny: boolean
    blockQuic443?: boolean
  }): Promise<HyperionNetFirewallStats> {
    return this.call<HyperionNetFirewallStats>('net.firewall.set_policy', {
      default_deny: options.defaultDeny,
      block_quic_443: options.blockQuic443 === true
    })
  }

  public async updateNetQuota (options: {
    txLimitBytes?: number
    rxLimitBytes?: number
    totalLimitBytes?: number
    alertOnly?: boolean
    resetUsage?: boolean
  }): Promise<HyperionNetFirewallStats> {
    return this.call<HyperionNetFirewallStats>('net.quota.update', {
      tx_limit_bytes: options.txLimitBytes ?? 0,
      rx_limit_bytes: options.rxLimitBytes ?? 0,
      total_limit_bytes: options.totalLimitBytes ?? 0,
      alert_only: options.alertOnly === true,
      reset_usage: options.resetUsage === true
    })
  }

  public async updateNetRateLimits (options: {
    txBytesPerSec?: number
    rxBytesPerSec?: number
    maxTxPps?: number
    maxSynPps?: number
    maxBumPps?: number
  }): Promise<HyperionNetFirewallStats> {
    return this.call<HyperionNetFirewallStats>('net.qos.update', {
      tx_bytes_per_sec: options.txBytesPerSec ?? 0,
      rx_bytes_per_sec: options.rxBytesPerSec ?? 0,
      max_tx_pps: options.maxTxPps ?? 0,
      max_syn_pps: options.maxSynPps ?? 0,
      max_bum_pps: options.maxBumPps ?? 0
    })
  }

  // ===========================================================================
  // Wire Parsing & Reconnection
  // ===========================================================================

  private handleData (data: Buffer): void {
    if (Buffer.byteLength(this.buffer, 'utf8') + data.length > HyperionCtlClient.MAX_BUFFER_BYTES) {
      const err = new Error(`HyperionCtl receive buffer exceeded maximum size (${HyperionCtlClient.MAX_BUFFER_BYTES} bytes)`)
      this.debug.log('error', err.message)
      this.buffer = ''
      for (const [id, pending] of this.pendingCommands) {
        clearTimeout(pending.timeout)
        pending.reject(err)
        this.pendingCommands.delete(id)
      }
      this.socket?.destroy()
      return
    }

    this.buffer += data.toString('utf-8')

    let newlineIndex: number
    while ((newlineIndex = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim()
      this.buffer = this.buffer.slice(newlineIndex + 1)
      if (line.length === 0) continue

      try {
        const message = JSON.parse(line) as Record<string, unknown>
        this.processMessage(message)
      } catch {
        this.debug.log('error', `Failed to parse HyperionCtl JSON: ${line}`)
      }
    }
  }

  private processMessage (message: Record<string, unknown>): void {
    if (typeof message.event === 'string' && !('id' in message)) {
      this.handleEvent(message as unknown as HyperionCtlEvent)
      return
    }

    if ('ok' in message || 'result' in message || 'error' in message) {
      this.handleResponse(message as unknown as HyperionCtlResponse)
      return
    }

    this.debug.log('error', `Unknown HyperionCtl message: ${JSON.stringify(message)}`)
  }

  private handleEvent (evt: HyperionCtlEvent): void {
    if (evt.event === 'HELLO') {
      this.helloInfo = (evt.data as HyperionHelloInfo | undefined) ?? {}
      this.emit('hello', this.helloInfo)
      return
    }
    const timestamp = toQmpTimestamp(evt.ts)
    this.debug.log(`HyperionCtl event: ${evt.event}`)
    this.emit(evt.event, evt.data, timestamp)
    this.emit('event', {
      event: evt.event,
      data: evt.data,
      timestamp
    })
  }

  private handleResponse (response: HyperionCtlResponse): void {
    const id = response.id !== undefined ? String(response.id) : ''
    if (!id) {
      this.debug.log('error', 'Received HyperionCtl response without id')
      return
    }

    const pending = this.pendingCommands.get(id)
    if (!pending) {
      this.debug.log('error', `No pending HyperionCtl command for id: ${id}`)
      return
    }

    clearTimeout(pending.timeout)
    this.pendingCommands.delete(id)

    if (response.ok === false) {
      const errMsg = response.error || 'Unknown HyperionCtl error'
      pending.reject(new Error(`HyperionCtl error: ${errMsg}`))
    } else {
      pending.resolve(response.result ?? {})
    }
  }

  private handleDisconnect (): void {
    const wasConnected = this.connected
    this.connected = false

    for (const [id, pending] of this.pendingCommands) {
      clearTimeout(pending.timeout)
      pending.reject(new Error('HyperionCtl connection closed'))
      this.pendingCommands.delete(id)
    }

    if (wasConnected) {
      this.emit('disconnect')
    }

    if (this.options.reconnect && !this.intentionallyClosed) {
      this.attemptReconnect()
    }
  }

  private attemptReconnect (): void {
    if (this.reconnectAttempts >= this.options.maxReconnectAttempts) {
      this.emit('reconnect_failed')
      return
    }

    this.reconnectAttempts++
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      if (this.intentionallyClosed) return
      try {
        await this.connect()
        this.emit('reconnect')
      } catch {
        // close listener / next cycle handles retries
        if (!this.connected && !this.intentionallyClosed) {
          this.attemptReconnect()
        }
      }
    }, this.options.reconnectDelay)
  }

  private cleanup (): void {
    this.connected = false
    this.buffer = ''
    if (this.socket) {
      this.socket.removeAllListeners()
      this.socket.destroy()
      this.socket = null
    }
  }

  private getErrorMessage (err: NodeJS.ErrnoException): string {
    switch (err.code) {
      case 'ENOENT':
        return `HyperionCtl socket not found: ${this.socketPath}`
      case 'ECONNREFUSED':
        return `HyperionCtl connection refused: ${this.socketPath}`
      case 'EACCES':
        return `HyperionCtl permission denied: ${this.socketPath}`
      default:
        return `HyperionCtl socket error: ${err.message}`
    }
  }
}
