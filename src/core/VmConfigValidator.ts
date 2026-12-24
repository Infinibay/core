/**
 * VmConfigValidator - Validation, path generation, and UEFI firmware/vars helpers
 *
 * Extracted from VMLifecycle to isolate configuration validation, filesystem path
 * confinement, hardware option sanitization, and UEFI firmware/NVRAM setup into a
 * dedicated, testable module.
 */

import * as fs from 'fs'
import * as path from 'path'
import { Debugger } from '../utils/debug'
import { SPICE_MIN_PORT, SPICE_MAX_PORT } from '../types/display.types'
import {
  VMCreateConfig,
  LifecycleError,
  LifecycleErrorCode,
  DEFAULT_NETWORK_MODEL,
  DEFAULT_DISK_BUS,
  DEFAULT_DISK_CACHE
} from '../types/lifecycle.types'
import { UEFI_FIRMWARE_DIRS } from '../config/systemPaths'

/** Strict allowlist for VM identifiers (vmId and internalName) used in filesystem paths. */
export const SAFE_VM_IDENTIFIER_RE = /^[A-Za-z0-9._-]{1,128}$/

/** Allowed machine types for QEMU */
export const VALID_MACHINE_TYPES = ['q35', 'pc'] as const
/** Allowed disk bus types */
export const VALID_DISK_BUS_TYPES = ['virtio', 'scsi', 'ide', 'sata'] as const
/** Allowed disk cache modes */
export const VALID_DISK_CACHE_MODES = ['writeback', 'writethrough', 'none', 'unsafe'] as const
/** Allowed network models */
export const VALID_NETWORK_MODELS = ['virtio-net-pci', 'e1000'] as const
/** Allowed CPU pinning strategies */
export const VALID_CPU_PINNING_STRATEGIES = ['basic', 'hybrid'] as const
/** Maximum supported network queues */
export const MAX_NETWORK_QUEUES = 4

export type ValidatedMachineType = typeof VALID_MACHINE_TYPES[number]
export type ValidatedDiskBus = typeof VALID_DISK_BUS_TYPES[number]
export type ValidatedDiskCacheMode = typeof VALID_DISK_CACHE_MODES[number]
export type ValidatedNetworkModel = typeof VALID_NETWORK_MODELS[number]
export type ValidatedCpuPinningStrategy = typeof VALID_CPU_PINNING_STRATEGIES[number]

/** Root directories used for VM resource path generation and confinement. */
export interface VMPathDirs {
  diskDir: string
  qmpSocketDir: string
  pidfileDir: string
}

/** Generated and confined filesystem paths for a VM's runtime resources. */
export interface VMResourcePaths {
  diskPaths: string[]
  qmpSocketPath: string
  pidFilePath: string
}

/**
 * Validates that a VM identifier (vmId or internalName) is safe for filesystem paths.
 */
export function isSafeVmIdentifier (value: string): boolean {
  return (
    typeof value === 'string' &&
    SAFE_VM_IDENTIFIER_RE.test(value) &&
    value !== '.' &&
    !value.includes('..') &&
    !value.includes('/') &&
    !value.includes('\\')
  )
}

/**
 * Ensures a target path resolves strictly inside the given root directory.
 */
export function assertConfinedPath (rootDir: string, targetPath: string, label: string): string {
  const resolvedRoot = path.resolve(rootDir)
  const resolvedTarget = path.resolve(targetPath)
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep
  if (!resolvedTarget.startsWith(prefix)) {
    throw new LifecycleError(
      LifecycleErrorCode.INVALID_CONFIG,
      `${label} '${targetPath}' resolves outside allowed directory '${resolvedRoot}'`
    )
  }
  return resolvedTarget
}

/**
 * Validates VM creation configuration.
 *
 * @throws LifecycleError with INVALID_CONFIG if any required field or constraint is violated
 */
export function validateCreateConfig (config: VMCreateConfig): void {
  const errors: string[] = []

  if (!config.vmId || config.vmId.trim().length === 0) {
    errors.push('VM database ID (vmId) is required')
  } else if (!isSafeVmIdentifier(config.vmId)) {
    errors.push(`VM database ID (vmId) contains invalid characters: '${config.vmId}'`)
  }
  if (!config.name || config.name.trim().length === 0) {
    errors.push('VM name is required')
  }
  if (!config.internalName || config.internalName.trim().length === 0) {
    errors.push('VM internal name is required')
  } else if (!isSafeVmIdentifier(config.internalName)) {
    errors.push(`VM internal name contains invalid characters: '${config.internalName}'`)
  }
  if (!config.os || config.os.trim().length === 0) {
    errors.push('OS type is required')
  }
  if (!config.cpuCores || config.cpuCores < 1) {
    errors.push('CPU cores must be at least 1')
  }
  if (!config.ramGB || config.ramGB < 0.5) {
    errors.push('RAM must be at least 0.5 GB')
  }
  // Validate disks array
  if (!config.disks || !Array.isArray(config.disks) || config.disks.length === 0) {
    errors.push('At least one disk configuration is required')
  } else {
    config.disks.forEach((disk, index) => {
      if (!disk.sizeGB || disk.sizeGB < 1) {
        errors.push(`Disk ${index}: size must be at least 1 GB`)
      }
    })
  }
  if (!config.bridge || config.bridge.trim().length === 0) {
    errors.push('Network bridge is required')
  }
  if (!config.displayType || !['spice', 'vnc', 'infinigpu'].includes(config.displayType)) {
    errors.push('Display type must be "spice", "vnc", or "infinigpu"')
  }
  if (config.displayPort === undefined || config.displayPort < 0) {
    errors.push('Display port is required and must be non-negative')
  }

  // Validate CPU pinning strategy if provided
  if (config.cpuPinningStrategy !== undefined) {
    if (!VALID_CPU_PINNING_STRATEGIES.includes(config.cpuPinningStrategy)) {
      errors.push(`Invalid cpuPinningStrategy: '${config.cpuPinningStrategy}'. Must be 'basic' or 'hybrid'`)
    }
  }

  if (errors.length > 0) {
    throw new LifecycleError(
      LifecycleErrorCode.INVALID_CONFIG,
      `Invalid VM configuration: ${errors.join(', ')}`,
      config.vmId,
      { errors }
    )
  }
}

/**
 * Stateful validator bound to a VMLifecycle's resource directories and logger.
 */
export class VmConfigValidator {
  private readonly diskDir: string
  private readonly qmpSocketDir: string
  private readonly pidfileDir: string
  private readonly debug: Debugger

  constructor (dirs: VMPathDirs, debug?: Debugger) {
    this.diskDir = dirs.diskDir
    this.qmpSocketDir = dirs.qmpSocketDir
    this.pidfileDir = dirs.pidfileDir
    this.debug = debug ?? new Debugger('vm-config-validator')
  }

  /**
   * Validates VM creation configuration.
   */
  validateCreateConfig (config: VMCreateConfig): void {
    validateCreateConfig(config)
  }

  /**
   * Validates that a VM identifier (vmId or internalName) is safe for filesystem paths.
   */
  isSafeVmIdentifier (value: string): boolean {
    return isSafeVmIdentifier(value)
  }

  /**
   * Ensures a target path resolves strictly inside the given root directory.
   */
  assertConfinedPath (rootDir: string, targetPath: string, label: string): string {
    return assertConfinedPath(rootDir, targetPath, label)
  }

  /**
   * Generates confined file paths for VM resources.
   *
   * @param internalName - VM internal name
   * @param diskCount - Number of disks (default: 1)
   * @returns Object with disk paths array, QMP socket path, and PID file path
   */
  generatePaths (
    internalName: string,
    diskCount: number = 1,
    diskFormat: 'hdi' | 'qcow2' | 'raw' | Array<'hdi' | 'qcow2' | 'raw'> = 'hdi'
  ): VMResourcePaths {
    if (!isSafeVmIdentifier(internalName)) {
      throw new LifecycleError(
        LifecycleErrorCode.INVALID_CONFIG,
        `Invalid VM internalName for path generation: '${internalName}'`
      )
    }

    const diskPaths: string[] = []
    for (let i = 0; i < diskCount; i++) {
      const fmt = Array.isArray(diskFormat) ? (diskFormat[i] ?? 'hdi') : diskFormat
      const ext = fmt === 'hdi' ? 'hdi' : (fmt === 'raw' ? 'raw' : 'qcow2')
      // First disk has no suffix, subsequent disks have -disk1, -disk2, etc.
      const suffix = i === 0 ? '' : `-disk${i}`
      diskPaths.push(
        assertConfinedPath(
          this.diskDir,
          path.join(this.diskDir, `${internalName}${suffix}.${ext}`),
          'disk path'
        )
      )
    }

    return {
      diskPaths,
      qmpSocketPath: assertConfinedPath(
        this.qmpSocketDir,
        path.join(this.qmpSocketDir, `${internalName}.sock`),
        'QMP socket path'
      ),
      pidFilePath: assertConfinedPath(
        this.pidfileDir,
        path.join(this.pidfileDir, `${internalName}.pid`),
        'PID file path'
      )
    }
  }

  /**
   * Validates machine type and returns a valid value, logging a warning if invalid.
   */
  validateMachineType (value: string | null | undefined): ValidatedMachineType {
    const defaultValue: ValidatedMachineType = 'q35'
    if (!value) return defaultValue

    if (VALID_MACHINE_TYPES.includes(value as ValidatedMachineType)) {
      return value as ValidatedMachineType
    }

    this.debug.log('warn', `Invalid machineType '${value}', using default '${defaultValue}'`)
    return defaultValue
  }

  /**
   * Validates disk bus type and returns a valid value, logging a warning if invalid.
   */
  validateDiskBus (value: string | null | undefined): ValidatedDiskBus {
    const defaultValue = DEFAULT_DISK_BUS as ValidatedDiskBus
    if (!value) return defaultValue

    if (VALID_DISK_BUS_TYPES.includes(value as ValidatedDiskBus)) {
      return value as ValidatedDiskBus
    }

    this.debug.log('warn', `Invalid diskBus '${value}', using default '${defaultValue}'`)
    return defaultValue
  }

  /**
   * Validates disk cache mode and returns a valid value, logging a warning if invalid.
   */
  validateDiskCacheMode (value: string | null | undefined): ValidatedDiskCacheMode {
    const defaultValue = DEFAULT_DISK_CACHE as ValidatedDiskCacheMode
    if (!value) return defaultValue

    if (VALID_DISK_CACHE_MODES.includes(value as ValidatedDiskCacheMode)) {
      return value as ValidatedDiskCacheMode
    }

    this.debug.log('warn', `Invalid diskCacheMode '${value}', using default '${defaultValue}'`)
    return defaultValue
  }

  /**
   * Validates network model and returns a valid value, logging a warning if invalid.
   */
  validateNetworkModel (value: string | null | undefined): ValidatedNetworkModel {
    const defaultValue = DEFAULT_NETWORK_MODEL as ValidatedNetworkModel
    if (!value) return defaultValue

    if (VALID_NETWORK_MODELS.includes(value as ValidatedNetworkModel)) {
      return value as ValidatedNetworkModel
    }

    this.debug.log('warn', `Invalid networkModel '${value}', using default '${defaultValue}'`)
    return defaultValue
  }

  /**
   * Validates CPU pinning strategy and returns a valid value, logging a warning if invalid.
   *
   * @remarks
   * This method provides defensive validation against corrupt database values.
   * If the stored strategy is not 'basic' or 'hybrid', it returns 'basic' as the default.
   */
  validateCpuPinningStrategy (value: string | null | undefined): ValidatedCpuPinningStrategy | undefined {
    if (value === null || value === undefined) return undefined

    if (VALID_CPU_PINNING_STRATEGIES.includes(value as ValidatedCpuPinningStrategy)) {
      return value as ValidatedCpuPinningStrategy
    }

    this.debug.log('warn', `Invalid cpuPinningStrategy '${value}', using default 'basic'`)
    return 'basic'
  }

  /**
   * Validates display port and returns a valid value, logging a warning if invalid.
   *
   * @param port - The port to validate (from database or config)
   * @returns A valid port number within SPICE_MIN_PORT-SPICE_MAX_PORT range, or SPICE_MIN_PORT as default
   */
  validateDisplayPort (port: number | null | undefined): number {
    const defaultPort = SPICE_MIN_PORT

    // Handle NULL or undefined
    if (port === null || port === undefined) {
      return defaultPort
    }

    // Check if it's a valid integer
    if (!Number.isInteger(port)) {
      this.debug.log('warn', `Invalid displayPort '${port}' (not an integer), using default '${defaultPort}'`)
      return defaultPort
    }

    // Check if it's within valid range
    if (port < SPICE_MIN_PORT || port > SPICE_MAX_PORT) {
      this.debug.log('warn', `Invalid displayPort '${port}' (out of range ${SPICE_MIN_PORT}-${SPICE_MAX_PORT}), using default '${defaultPort}'`)
      return defaultPort
    }

    return port
  }

  /**
   * Calculates optimal network queue count based on CPU cores.
   * Multi-queue networking improves performance by parallelizing packet processing.
   *
   * @param cpuCores - Number of VM CPU cores
   * @param configuredQueues - Explicitly configured queue count (nullable)
   * @returns Queue count (1-4, where 1 = single queue, >1 = multi-queue with vhost)
   */
  calculateNetworkQueues (cpuCores: number, configuredQueues: number | null | undefined): number {
    // Explicit configuration takes precedence
    if (configuredQueues !== null && configuredQueues !== undefined) {
      // Warn if configured value exceeds maximum
      if (configuredQueues > MAX_NETWORK_QUEUES) {
        this.debug.log('warn', `Configured networkQueues (${configuredQueues}) exceeds maximum (${MAX_NETWORK_QUEUES}), clamping to ${MAX_NETWORK_QUEUES}`)
      }
      // Clamp to valid range: 1 to MAX_NETWORK_QUEUES
      return Math.max(1, Math.min(configuredQueues, MAX_NETWORK_QUEUES))
    }

    // Auto-calculate: min(cpuCores, 4)
    return Math.min(cpuCores, MAX_NETWORK_QUEUES)
  }

  /**
   * Validates UEFI firmware path, confines it via realpathSync to an explicit
   * allowlist of host firmware directories, and checks readability.
   * Returns the validated canonical path or null if firmware should not be used.
   */
  validateUefiFirmware (firmwarePath: string | null | undefined): string | null {
    if (!firmwarePath) return null

    // Resolve symlinks to prevent symlink escape out of allowed firmware directories
    let realPath: string
    try {
      realPath = fs.realpathSync(firmwarePath)
    } catch {
      this.debug.log('warn', `UEFI firmware file not found: ${firmwarePath}. Falling back to BIOS boot.`)
      return null
    }

    const isAllowed = UEFI_FIRMWARE_DIRS.some((allowedDir) => {
      let resolvedAllowed: string
      try {
        resolvedAllowed = fs.realpathSync(allowedDir)
      } catch {
        resolvedAllowed = path.resolve(allowedDir)
      }
      const prefix = resolvedAllowed.endsWith(path.sep) ? resolvedAllowed : resolvedAllowed + path.sep
      return realPath.startsWith(prefix)
    })

    if (!isAllowed) {
      this.debug.log(
        'warn',
        `UEFI firmware path '${firmwarePath}' (resolved: '${realPath}') is outside allowed directories [${UEFI_FIRMWARE_DIRS.join(', ')}]. Falling back to BIOS boot.`
      )
      return null
    }

    // Validate it's a readable file
    try {
      fs.accessSync(realPath, fs.constants.R_OK)
    } catch {
      this.debug.log('warn', `UEFI firmware file not readable: ${realPath}. Falling back to BIOS boot.`)
      return null
    }

    return realPath
  }

  /**
   * Validates that hugepages are available on the host system.
   * Checks if /dev/hugepages is mounted as hugetlbfs and accessible.
   *
   * @param enabled - Whether hugepages should be enabled
   * @returns true if hugepages should be used, false otherwise
   */
  validateHugepages (enabled: boolean | null | undefined): boolean {
    if (!enabled) return false

    const hugepagesPath = '/dev/hugepages'

    // Check if directory exists
    if (!fs.existsSync(hugepagesPath)) {
      this.debug.log('warn', `Hugepages requested but ${hugepagesPath} does not exist. Ensure hugepages are configured in kernel. Falling back to standard memory.`)
      return false
    }

    // Check if directory is accessible (readable and writable)
    try {
      fs.accessSync(hugepagesPath, fs.constants.R_OK | fs.constants.W_OK)
    } catch {
      this.debug.log('warn', `Hugepages requested but ${hugepagesPath} is not accessible. Check permissions and mount status. Falling back to standard memory.`)
      return false
    }

    // Verify that /dev/hugepages is actually mounted as hugetlbfs
    // by reading /proc/mounts and checking for a matching entry
    try {
      const mounts = fs.readFileSync('/proc/mounts', 'utf8')
      // Each line in /proc/mounts: device mountpoint fstype options dump pass
      // We look for a line where mountpoint is /dev/hugepages and fstype is hugetlbfs
      const isHugetlbfsMounted = mounts.split('\n').some(line => {
        const parts = line.split(/\s+/)
        // parts[1] = mountpoint, parts[2] = filesystem type
        return parts[1] === hugepagesPath && parts[2] === 'hugetlbfs'
      })

      if (!isHugetlbfsMounted) {
        this.debug.log('warn', `Hugepages requested but ${hugepagesPath} is not mounted as hugetlbfs. Run 'mount -t hugetlbfs hugetlbfs ${hugepagesPath}' or add to /etc/fstab. Falling back to standard memory.`)
        return false
      }
    } catch {
      this.debug.log('warn', `Hugepages requested but unable to read /proc/mounts to verify hugetlbfs mount. Falling back to standard memory.`)
      return false
    }

    // Validation passed
    return true
  }

  /**
   * Sets up per-VM UEFI variables file.
   *
   * Creates a copy of the OVMF_VARS template file for each VM to store
   * persistent UEFI settings (boot entries, secure boot state, etc.).
   *
   * @param vmId - The VM identifier used for naming the vars file
   * @param firmwarePath - Path to OVMF_CODE firmware (used to find matching OVMF_VARS)
   * @returns Path to the VM-specific vars file, or null if setup failed
   */
  setupUefiVars (vmId: string, firmwarePath: string): string | null {
    if (!isSafeVmIdentifier(vmId)) {
      throw new LifecycleError(
        LifecycleErrorCode.INVALID_CONFIG,
        `Invalid VM identifier for UEFI vars path: '${vmId}'`,
        vmId
      )
    }

    try {
      // Determine the OVMF_VARS template path based on the OVMF_CODE path
      // E.g., /usr/share/OVMF/OVMF_CODE_4M.fd -> /usr/share/OVMF/OVMF_VARS_4M.fd
      const firmwareDir = path.dirname(firmwarePath)
      const firmwareBasename = path.basename(firmwarePath)

      // Build template paths based on firmware variant (4M or legacy)
      const is4M = firmwareBasename.includes('_4M')
      const varsSuffix = is4M ? '_4M' : ''

      const templatePaths = [
        path.join(firmwareDir, `OVMF_VARS${varsSuffix}.fd`),
        path.join(firmwareDir, `OVMF_VARS${varsSuffix}.ms.fd`),
        `/usr/share/OVMF/OVMF_VARS${varsSuffix}.fd`,
        `/usr/share/edk2/ovmf/OVMF_VARS${varsSuffix}.fd`,
        // Fallback to legacy paths if 4M variant not found
        path.join(firmwareDir, 'OVMF_VARS.fd'),
        '/usr/share/OVMF/OVMF_VARS.fd',
        '/usr/share/edk2/ovmf/OVMF_VARS.fd'
      ]

      // Find the first existing template
      let templatePath: string | null = null
      for (const candidate of templatePaths) {
        if (fs.existsSync(candidate)) {
          templatePath = candidate
          break
        }
      }

      if (!templatePath) {
        this.debug.log('warn', 'UEFI vars template not found. UEFI settings will not persist between reboots.')
        return null
      }

      // Create the per-VM vars file path confined strictly inside diskDir
      const varsFilename = `uefi-vars-${vmId}.fd`
      const varsPath = assertConfinedPath(
        this.diskDir,
        path.join(this.diskDir, varsFilename),
        'UEFI vars path'
      )

      // Copy template if vars file doesn't exist
      if (!fs.existsSync(varsPath)) {
        this.debug.log('info', `Creating UEFI vars file from template: ${templatePath}`)
        fs.copyFileSync(templatePath, varsPath)
        // Restrict permissions to owner read/write only (avoid world-readable NVRAM)
        fs.chmodSync(varsPath, 0o600)
      }

      return varsPath
    } catch (error) {
      if (error instanceof LifecycleError) {
        throw error
      }
      this.debug.log('warn', `Failed to setup UEFI vars file: ${error}. UEFI settings will not persist.`)
      return null
    }
  }
}
