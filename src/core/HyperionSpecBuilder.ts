/**
 * HyperionSpecBuilder - Builds validated Hyperion JSON VM specs and CLI invocations
 *
 * Maps Infinibay VM configuration into Hyperion's schemaVersion=1 JSON specification
 * and CLI args (`hyperion run --spec <path> --ctl-sock <sock> --pidfile <pid> [--daemonize]`).
 *
 * Supports both native QCOW2 v2/v3 (including backing-file linked clones) and raw
 * block images, with automatic `QFI\xfb` magic header detection so qcow2 images are
 * always tagged accurately even if their filename lacks a `.qcow2` extension.
 */

import * as fs from 'fs'
import * as path from 'path'
import { getHyperionBinary, getHyperionFbDir } from '../config/systemPaths'
import { CpuPinningAdapter, type PinningStrategy } from '../cpu/CpuPinningAdapter'
import { assertSafeOptionValue, assertSafePath, assertInEnum } from '../utils/qemuArgSafety'
import type { BootDevice } from '../types/qemu.types'
import type { QemuCommand, QemuCommandWithPinning } from './QemuCommandBuilder'

/** Standard qcow2 magic header bytes ("QFI\xfb"). */
export const QCOW2_MAGIC = Buffer.from([0x51, 0x46, 0x49, 0xfb])

/** Hyperion Linux-native HDI v1 magic header bytes ("HDI1"). */
export const HDI_MAGIC = Buffer.from([0x48, 0x44, 0x49, 0x31])

const ALLOWED_HYPERION_DISK_CACHES: readonly string[] = [
  'none',
  'writeback',
  'writethrough',
  'directsync',
  'unsafe'
]

const ALLOWED_HYPERION_DISK_FORMATS: readonly string[] = [
  'hdi',
  'qcow2',
  'raw'
]

export type HyperionDiskFormat = 'hdi' | 'qcow2' | 'raw'

export type HyperionBootDevice = 'disk' | 'cdrom' | 'network'

export type HyperionGpuDriverMode = 'legacy' | 'helios-wddm'

const ALLOWED_HYPERION_GPU_DRIVER_MODES: readonly string[] = [
  'legacy',
  'helios-wddm'
]

/**
 * Resolves the effective Hyperion GPU driver mode (`'legacy' | 'helios-wddm'`).
 *
 * - Explicit `requestedMode` (`'legacy'` or `'helios-wddm'`) always wins.
 * - Linux / non-Windows guests always remain `'legacy'` (unless explicitly overridden).
 * - Windows guests with `sharedGpu === true` default to `'helios-wddm'` (Pure-Demantoid
 *   WDDM 2.0 unified PCI `4859:0201`), unless opted out via `INFINIBAY_HELIOS_WDDM=0|false|legacy`.
 * - Non-GPU Windows guests (`sharedGpu === false`) remain `'legacy'` unless opted in via
 *   `INFINIBAY_HELIOS_WDDM=1|true`.
 */
export function resolveHyperionGpuDriverMode (
  requestedMode?: HyperionGpuDriverMode,
  osName?: string,
  envFlag: string | undefined = process.env.INFINIBAY_HELIOS_WDDM,
  sharedGpu: boolean = false
): HyperionGpuDriverMode {
  if (requestedMode !== undefined) {
    return assertInEnum(
      requestedMode,
      ALLOWED_HYPERION_GPU_DRIVER_MODES,
      'gpuDriverMode'
    ) as HyperionGpuDriverMode
  }
  const isWindows = typeof osName === 'string' && osName.toLowerCase().includes('windows')
  if (!isWindows) {
    return 'legacy'
  }
  const normalizedEnv = envFlag?.trim().toLowerCase()
  if (normalizedEnv === '0' || normalizedEnv === 'false' || normalizedEnv === 'legacy') {
    return 'legacy'
  }
  if (normalizedEnv === '1' || normalizedEnv === 'true') {
    return 'helios-wddm'
  }
  if (sharedGpu) {
    return 'helios-wddm'
  }
  return 'legacy'
}

declare module '../types/lifecycle.types' {
  interface VMCreateConfig {
    /** Opt-in Hyperion WDDM 2.x GPU mode (`'legacy'` default keeps VirtIO-VGA + IVSHMEM untouched). */
    gpuDriverMode?: HyperionGpuDriverMode
  }

  interface VMStartConfig {
    /** Opt-in Hyperion WDDM 2.x GPU mode override on start (`'legacy'` default). */
    gpuDriverMode?: HyperionGpuDriverMode
  }
}

export interface HyperionDiskSpec {
  id: string
  path: string
  format: HyperionDiskFormat
  cache: string
  discard: boolean
  readonly: boolean
}

export interface HyperionCdromSpec {
  id: string
  path: string
  readonly: true
}

export type HyperionNetworkModel = 'virtio-net' | 'hypernet' | 'dual'

export interface HyperionNetworkIpConfig {
  assignedIp: string
  prefixLen?: number
  gatewayIp?: string
  dnsIp?: string
  embeddedDhcp?: boolean
  antiSpoofing?: boolean
}

export interface HyperionNetworkFirewallSpec {
  enabled: boolean
  defaultPolicy?: 'allow' | 'deny'
  blockQuic443?: boolean
}

export interface HyperionNetworkQuotaSpec {
  txLimitBytes?: number
  rxLimitBytes?: number
  totalLimitBytes?: number
}

export interface HyperionNetworkRateLimitsSpec {
  txBytesPerSec?: number
  rxBytesPerSec?: number
  maxTxPps?: number
  maxSynPps?: number
  maxBumPps?: number
}

export interface HyperionNetworkSpec {
  tapDevice: string
  macAddress: string
  queues: number
  vhost: boolean
  model?: HyperionNetworkModel
  ipConfig?: HyperionNetworkIpConfig
  firewall?: HyperionNetworkFirewallSpec
  quota?: HyperionNetworkQuotaSpec
  rateLimits?: HyperionNetworkRateLimitsSpec
}

export interface HyperionTpmSpec {
  enabled: boolean
  socketPath: string
}

export interface HyperionSerialChannelSpec {
  name: string
  socketPath: string
}

export interface HyperionDisplaySpec {
  width: number
  height: number
  fbShmPath: string
}

export interface HyperionAudioSpec {
  enabled: boolean
  shmPath: string
}

export interface HyperionShmDeviceSpec {
  id: string
  path: string
  sizeMB: number
}

export interface HyperionVsockSpec {
  enabled: boolean
  cid: number
}

export interface HyperionVmSpec {
  schemaVersion: 1
  vmId: string
  name: string
  internalName: string
  uuid: string
  os: string
  cpuCores: number
  ramMB: number
  hugepages: boolean
  memoryBalloon: boolean
  cpuPinning: number[]
  hyperv: boolean
  uefiFirmware: string
  uefiVarsPath: string
  secureBoot: boolean
  bootOrder: HyperionBootDevice[]
  bootOnce?: HyperionBootDevice
  disks: HyperionDiskSpec[]
  cdroms: HyperionCdromSpec[]
  network: HyperionNetworkSpec
  tpm: HyperionTpmSpec
  serialChannels: HyperionSerialChannelSpec[]
  enableTablet: boolean
  enableAudio: boolean
  audio: HyperionAudioSpec
  display: HyperionDisplaySpec
  gpuDriverMode?: HyperionGpuDriverMode
  heliosIrqSocketPath?: string
  shmDevices: HyperionShmDeviceSpec[]
  vsock: HyperionVsockSpec
  usbRedirSockets: string[]
  ctlSocketPath: string
  pidfilePath: string
}

/**
 * Resolves the effective disk format (`'qcow2' | 'raw'`) for Hyperion.
 *
 * Inspects the first 4 bytes of an existing disk image for the QCOW2 magic
 * header (`QFI\xfb`) so a qcow2 image is always reported as `'qcow2'` even if
 * its filename does not end in `.qcow2`. When the file does not exist yet
 * (e.g. dry-run spec construction in unit tests), falls back to `declaredFormat`
 * or the file extension.
 */
export function detectHyperionDiskFormat (
  diskPath: string,
  declaredFormat?: HyperionDiskFormat
): HyperionDiskFormat {
  const lower = diskPath.toLowerCase()
  const extFormat: HyperionDiskFormat = lower.endsWith('.hdi')
    ? 'hdi'
    : (lower.endsWith('.qcow2') ? 'qcow2' : 'raw')
  const fallbackFormat = assertInEnum(
    declaredFormat ?? extFormat,
    ALLOWED_HYPERION_DISK_FORMATS,
    'disk.format'
  ) as HyperionDiskFormat

  let fd: number
  try {
    fd = fs.openSync(diskPath, 'r')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      // File may not exist yet (e.g., dry-run spec construction in unit tests).
      return fallbackFormat
    }
    return fallbackFormat
  }

  try {
    const header = Buffer.alloc(4)
    const bytesRead = fs.readSync(fd, header, 0, 4, 0)
    if (bytesRead === 4) {
      if (header.equals(HDI_MAGIC)) {
        return 'hdi'
      }
      if (header.equals(QCOW2_MAGIC)) {
        return 'qcow2'
      }
    }
  } finally {
    fs.closeSync(fd)
  }

  return fallbackFormat
}

function mapQemuBootDevice (dev: BootDevice): HyperionBootDevice {
  switch (dev) {
    case 'd':
      return 'cdrom'
    case 'n':
      return 'network'
    case 'c':
    default:
      return 'disk'
  }
}

export class HyperionSpecBuilder {
  private binary: string = getHyperionBinary()
  private daemonizeEnabled: boolean = true
  private specFilePath: string | null = null

  private cpuPinningEnabled: boolean = false
  private cpuPinningStrategy: PinningStrategy = 'none'
  private cpuPinningVcpuCount: number = 0
  private cpuPinningAdapter: CpuPinningAdapter | null = null

  private spec: HyperionVmSpec

  constructor (identity: {
    vmId: string
    name: string
    internalName: string
    uuid?: string
    os: string
    cpuCores: number
    ramGB: number
  }) {
    const safeVmId = assertSafeOptionValue(identity.vmId, 'vmId')
    const safeInternalName = assertSafeOptionValue(identity.internalName, 'internalName')
    const safeName = assertSafeOptionValue(identity.name, 'name')
    const safeUuid = assertSafeOptionValue(identity.uuid || identity.internalName, 'uuid')
    const isWindows = identity.os.toLowerCase().includes('windows')
    const ramMB = Math.max(512, Math.round(identity.ramGB * 1024))
    const fbDir = getHyperionFbDir().replace(/\/+$/, '')

    this.spec = {
      schemaVersion: 1,
      vmId: safeVmId,
      name: safeName,
      internalName: safeInternalName,
      uuid: safeUuid,
      os: identity.os,
      cpuCores: Math.max(1, Math.trunc(identity.cpuCores)),
      ramMB,
      hugepages: false,
      memoryBalloon: true,
      cpuPinning: [],
      hyperv: isWindows,
      uefiFirmware: '',
      uefiVarsPath: '',
      secureBoot: false,
      bootOrder: ['disk'],
      disks: [],
      cdroms: [],
      network: {
        tapDevice: '',
        macAddress: '',
        queues: 1,
        vhost: false
      },
      tpm: {
        enabled: false,
        socketPath: ''
      },
      serialChannels: [],
      enableTablet: true,
      enableAudio: false,
      audio: {
        enabled: false,
        shmPath: ''
      },
      display: {
        width: 1920,
        height: 1080,
        fbShmPath: path.join(fbDir, `${safeVmId}.fb`)
      },
      gpuDriverMode: 'legacy',
      shmDevices: [],
      vsock: {
        enabled: false,
        cid: 0
      },
      usbRedirSockets: [],
      ctlSocketPath: '',
      pidfilePath: ''
    }
  }

  setBinary (binary: string): this {
    this.binary = binary
    return this
  }

  getBinary (): string {
    return this.binary
  }

  isDaemonizeEnabled (): boolean {
    return this.daemonizeEnabled
  }

  setDaemonize (enabled: boolean): this {
    this.daemonizeEnabled = enabled
    return this
  }

  getPidfilePath (): string | null {
    return this.spec.pidfilePath || null
  }

  getCtlSocketPath (): string | null {
    return this.spec.ctlSocketPath || null
  }

  getSpecFilePath (): string | null {
    return this.specFilePath
  }

  setSpecFilePath (specPath: string): this {
    this.specFilePath = assertSafePath(specPath, 'hyperionSpecPath')
    return this
  }

  setControlPaths (ctlSocketPath: string, pidfilePath: string, specFilePath?: string): this {
    this.spec.ctlSocketPath = assertSafePath(ctlSocketPath, 'ctlSocketPath')
    this.spec.pidfilePath = assertSafePath(pidfilePath, 'pidfilePath')
    this.specFilePath = specFilePath
      ? assertSafePath(specFilePath, 'hyperionSpecPath')
      : path.join(path.dirname(this.spec.pidfilePath), `${this.spec.internalName}.spec.json`)
    return this
  }

  setMemoryBalloon (enabled: boolean): this {
    this.spec.memoryBalloon = enabled
    return this
  }

  setHugepages (enabled: boolean): this {
    this.spec.hugepages = enabled
    return this
  }

  setHyperv (enabled: boolean): this {
    this.spec.hyperv = enabled
    return this
  }

  setCpuPinningList (cores: number[]): this {
    this.spec.cpuPinning = Array.from(
      new Set(cores.filter((c) => Number.isInteger(c) && c >= 0))
    )
    return this
  }

  setFirmware (firmwarePath: string, varsPath?: string | null): this {
    const safeCode = assertSafePath(firmwarePath, 'uefiFirmware')
    this.spec.uefiFirmware = safeCode
    this.spec.secureBoot = path.basename(safeCode).toLowerCase().includes('secboot')
    if (varsPath) {
      this.spec.uefiVarsPath = assertSafePath(varsPath, 'uefiVarsPath')
    }
    return this
  }

  addDisks (disks: Array<{
    path: string
    format?: HyperionDiskFormat
    cache?: string
    discard?: boolean
    readonly?: boolean
  }>): this {
    disks.forEach((disk, index) => {
      const safeDiskPath = assertSafePath(disk.path, `disk[${index}].path`)
      const resolvedFormat = detectHyperionDiskFormat(safeDiskPath, disk.format)

      const safeCache = assertInEnum(
        disk.cache ?? 'writeback',
        ALLOWED_HYPERION_DISK_CACHES,
        `disk[${index}].cache`
      )
      this.spec.disks.push({
        id: `disk${this.spec.disks.length}`,
        path: safeDiskPath,
        format: resolvedFormat,
        cache: safeCache,
        discard: disk.discard ?? true,
        readonly: disk.readonly ?? false
      })
    })
    return this
  }

  /**
   * Adds a primary or additional read-only CD-ROM/ISO device.
   * Compatible with `UnattendedInstaller.mountInstallationMedia()`.
   */
  addCdrom (isoPath: string): this {
    const safeIso = assertSafePath(isoPath, 'cdromIsoPath')
    // Avoid duplicating identical ISO path if mounted twice (e.g. config.isoPath + unattended)
    if (this.spec.cdroms.some((c) => c.path === safeIso)) {
      return this
    }
    this.spec.cdroms.push({
      id: `cdrom${this.spec.cdroms.length}`,
      path: safeIso,
      readonly: true
    })
    return this
  }

  addSecondCdrom (isoPath: string): this {
    return this.addCdrom(isoPath)
  }

  /**
   * Sets persistent boot order and optional one-shot boot device.
   * Compatible with `QemuCommandBuilder.setBootOrder()` for `UnattendedInstaller`.
   */
  setBootOrder (devices: BootDevice[], opts?: { once?: BootDevice }): this {
    this.spec.bootOrder = devices.length > 0
      ? devices.map(mapQemuBootDevice)
      : ['disk']
    if (opts?.once) {
      this.spec.bootOnce = mapQemuBootDevice(opts.once)
    } else {
      delete this.spec.bootOnce
    }
    return this
  }

  setNetwork (options: {
    tapDevice: string
    macAddress: string
    queues?: number
    vhost?: boolean
    model?: HyperionNetworkModel
    ipConfig?: HyperionNetworkIpConfig
    firewall?: HyperionNetworkFirewallSpec
    quota?: HyperionNetworkQuotaSpec
    rateLimits?: HyperionNetworkRateLimitsSpec
  }): this {
    this.spec.network = {
      tapDevice: assertSafeOptionValue(options.tapDevice, 'network.tapDevice'),
      macAddress: assertSafeOptionValue(options.macAddress, 'network.macAddress'),
      queues: Math.max(1, Math.min(64, Math.trunc(options.queues ?? 1))),
      vhost: options.vhost === true,
      ...(options.model ? { model: options.model } : {}),
      ...(options.ipConfig ? { ipConfig: options.ipConfig } : {}),
      ...(options.firewall ? { firewall: options.firewall } : {}),
      ...(options.quota ? { quota: options.quota } : {}),
      ...(options.rateLimits ? { rateLimits: options.rateLimits } : {})
    }
    return this
  }

  setTpm (socketPath: string): this {
    this.spec.tpm = {
      enabled: true,
      socketPath: assertSafePath(socketPath, 'tpmSocketPath')
    }
    return this
  }

  addSerialChannel (name: string, socketPath: string): this {
    const safeName = assertSafeOptionValue(name, 'serialChannel.name')
    const safeSock = assertSafePath(socketPath, 'serialChannel.socketPath')
    const existing = this.spec.serialChannels.find((c) => c.name === safeName)
    if (existing) {
      existing.socketPath = safeSock
    } else {
      this.spec.serialChannels.push({ name: safeName, socketPath: safeSock })
    }
    return this
  }

  addGuestAgentChannel (socketPath: string): this {
    return this.addSerialChannel('org.qemu.guest_agent.0', socketPath)
  }

  addInfiniServiceChannel (socketPath: string): this {
    return this.addSerialChannel('org.infinibay.agent', socketPath)
  }

  setTablet (enabled: boolean): this {
    this.spec.enableTablet = enabled
    return this
  }

  setAudio (enabled: boolean, shmPath?: string): this {
    this.spec.enableAudio = enabled
    if (enabled) {
      const resolvedPath = shmPath
        ? assertSafePath(shmPath, 'audio.shmPath')
        : path.join(path.dirname(this.spec.display.fbShmPath), `${this.spec.vmId}.audio`)
      this.spec.audio = {
        enabled: true,
        shmPath: resolvedPath
      }
    } else {
      this.spec.audio = {
        enabled: false,
        shmPath: ''
      }
    }
    return this
  }

  setDisplay (options: { width?: number; height?: number; fbShmPath?: string }): this {
    if (options.width !== undefined && Number.isInteger(options.width) && options.width > 0) {
      this.spec.display.width = options.width
    }
    if (options.height !== undefined && Number.isInteger(options.height) && options.height > 0) {
      this.spec.display.height = options.height
    }
    if (options.fbShmPath) {
      this.spec.display.fbShmPath = assertSafePath(options.fbShmPath, 'display.fbShmPath')
    }
    return this
  }

  /**
   * Configures opt-in Hyperion GPU driver mode (`'legacy' | 'helios-wddm'`).
   * `'legacy'` keeps existing VirtIO-VGA + IVSHMEM 100% untouched.
   * `'helios-wddm'` enables unified PCI `4859:0201` + optional `.helios-irq.sock` SCM_RIGHTS bridge.
   */
  setGpuDriverMode (mode: HyperionGpuDriverMode, irqSocketPath?: string): this {
    const safeMode = assertInEnum(
      mode,
      ALLOWED_HYPERION_GPU_DRIVER_MODES,
      'gpuDriverMode'
    ) as HyperionGpuDriverMode
    this.spec.gpuDriverMode = safeMode
    if (safeMode === 'helios-wddm' && irqSocketPath) {
      this.spec.heliosIrqSocketPath = assertSafePath(irqSocketPath, 'heliosIrqSocketPath')
    } else {
      delete this.spec.heliosIrqSocketPath
    }
    return this
  }

  addShmDevice (options: { id?: string; path: string; sizeMB: number }): this {
    const safeId = assertSafeOptionValue(options.id ?? `shm${this.spec.shmDevices.length}`, 'shmDevice.id')
    const safePath = assertSafePath(options.path, 'shmDevice.path')
    const isPow2 =
      Number.isInteger(options.sizeMB) &&
      options.sizeMB >= 64 &&
      options.sizeMB <= 4096 &&
      (options.sizeMB & (options.sizeMB - 1)) === 0
    if (!isPow2) {
      throw new Error(`Invalid shmDevice.sizeMB (must be power of two in [64, 4096]): ${options.sizeMB}`)
    }
    const existing = this.spec.shmDevices.find((d) => d.id === safeId)
    if (existing) {
      existing.path = safePath
      existing.sizeMB = options.sizeMB
    } else {
      this.spec.shmDevices.push({
        id: safeId,
        path: safePath,
        sizeMB: options.sizeMB
      })
    }
    return this
  }

  setVsock (cid: number): this {
    if (!Number.isInteger(cid) || cid < 3 || cid > 65535) {
      throw new Error(`Invalid vsock.cid (must be integer in [3, 65535]): ${cid}`)
    }
    this.spec.vsock = {
      enabled: true,
      cid
    }
    return this
  }

  setUsbRedirSockets (sockets: string[]): this {
    this.spec.usbRedirSockets = sockets
      .slice(0, 4)
      .filter((s) => typeof s === 'string' && s.trim().length > 0)
      .map((s, idx) => assertSafePath(s, `usbRedirSockets[${idx}]`))
    return this
  }

  addUsbRedirChannel (socketPath: string, slot?: number): this {
    const safeSock = assertSafePath(socketPath, `usbRedirSockets[${slot ?? this.spec.usbRedirSockets.length}]`)
    if (slot !== undefined && Number.isInteger(slot) && slot >= 0 && slot < 4) {
      this.spec.usbRedirSockets[slot] = safeSock
    } else if (this.spec.usbRedirSockets.length < 4 && !this.spec.usbRedirSockets.includes(safeSock)) {
      this.spec.usbRedirSockets.push(safeSock)
    }
    return this
  }

  enableCpuPinning (strategy: PinningStrategy, vcpuCount: number): this {
    if (strategy !== 'none' && vcpuCount > 0) {
      this.cpuPinningEnabled = true
      this.cpuPinningStrategy = strategy
      this.cpuPinningVcpuCount = vcpuCount
      this.cpuPinningAdapter = new CpuPinningAdapter()
    }
    return this
  }

  isCpuPinningEnabled (): boolean {
    return this.cpuPinningEnabled
  }

  buildSpec (): HyperionVmSpec {
    return structuredClone(this.spec)
  }

  /**
   * Writes the JSON spec file atomically with restrictive 0o600 permissions.
   */
  writeSpecFile (targetPath?: string): string {
    const specPath = targetPath
      ? assertSafePath(targetPath, 'hyperionSpecPath')
      : this.specFilePath
    if (!specPath) {
      throw new Error('Hyperion spec file path is not configured (call setControlPaths or setSpecFilePath first)')
    }
    this.specFilePath = specPath
    fs.mkdirSync(path.dirname(specPath), { recursive: true, mode: 0o700 })
    const tmpPath = `${specPath}.tmp.${process.pid}`
    const payload = JSON.stringify(this.spec, null, 2) + '\n'
    fs.writeFileSync(tmpPath, payload, { mode: 0o600, encoding: 'utf8' })
    fs.renameSync(tmpPath, specPath)
    return specPath
  }

  buildCommand (): QemuCommand {
    if (!this.specFilePath) {
      throw new Error('Hyperion specFilePath must be set before buildCommand()')
    }
    if (!this.spec.ctlSocketPath) {
      throw new Error('Hyperion ctlSocketPath must be set before buildCommand()')
    }
    if (!this.spec.pidfilePath) {
      throw new Error('Hyperion pidfilePath must be set before buildCommand()')
    }

    const args: string[] = [
      'run',
      '--spec', this.specFilePath,
      '--ctl-sock', this.spec.ctlSocketPath,
      '--pidfile', this.spec.pidfilePath
    ]
    if (this.daemonizeEnabled) {
      args.push('--daemonize')
    }

    return {
      command: this.binary,
      args
    }
  }

  async buildCommandWithPinning (): Promise<QemuCommandWithPinning> {
    const baseCommand = this.buildCommand()
    if (!this.cpuPinningEnabled || !this.cpuPinningAdapter) {
      return {
        ...baseCommand,
        wrapperCommand: null,
        wrapperArgs: [],
        pinningApplied: false,
        pinnedCores: [],
        numaNodes: []
      }
    }

    const pinningResult = await this.cpuPinningAdapter.generatePinningCommand(
      this.cpuPinningVcpuCount,
      this.cpuPinningStrategy,
      baseCommand.command,
      baseCommand.args
    )

    return {
      command: baseCommand.command,
      args: baseCommand.args,
      wrapperCommand: pinningResult.wrapperCommand,
      wrapperArgs: pinningResult.wrapperArgs,
      pinningApplied: pinningResult.pinningApplied,
      pinnedCores: pinningResult.pinnedCores,
      numaNodes: pinningResult.numaNodes
    }
  }
}
