import { EventEmitter } from 'events'
import * as net from 'net'
import { Debugger } from '../utils/debug'
import type { VMControlClient } from './HypervisorBackend'
import {
  QMPGreeting,
  QMPMessage,
  QMPResponse,
  QMPEvent,
  QMPEventType,
  QMPClientOptions,
  QMPStatusInfo,
  QMPCpuInfo,
  QMPBlockInfo,
  QMPBalloonInfo
} from '../types/qmp.types'

/**
 * Default configuration values for QMPClient
 */
const DEFAULT_OPTIONS: Required<QMPClientOptions> = {
  connectTimeout: 5000,
  commandTimeout: 30000,
  reconnect: false,
  reconnectDelay: 1000,
  maxReconnectAttempts: 3
}

/**
 * Pending command structure for tracking in-flight commands
 */
interface PendingCommand<T = unknown> {
  resolve: (value: T) => void
  reject: (error: Error) => void
  timeout: NodeJS.Timeout
}

/**
 * QMPClient provides communication with QEMU via the QMP (QEMU Machine Protocol).
 *
 * QMP is a JSON-based protocol that allows clients to control and monitor QEMU
 * instances over Unix sockets. This client handles:
 * - Connection management with automatic handshake
 * - Command execution with response parsing
 * - Event subscription for VM state changes
 *
 * @example
 * ```typescript
 * const client = new QMPClient('/var/run/qemu/vm1.sock')
 * await client.connect()
 *
 * const status = await client.queryStatus()
 * console.log('VM status:', status.status)
 *
 * client.on('SHUTDOWN', (data) => {
 *   console.log('VM shutdown:', data)
 * })
 *
 * await client.powerdown()
 * await client.disconnect()
 * ```
 */
export class QMPClient extends EventEmitter implements VMControlClient {
  /** Max time to wait for a graceful socket close before forcing teardown. */
  private static readonly DISCONNECT_TIMEOUT_MS = 5000
  /** Maximum buffered incoming bytes before aborting the connection (DoS guard). */
  private static readonly MAX_BUFFER_BYTES = 16 * 1024 * 1024

  private socket: net.Socket | null = null
  private connected: boolean = false
  private socketPath: string
  private options: Required<QMPClientOptions>
  private commandId: number = 0
  private pendingCommands: Map<string, PendingCommand> = new Map()
  private debug: Debugger
  private buffer: string = ''
  private greeting: QMPGreeting | null = null
  private reconnectAttempts: number = 0
  /** Pending reconnect timer so disconnect()/cleanup() can cancel an in-flight retry. */
  private reconnectTimer: NodeJS.Timeout | null = null
  /** Set by disconnect(): suppresses any further (re)connect attempts. */
  private intentionallyClosed: boolean = false
  /** In-flight connect promise to deduplicate concurrent connect() calls. */
  private connectPromise: Promise<void> | null = null

  /**
   * Creates a new QMPClient instance
   * @param socketPath Path to the QMP Unix socket
   * @param options Optional configuration options
   */
  constructor (socketPath: string, options?: QMPClientOptions) {
    super()
    this.socketPath = socketPath
    this.options = { ...DEFAULT_OPTIONS, ...options }
    this.debug = new Debugger('qmp-client')
  }

  /**
   * Connects to the QMP socket and performs the protocol handshake
   * @returns Promise that resolves when connected and ready
   * @throws Error if connection fails or times out
   */
  public async connect (): Promise<void> {
    if (this.connected) {
      this.debug.log('Already connected')
      return
    }
    if (this.intentionallyClosed) {
      // A disconnect() was requested; never resurrect the client behind its back.
      throw new Error('QMP client has been disconnected')
    }
    if (this.connectPromise) {
      return this.connectPromise
    }

    this.debug.log(`Connecting to ${this.socketPath}`)

    const promise = new Promise<void>((resolve, reject) => {
      let settled = false

      // Named greeting handler so it can be removed on EVERY exit path (it is a
      // once-listener, but a failed connect/reconnect that never fires the
      // greeting would otherwise leak the handler + its captured closure on the
      // long-lived client, eventually tripping MaxListenersExceededWarning).
      const onGreeting = async (): Promise<void> => {
        clearTimeout(timeout)
        try {
          await this.performHandshake()
          this.connected = true
          this.reconnectAttempts = 0
          this.debug.log('Connected and ready')
          settled = true
          resolve()
        } catch (err) {
          this.cleanup()
          if (!settled) {
            settled = true
            reject(err)
          }
        }
      }

      const timeout = setTimeout(() => {
        this.off('_greeting', onGreeting)
        this.cleanup()
        if (!settled) {
          settled = true
          reject(new Error(`Connection timeout after ${this.options.connectTimeout}ms`))
        }
      }, this.options.connectTimeout)

      // L233: a reconnect (or any second connect()) overwrites this.socket. The previous
      // socket — and the 'data'/'close' listeners attached below — would otherwise leak
      // on every flap, eventually tripping MaxListenersExceededWarning and keeping dead
      // sockets around. Tear the old one down before creating the new connection.
      if (this.socket) {
        this.socket.removeAllListeners()
        this.socket.destroy()
        this.socket = null
      }

      this.socket = net.createConnection(this.socketPath)

      // Persistent error listener so post-connect socket errors (EPIPE/ECONNRESET)
      // never become uncaught EventEmitter errors that crash the Node process.
      this.socket.on('error', (err: NodeJS.ErrnoException) => {
        const message = this.getErrorMessage(err)
        this.debug.log('error', message)
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          this.off('_greeting', onGreeting)
          this.cleanup()
          reject(new Error(message))
        }
      })

      this.socket.once('connect', () => {
        this.debug.log('Socket connected, waiting for greeting')
      })

      // Handle incoming data
      this.socket.on('data', (data: Buffer) => {
        this.handleData(data)
      })

      // Handle socket close
      this.socket.on('close', () => {
        this.handleDisconnect()
      })

      // Wait for greeting and perform handshake
      this.once('_greeting', onGreeting)
    }).finally(() => {
      if (this.connectPromise === promise) {
        this.connectPromise = null
      }
    })

    this.connectPromise = promise
    return promise
  }

  /**
   * Disconnects from the QMP socket gracefully
   */
  public async disconnect (): Promise<void> {
    // Mark closed FIRST and cancel any in-flight reconnect so a pending retry
    // cannot resurrect a live socket/listeners after teardown.
    this.intentionallyClosed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    if (!this.socket) {
      return
    }

    this.debug.log('Disconnecting')

    // Reject all pending commands
    for (const [id, pending] of this.pendingCommands) {
      clearTimeout(pending.timeout)
      pending.reject(new Error('Client disconnected'))
      this.pendingCommands.delete(id)
    }

    return new Promise((resolve) => {
      if (!this.socket) {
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
      const timer = setTimeout(finish, QMPClient.DISCONNECT_TIMEOUT_MS)
      timer.unref?.()
      this.socket.once('close', finish)
      this.socket.end()
    })
  }

  /**
   * Returns whether the client is currently connected
   */
  public isConnected (): boolean {
    return this.connected
  }

  /**
   * H9 (CROSS-UNIT CONTRACT for LIB-CORE2 / EventHandler): reports whether this client
   * still INTENDS to reconnect after a disconnect — i.e. reconnect is enabled, the
   * client was not intentionally closed via disconnect(), and the retry budget is not
   * yet exhausted. EventHandler uses this to decide whether a QMP `disconnect` is a
   * transient flap (the client will resurrect itself) or terminal (treat the VM as
   * down). Note: this is "will it try again", independent of whether a retry timer is
   * currently armed.
   */
  public isReconnecting (): boolean {
    return (
      this.options.reconnect &&
      !this.intentionallyClosed &&
      this.reconnectAttempts < this.options.maxReconnectAttempts
    )
  }

  /**
   * Returns the QMP greeting received from the server
   */
  public getGreeting (): QMPGreeting | null {
    return this.greeting
  }

  /**
   * Executes a QMP command and returns the response
   * @param command The QMP command name
   * @param args Optional command arguments
   * @returns Promise that resolves with the command response
   * @throws Error if command fails or times out
   */
  public async execute<T = unknown> (command: string, args?: Record<string, unknown>): Promise<T> {
    if (!this.connected || !this.socket) {
      throw new Error('Not connected to QMP socket')
    }

    const id = String(++this.commandId)
    const message: QMPMessage = {
      execute: command,
      id
    }

    if (args && Object.keys(args).length > 0) {
      message.arguments = args
    }

    this.debug.log(`Executing command: ${command} (id: ${id})`)

    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingCommands.delete(id)
        const error = new Error(`Command '${command}' timed out after ${this.options.commandTimeout}ms`)
        this.debug.log('error', error.message)
        reject(error)
      }, this.options.commandTimeout)

      this.pendingCommands.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timeout
      })

      // L161: sendCommand() can throw synchronously (e.g. socket vanished between the
      // connected-check and the write). If it does, the pending entry + its 30s timeout
      // would leak forever and the caller's promise would hang until that timeout fires.
      // Roll back the registration and reject immediately.
      try {
        this.sendCommand(message)
      } catch (err) {
        clearTimeout(timeout)
        this.pendingCommands.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  // ===========================================================================
  // Essential Command Helpers
  // ===========================================================================

  /**
   * Queries the current VM status
   * @returns Promise with VM status information
   */
  public async queryStatus (): Promise<QMPStatusInfo> {
    return this.execute<QMPStatusInfo>('query-status')
  }

  /**
   * Sends a powerdown request to the guest OS via ACPI.
   *
   * This is equivalent to pressing the power button on a physical machine.
   * The guest OS will receive an ACPI event and initiate its normal shutdown
   * sequence (running shutdown scripts, closing applications, etc.).
   *
   * ## ACPI Shutdown Flow
   *
   * 1. This command sends an ACPI power button event to the guest
   * 2. Guest OS receives the event and runs its shutdown sequence
   * 3. Guest flushes disk buffers, stops services, unmounts filesystems
   * 4. Guest signals completion to QEMU
   * 5. QEMU exits automatically (because we don't use -no-shutdown flag)
   *
   * ## Important Behavior
   *
   * - Returns immediately (does NOT wait for shutdown completion)
   * - Guest may take seconds/minutes to complete shutdown
   * - QEMU will automatically exit after guest completes shutdown
   * - A SHUTDOWN event will be emitted via QMP when shutdown begins
   *
   * ## Why This Method is Preferred Over quit()
   *
   * This method is used by VMLifecycle.stop() for graceful shutdowns. The quit()
   * method is intentionally NOT used because ACPI shutdowns allow guest OS to:
   * - Flush disk buffers (prevents data loss)
   * - Run shutdown scripts (graceful service termination)
   * - Unmount filesystems cleanly (prevents corruption)
   *
   * After ACPI shutdown completes, QEMU exits automatically, making quit() redundant.
   *
   * @throws Error if QMP command fails or times out
   *
   * @see VMLifecycle.stop() for the complete shutdown flow
   * @see EventHandler.terminateQEMUProcess() for shutdown event handling
   * @see quit() for immediate termination (NOT recommended for normal use)
   * @see https://qemu.weilnetz.de/doc/2.10/qemu-qmp-ref.html#system_powerdown
   */
  public async powerdown (): Promise<void> {
    await this.execute('system_powerdown')
  }

  /**
   * COMPARISON: powerdown() vs quit()
   *
   * ┌─────────────────┬──────────────────────────┬────────────────────────────┐
   * │ Aspect          │ powerdown()              │ quit()                     │
   * ├─────────────────┼──────────────────────────┼────────────────────────────┤
   * │ Method          │ ACPI shutdown request    │ Immediate termination      │
   * │ Guest OS        │ Runs shutdown scripts    │ No guest cooperation       │
   * │ Data safety     │ Safe (guest flushes)     │ Risk of data loss          │
   * │ QEMU exit       │ Automatic after guest    │ Immediate                  │
   * │ Use case        │ Normal shutdown          │ Force kill / cleanup       │
   * │ Recommended     │ ✓ Yes (default)          │ ✗ Only when necessary      │
   * └─────────────────┴──────────────────────────┴────────────────────────────┘
   *
   * @see powerdown() for graceful ACPI shutdown
   * @see quit() for immediate termination
   */

  /**
   * Resets the VM (equivalent to pressing reset button)
   */
  public async reset (): Promise<void> {
    await this.execute('system_reset')
  }

  /**
   * Pauses VM execution
   */
  public async stop (): Promise<void> {
    await this.execute('stop')
  }

  /**
   * Resumes VM execution after being paused
   */
  public async cont (): Promise<void> {
    await this.execute('cont')
  }

  /**
   * Terminates the QEMU process immediately by sending the QMP `quit` command.
   *
   * ## ⚠️ WARNING: This Method is NOT Used in Normal Operations
   *
   * This method exists for completeness and emergency scenarios but is intentionally
   * NOT used in the standard VM shutdown flow. All shutdowns use powerdown() (ACPI)
   * instead to allow the guest OS to shutdown gracefully.
   *
   * **Why quit() is not used:**
   * 1. Causes immediate QEMU termination without guest cooperation
   * 2. Risk of data loss (guest can't flush disk buffers)
   * 3. Risk of filesystem corruption (no clean unmount)
   * 4. After ACPI shutdown, QEMU exits automatically anyway (redundant)
   * 5. Socket race conditions (may be unavailable during shutdown)
   *
   * **When quit() might be used (edge cases only):**
   * - QEMU process is hung and not responding to ACPI
   * - Emergency cleanup when graceful shutdown fails
   * - Testing and debugging scenarios
   *
   * For normal VM shutdown, use:
   * - VMLifecycle.stop() - handles entire graceful flow
   * - powerdown() - sends ACPI shutdown signal
   *
   * ## Error Handling Contract
   *
   * **IMPORTANT FOR CALLERS AND MAINTAINERS:**
   * This method intentionally swallows common socket errors that occur during shutdown.
   * Callers should NOT rely on catching these errors for flow control:
   *
   * - `EAGAIN`: Socket not ready (QEMU may already be shutting down)
   * - `ECONNREFUSED`: Connection refused (QEMU may have already closed)
   * - `ENOENT`: Socket file doesn't exist (QEMU may have removed it)
   * - `EPIPE`: Broken pipe (connection lost during shutdown)
   * - `ENOTCONN`: Socket not connected
   *
   * These errors are silently logged at debug level and the method returns normally.
   * This design prevents callers from needing to handle shutdown race conditions.
   *
   * Only unexpected errors (e.g., protocol errors, permission issues) will be thrown,
   * unless `ignoreErrors: true` is passed.
   *
   * ## Usage
   *
   * ```typescript
   * // Normal usage - errors are handled internally
   * await qmpClient.quit()
   *
   * // Suppress ALL errors (including unexpected ones)
   * await qmpClient.quit({ ignoreErrors: true })
   * ```
   *
   * @param options Optional configuration
   * @param options.ignoreErrors If true, suppresses ALL errors (default: false)
   *
   * @see powerdown() for graceful ACPI shutdown (PREFERRED)
   * @see VMLifecycle.stop() for the complete shutdown flow
   */
  public async quit (options?: { ignoreErrors?: boolean }): Promise<void> {
    try {
      await this.execute('quit')
    } catch (err) {
      const errCode = (err as NodeJS.ErrnoException).code
      const message = err instanceof Error ? err.message : 'Unknown error'

      // MAINTAINER NOTE: These errors are intentionally swallowed because they commonly
      // occur during normal shutdown sequences (QEMU closes the socket before we can
      // send quit, or the quit command races with QEMU's own termination).
      // Do NOT re-introduce error propagation for these codes without updating all callers.
      const expectedShutdownErrors = ['EAGAIN', 'ECONNREFUSED', 'ENOENT', 'EPIPE', 'ENOTCONN']

      if (expectedShutdownErrors.includes(errCode ?? '')) {
        this.debug.log('debug', `Expected socket error during quit: ${errCode} - ${message}`)
        return
      }

      // For unexpected errors, respect the ignoreErrors option
      if (options?.ignoreErrors) {
        this.debug.log('warn', `Ignoring quit error: ${message}`)
        return
      }

      throw err
    }
  }

  /**
   * Ejects media from a removable device
   * @param device The device name to eject
   * @param force Whether to force ejection even if locked
   */
  public async eject (device: string, force?: boolean): Promise<void> {
    const args: Record<string, unknown> = { device }
    if (force !== undefined) {
      args.force = force
    }
    await this.execute('eject', args)
  }

  /**
   * Queries CPU information
   * @returns Promise with array of CPU info
   */
  public async queryCpus (): Promise<QMPCpuInfo[]> {
    return this.execute<QMPCpuInfo[]>('query-cpus-fast')
  }

  /**
   * Queries block device information
   * @returns Promise with array of block device info
   */
  public async queryBlock (): Promise<QMPBlockInfo[]> {
    return this.execute<QMPBlockInfo[]>('query-block')
  }

  /**
   * Request the guest to adjust its memory to the specified size.
   *
   * The balloon driver in the guest will inflate or deflate to reach the target size.
   * This operation is asynchronous - the actual memory change happens over time
   * as the guest OS cooperates with the balloon driver.
   *
   * @param value - Target memory size in bytes
   * @throws Error if balloon device is not enabled or guest doesn't have balloon driver
   *
   * @remarks
   * - Guest must have virtio-balloon driver installed
   * - Use `queryBalloon()` to verify the current balloon size
   * - The guest may not honor the request if it needs the memory
   *
   * @example
   * ```typescript
   * // Request guest to use 2GB of memory
   * await client.balloon(2 * 1024 * 1024 * 1024)
   *
   * // Verify the change took effect
   * const info = await client.queryBalloon()
   * console.log('Current memory:', info.actual / (1024 ** 3), 'GB')
   * ```
   */
  public async balloon (value: number): Promise<void> {
    await this.execute('balloon', { value })
  }

  /**
   * Query the current balloon device memory allocation.
   *
   * Returns the current memory size as reported by the balloon device.
   * This reflects the actual memory currently allocated to the VM.
   *
   * @returns Promise with balloon info containing current memory in bytes
   * @throws Error if balloon device is not enabled in the VM
   *
   * @example
   * ```typescript
   * const info = await client.queryBalloon()
   * console.log('Current balloon size:', info.actual / (1024 ** 3), 'GB')
   * ```
   */
  public async queryBalloon (): Promise<QMPBalloonInfo> {
    return this.execute<QMPBalloonInfo>('query-balloon')
  }

  // ===========================================================================
  // Note: guest-exec / guest-exec-status are NOT QMP commands. They live on
  // the QEMU Guest Agent socket and are handled by `GuestAgentClient`.
  // ===========================================================================

  // ===========================================================================
  // Private Methods
  // ===========================================================================

  /**
   * Handles incoming data from the socket
   */
  private handleData (data: Buffer): void {
    if (Buffer.byteLength(this.buffer, 'utf8') + data.length > QMPClient.MAX_BUFFER_BYTES) {
      const err = new Error(`QMP receive buffer exceeded maximum size (${QMPClient.MAX_BUFFER_BYTES} bytes)`)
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

    // QMP uses line-delimited JSON
    let newlineIndex: number
    while ((newlineIndex = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim()
      this.buffer = this.buffer.slice(newlineIndex + 1)

      if (line.length === 0) {
        continue
      }

      try {
        const message = JSON.parse(line)
        this.processMessage(message)
      } catch (err) {
        this.debug.log('error', `Failed to parse JSON: ${line}`)
      }
    }
  }

  /**
   * Processes a parsed QMP message
   */
  private processMessage (message: Record<string, unknown>): void {
    // Check if it's a greeting
    if ('QMP' in message) {
      this.handleGreeting(message as unknown as QMPGreeting)
      return
    }

    // Check if it's an event
    if ('event' in message) {
      this.handleEvent(message as unknown as QMPEvent)
      return
    }

    // Check if it's a response (has return or error)
    if ('return' in message || 'error' in message) {
      this.handleResponse(message as QMPResponse)
      return
    }

    this.debug.log('error', `Unknown message type: ${JSON.stringify(message)}`)
  }

  /**
   * Handles the QMP greeting message
   */
  private handleGreeting (greeting: QMPGreeting): void {
    this.greeting = greeting
    const version = greeting.QMP.version.qemu
    this.debug.log(`Received greeting: QEMU ${version.major}.${version.minor}.${version.micro}`)
    this.emit('_greeting', greeting)
  }

  /**
   * Performs the QMP handshake by sending qmp_capabilities
   */
  private async performHandshake (): Promise<void> {
    this.debug.log('Performing handshake')

    return new Promise((resolve, reject) => {
      let settled = false
      let timeoutHandle: NodeJS.Timeout | null = null
      const sock = this.socket

      const cleanupListeners = (): void => {
        this.off('_response', handshakeHandler)
        sock?.off('close', onClose)
        if (timeoutHandle) {
          clearTimeout(timeoutHandle)
          timeoutHandle = null
        }
      }

      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        cleanupListeners()
        this.cleanup()
        reject(err)
      }

      // Define handshake handler in outer scope so timeout/close can access it
      const handshakeHandler = (response: QMPResponse) => {
        if (response.id !== '_handshake' || settled) {
          return
        }

        settled = true
        cleanupListeners()

        if (response.error) {
          this.cleanup()
          reject(new Error(`Handshake failed: ${response.error.desc}`))
        } else {
          this.debug.log('Handshake completed')
          resolve()
        }
      }

      const onClose = (): void => {
        fail(new Error('Socket closed during QMP handshake'))
      }

      timeoutHandle = setTimeout(() => {
        fail(new Error('Handshake timeout'))
      }, this.options.connectTimeout)

      const message: QMPMessage = {
        execute: 'qmp_capabilities',
        id: '_handshake'
      }

      this.on('_response', handshakeHandler)
      sock?.once('close', onClose)

      try {
        this.sendCommand(message)
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  /**
   * Sends a command message to the socket
   */
  private sendCommand (message: QMPMessage): void {
    if (!this.socket) {
      throw new Error('Socket not connected')
    }

    const json = JSON.stringify(message) + '\n'
    this.socket.write(json)
    this.debug.log(`Sent: ${message.execute}`)
  }

  /**
   * Handles a command response message
   */
  private handleResponse (response: QMPResponse): void {
    // Emit for handshake handling
    this.emit('_response', response)

    const id = response.id
    if (!id) {
      this.debug.log('error', 'Received response without id')
      return
    }

    const pending = this.pendingCommands.get(id)
    if (!pending) {
      this.debug.log('error', `No pending command for id: ${id}`)
      return
    }

    clearTimeout(pending.timeout)
    this.pendingCommands.delete(id)

    if (response.error) {
      const error = new Error(`QMP error: ${response.error.desc} (${response.error.class})`)
      this.debug.log('error', error.message)
      pending.reject(error)
    } else {
      this.debug.log(`Command ${id} completed`)
      pending.resolve(response.return)
    }
  }

  /**
   * Handles a QMP event message
   */
  private handleEvent (event: QMPEvent): void {
    const eventName = event.event as QMPEventType
    this.debug.log(`Event: ${eventName}`)
    this.emit(eventName, event.data, event.timestamp)
    this.emit('event', event)
  }

  /**
   * Handles socket disconnection
   */
  private handleDisconnect (): void {
    const wasConnected = this.connected
    this.connected = false
    this.debug.log('Disconnected')

    // Reject all pending commands
    for (const [id, pending] of this.pendingCommands) {
      clearTimeout(pending.timeout)
      pending.reject(new Error('Connection closed'))
      this.pendingCommands.delete(id)
    }

    if (wasConnected) {
      this.emit('disconnect')

      // Attempt reconnection if enabled
      if (this.options.reconnect && this.reconnectAttempts < this.options.maxReconnectAttempts) {
        this.attemptReconnect()
      }
    }
  }

  /**
   * Attempts to reconnect to the QMP socket
   */
  private attemptReconnect (): void {
    if (this.intentionallyClosed) return
    this.reconnectAttempts++
    this.debug.log(`Reconnection attempt ${this.reconnectAttempts}/${this.options.maxReconnectAttempts}`)

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      if (this.intentionallyClosed) return
      try {
        await this.connect()
        this.emit('reconnect')
      } catch (err) {
        if (this.intentionallyClosed) return
        if (this.reconnectAttempts < this.options.maxReconnectAttempts) {
          this.attemptReconnect()
        } else {
          this.debug.log('error', 'Max reconnection attempts reached')
          this.emit('reconnect_failed')
        }
      }
    }, this.options.reconnectDelay)
    // Don't let a pending reconnect keep the process alive on its own.
    this.reconnectTimer.unref?.()
  }

  /**
   * Cleans up socket and state
   */
  private cleanup (): void {
    this.connected = false
    this.buffer = ''
    this.greeting = null

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    if (this.socket) {
      this.socket.removeAllListeners()
      this.socket.destroy()
      this.socket = null
    }
  }

  /**
   * Converts socket errors to user-friendly messages
   */
  private getErrorMessage (err: NodeJS.ErrnoException): string {
    switch (err.code) {
      case 'ECONNREFUSED':
        return `Connection refused: QMP socket at ${this.socketPath} is not accepting connections`
      case 'ENOENT':
        return `Socket not found: ${this.socketPath} does not exist`
      case 'EACCES':
        return `Permission denied: Cannot access ${this.socketPath}`
      case 'ETIMEDOUT':
        return `Connection timed out: ${this.socketPath}`
      case 'EAGAIN':
        return `Socket not ready: QMP socket at ${this.socketPath} is temporarily unavailable (QEMU may be shutting down)`
      case 'EPIPE':
        return `Broken pipe: Connection to QMP socket at ${this.socketPath} was lost`
      case 'ENOTCONN':
        return `Not connected: Socket at ${this.socketPath} is not connected`
      default:
        return `Socket error: ${err.message}`
    }
  }
}
