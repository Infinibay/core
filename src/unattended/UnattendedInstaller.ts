/**
 * UnattendedInstaller - Orchestrates automated OS installation
 *
 * This class coordinates unattended OS installations by:
 * - Importing and instantiating backend unattended managers
 * - Generating custom ISOs with automated installation configurations
 * - Mounting installation media in QEMU
 * - Monitoring installation progress via QMP events
 * - Cleaning up temporary files after installation
 *
 * @example
 * ```typescript
 * const installer = new UnattendedInstaller({
 *   vmId: 'vm-123',
 *   os: 'ubuntu',
 *   username: 'admin',
 *   password: 'secure123',
 *   applications: [firefoxApp, chromeApp]
 * })
 *
 * const isoPath = await installer.generateInstallationISO()
 * installer.mountInstallationMedia(commandBuilder, isoPath)
 *
 * // After VM starts...
 * await installer.monitorInstallation(qmpClient, isoPath)
 * ```
 */

import * as path from 'path'
import { promises as fsPromises } from 'fs'
import { QemuCommandBuilder } from '../core/QemuCommandBuilder'
import type { HyperionSpecBuilder } from '../core/HyperionSpecBuilder'
import type { VMControlClient } from '../core/HypervisorBackend'
import { Debugger } from '../utils/debug'
import { InstallationMonitor } from './InstallationMonitor'
import {
  OSType,
  UnattendedInstallConfig,
  UnattendedApplication,
  ScriptExecutionConfig,
  InstallationResult,
  MonitorConfig,
  UnattendedError,
  UnattendedErrorCode,
  CDROM_DEVICE_NAME,
  ISO_BOOT_ORDER,
  INSTALLED_DISK_BOOT,
  DEFAULT_MAX_RESETS,
  DEFAULT_CHECK_INTERVAL,
  getInstallationTimeout,
  isUnattendedError
} from '../types/unattended.types'

/**
 * Interface for backend unattended managers.
 * All managers share this common interface for ISO generation.
 */
export interface UnattendedManagerInterface {
  generateNewImage (): Promise<string>
}

/**
 * Factory function for creating an OS-specific unattended manager instance.
 * Allows callers to inject manager implementations without relying on relative
 * `require()` paths into the backend package.
 */
export type UnattendedManagerFactory = (
  config: UnattendedInstallConfig
) => UnattendedManagerInterface | Promise<UnattendedManagerInterface>

/**
 * Optional map of OS types to injected manager factories.
 */
export type UnattendedManagerFactories = Partial<Record<OSType, UnattendedManagerFactory>>

/**
 * Manager constructor signature
 */
type ManagerConstructor = new (
  username: string,
  password: string,
  applications: UnattendedApplication[],
  vmId?: string,
  scripts?: ScriptExecutionConfig[]
) => UnattendedManagerInterface

/**
 * Configuration options for UnattendedInstaller
 */
export interface UnattendedInstallerOptions {
  /** Path to the backend services directory containing unattended managers */
  backendServicesPath?: string
  /** Monitoring configuration */
  monitorConfig?: Partial<MonitorConfig>
  /**
   * Optional dependency-injected manager factories keyed by OSType.
   * When provided for the target OS, used instead of dynamically requiring
   * backend service modules via `backendServicesPath`.
   */
  managerFactories?: UnattendedManagerFactories
}

/**
 * Default path to backend services (relative to this file)
 * Can be overridden via INFINIBAY_BACKEND_SERVICES_PATH environment variable
 * or via constructor options
 */
const DEFAULT_BACKEND_SERVICES_PATH = path.resolve(__dirname, '../../../backend/app/services')

/**
 * UnattendedInstaller orchestrates the entire unattended installation process.
 */
export class UnattendedInstaller {
  private readonly debug: Debugger
  private readonly config: UnattendedInstallConfig
  private readonly monitorConfig: MonitorConfig
  private readonly backendServicesPath: string
  private readonly managerFactories?: UnattendedManagerFactories
  private manager: UnattendedManagerInterface | null = null

  /**
   * Creates a new UnattendedInstaller instance
   *
   * @param config - Unattended installation configuration
   * @param options - Optional installer options (backendServicesPath, monitorConfig)
   *
   * @remarks
   * The backend services path can be configured in three ways (in order of precedence):
   * 1. Via the `options.backendServicesPath` parameter
   * 2. Via the `INFINIBAY_BACKEND_SERVICES_PATH` environment variable
   * 3. Default: Relative path to `../../../backend/app/services` from this module
   */
  constructor (config: UnattendedInstallConfig, options?: UnattendedInstallerOptions) {
    this.debug = new Debugger('unattended-installer')
    this.config = config

    // Determine backend services path
    this.backendServicesPath = options?.backendServicesPath ??
      process.env.INFINIBAY_BACKEND_SERVICES_PATH ??
      DEFAULT_BACKEND_SERVICES_PATH
    this.managerFactories = options?.managerFactories

    // Use OS-specific timeout if not explicitly provided
    const osTimeout = getInstallationTimeout(config.os)
    this.monitorConfig = {
      timeout: options?.monitorConfig?.timeout ?? osTimeout,
      maxResets: options?.monitorConfig?.maxResets ?? DEFAULT_MAX_RESETS,
      checkInterval: options?.monitorConfig?.checkInterval ?? DEFAULT_CHECK_INTERVAL
    }
    this.debug.log(`Using installation timeout: ${this.monitorConfig.timeout}ms (${Math.round(this.monitorConfig.timeout / 60000)} minutes) for ${config.os}`)

    this.debug.log(`Backend services path: ${this.backendServicesPath}`)
    this.validateConfig()
  }

  /**
   * Generates a custom installation ISO with automated configuration
   *
   * @returns Promise resolving to the path of the generated ISO
   * @throws UnattendedError if ISO generation fails
   */
  public async generateInstallationISO (): Promise<string> {
    this.debug.log(`Generating installation ISO for ${this.config.os}`)

    try {
      // Get the appropriate manager for the OS
      const manager = await this.getManagerForOS(this.config.os)
      this.manager = manager

      // Generate the custom ISO
      const isoPath = await manager.generateNewImage()

      this.debug.log(`Installation ISO generated: ${isoPath}`)
      return isoPath
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new UnattendedError(
        UnattendedErrorCode.ISO_GENERATION_FAILED,
        `Failed to generate installation ISO: ${message}`,
        error instanceof Error ? error : undefined,
        this.config.vmId
      )
    }
  }

  /**
   * Mounts the installation ISO as a CD-ROM in the QEMU command builder
   *
   * @param builder - QemuCommandBuilder instance
   * @param isoPath - Path to the installation ISO
   */
  public mountInstallationMedia (builder: QemuCommandBuilder | HyperionSpecBuilder, isoPath: string): void {
    this.debug.log(`Mounting installation media: ${isoPath}`)

    try {
      // Add CD-ROM with the installation ISO
      builder.addCdrom(isoPath)

      // Boot the installer CD ONCE, then fall back to the disk on every
      // subsequent (guest-initiated) reboot. ISO_BOOT_ORDER[0] is the CD.
      // A plain order=dc would re-enter the installer after it finishes and
      // reboots — a boot/install loop. once= makes the post-install reboot land
      // on the freshly-installed disk instead.
      builder.setBootOrder([INSTALLED_DISK_BOOT], { once: ISO_BOOT_ORDER[0] })

      this.debug.log('Installation media mounted successfully')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new UnattendedError(
        UnattendedErrorCode.MOUNT_FAILED,
        `Failed to mount installation media: ${message}`,
        error instanceof Error ? error : undefined,
        this.config.vmId
      )
    }
  }

  /**
   * Monitors the installation progress via QMP events
   *
   * This method attaches to QMP events and monitors the installation
   * until completion or failure. It automatically handles cleanup.
   *
   * @param qmpClient - Connected QMPClient instance
   * @param isoPath - Path to the installation ISO (for cleanup)
   * @returns Promise resolving to the installation result
   */
  public async monitorInstallation (
    qmpClient: VMControlClient,
    isoPath: string
  ): Promise<InstallationResult> {
    this.debug.log('Starting installation monitoring')

    const monitor = new InstallationMonitor(qmpClient, this.monitorConfig)

    // Forward progress events
    monitor.on('progress', (progress) => {
      this.debug.log(`Installation progress: ${progress.phase} - ${progress.message}`)
    })

    let cleanedUp = false
    try {
      // Start monitoring
      const result = await monitor.start()

      // Update the ISO path in the result
      result.isoPath = isoPath

      // Clean up installation media on completion (eject is best-effort;
      // the temp ISO is always unlinked — see cleanupInstallationMedia).
      await this.cleanupInstallationMedia(qmpClient, isoPath)
      cleanedUp = true

      return result
    } catch (error) {
      // Ensure monitor is stopped on error
      monitor.stop()

      // If it's already an UnattendedError, rethrow unchanged to preserve the error code
      if (isUnattendedError(error)) {
        throw error
      }

      // Wrap non-UnattendedError in an appropriate error type
      const message = error instanceof Error ? error.message : String(error)
      throw new UnattendedError(
        UnattendedErrorCode.MONITORING_ERROR,
        `Installation monitoring failed: ${message}`,
        error instanceof Error ? error : undefined,
        this.config.vmId
      )
    } finally {
      // ALWAYS reclaim the temp ISO (hundreds of MB), even on timeout / reset-
      // limit / monitoring error — previously it leaked on every non-success path.
      if (!cleanedUp) {
        try {
          await this.cleanupInstallationMedia(qmpClient, isoPath)
        } catch (cleanupError) {
          this.debug.log('warn', `Failed to clean up installation media on failure path: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
        }
      }
    }
  }

  /**
   * Cleans up installation media after installation completes
   *
   * This method ejects the CD-ROM and deletes the temporary ISO file.
   *
   * @param qmpClient - Connected QMPClient instance
   * @param isoPath - Path to the installation ISO to delete
   */
  public async cleanupInstallationMedia (
    qmpClient: VMControlClient,
    isoPath: string
  ): Promise<void> {
    this.debug.log('Cleaning up installation media')

    // Eject the CD-ROM
    try {
      if (qmpClient.isConnected()) {
        await qmpClient.eject(CDROM_DEVICE_NAME, true)
        this.debug.log('CD-ROM ejected successfully')
      }
    } catch (error) {
      // Log but don't fail - CD-ROM ejection is not critical
      this.debug.log('warn', `Failed to eject CD-ROM: ${error instanceof Error ? error.message : String(error)}`)
    }

    // Delete the temporary ISO file
    try {
      await fsPromises.unlink(isoPath)
      this.debug.log(`Temporary ISO deleted: ${isoPath}`)
    } catch (error) {
      // Log but don't fail - file cleanup is not critical
      this.debug.log('warn', `Failed to delete temporary ISO: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Returns the installation configuration
   */
  public getConfig (): UnattendedInstallConfig {
    return { ...this.config }
  }

  // ===========================================================================
  // Private Methods
  // ===========================================================================

  /**
   * Validates the installation configuration
   */
  private validateConfig (): void {
    const errors: string[] = []

    if (!this.config.vmId || this.config.vmId.trim().length === 0) {
      errors.push('VM ID is required')
    }

    if (!this.config.os) {
      errors.push('Operating system type is required')
    }

    if (!this.config.username || this.config.username.trim().length === 0) {
      errors.push('Username is required')
    } else if (!/^[A-Za-z0-9._-]{1,64}$/.test(this.config.username)) {
      // The username is written verbatim into an autounattend.xml / preseed file;
      // restrict it to a safe charset so it cannot inject XML/preseed control
      // characters or markup into the generated answer file.
      errors.push('Username contains invalid characters (allowed: letters, digits, . _ -)')
    }

    if (!this.config.password || this.config.password.length === 0) {
      errors.push('Password is required')
    } else if (/[<>&"'`$\r\n\x00\\]/.test(this.config.password)) {
      // Reject XML/shell/YAML/kickstart breakout and control characters that
      // could break out of the answer-file field (managers do not escape them).
      errors.push('Password contains characters that are unsafe for the answer file (<, >, &, ", \', `, $, \\, newlines)')
    }

    if (this.config.hostname && !/^[A-Za-z0-9-]{1,63}$/.test(this.config.hostname)) {
      errors.push('Hostname contains invalid characters (allowed: letters, digits, -)')
    }

    // OS-specific validation
    if (this.config.os === 'windows10' || this.config.os === 'windows11') {
      // Windows can work without product key (will activate later)
    }

    if (errors.length > 0) {
      throw new UnattendedError(
        UnattendedErrorCode.INVALID_CONFIG,
        `Invalid unattended install configuration: ${errors.join(', ')}`,
        undefined,
        this.config.vmId,
        { errors }
      )
    }
  }

  /**
   * Gets the appropriate unattended manager for the specified OS
   *
   * @param os - Target operating system
   * @returns Instantiated manager for the OS
   */
  private async getManagerForOS (os: OSType): Promise<UnattendedManagerInterface> {
    this.debug.log(`Loading manager for OS: ${os}`)

    // Prefer dependency-injected manager factory when provided for this OS
    const injectedFactory = this.managerFactories?.[os]
    if (injectedFactory) {
      this.debug.log(`Using injected manager factory for OS: ${os}`)
      return await injectedFactory(this.config)
    }

    try {
      let ManagerClass: ManagerConstructor
      let managerModuleName: string

      switch (os) {
        case 'ubuntu':
          managerModuleName = 'cloudInitInstaller'
          break

        case 'windows10':
        case 'windows11':
          managerModuleName = 'unattendedWindowsManager'
          break

        case 'fedora':
          managerModuleName = 'kickstartInstaller'
          break

        default:
          throw new UnattendedError(
            UnattendedErrorCode.UNSUPPORTED_OS,
            `Unsupported operating system: ${os}`,
            undefined,
            this.config.vmId
          )
      }

      const managerModulePath = path.join(this.backendServicesPath, managerModuleName)
      this.debug.log(`Loading manager module from: ${managerModulePath}`)

      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const managerModule = require(managerModulePath)

        // Get the appropriate export based on OS
        switch (os) {
          case 'ubuntu':
            ManagerClass = managerModule.CloudInitInstaller ?? managerModule.UnattendedUbuntuManager
            break
          case 'windows10':
          case 'windows11':
            ManagerClass = managerModule.UnattendedWindowsManager
            break
          case 'fedora':
            ManagerClass = managerModule.KickstartInstaller ?? managerModule.UnattendedRedHatManager
            break
          default:
            throw new Error(`No manager class found for ${os}`)
        }
      } catch (moduleError) {
        const errMsg = moduleError instanceof Error ? moduleError.message : String(moduleError)
        throw new UnattendedError(
          UnattendedErrorCode.MANAGER_NOT_FOUND,
          `Failed to load unattended manager module for ${os} from '${managerModulePath}'. ` +
          `Ensure the backend services path is correct. ` +
          `You can configure it via INFINIBAY_BACKEND_SERVICES_PATH environment variable ` +
          `or the backendServicesPath constructor option. Error: ${errMsg}`,
          moduleError instanceof Error ? moduleError : undefined,
          this.config.vmId,
          { managerModulePath, os }
        )
      }

      // Convert applications to the format expected by backend managers
      const applications = this.config.applications?.map(app => ({
        id: app.id,
        name: app.name,
        description: app.description ?? null,
        version: app.version ?? null,
        url: app.url ?? null,
        icon: app.icon ?? null,
        os: app.os,
        installCommand: app.installCommand,
        parameters: app.parameters,
        createdAt: new Date(),
        updatedAt: new Date()
      })) ?? []

      // Instantiate the OS-specific manager with its exact constructor signature.
      let manager: UnattendedManagerInterface
      switch (os) {
        case 'windows10':
        case 'windows11': {
          const version = os === 'windows11' ? 11 : 10
          const WinCtor = ManagerClass as unknown as new (
            version: number,
            username: string,
            password: string,
            productKey: string | undefined,
            applications: UnattendedApplication[],
            vmId?: string,
            scripts?: ScriptExecutionConfig[],
            enableCommandLogging?: boolean,
            timezone?: string
          ) => UnattendedManagerInterface & { init?: () => Promise<void> }
          const winManager = new WinCtor(
            version,
            this.config.username,
            this.config.password,
            this.config.productKey,
            applications as unknown as UnattendedApplication[],
            this.config.vmId,
            this.config.scripts ?? [],
            true,
            this.config.timezone ?? 'UTC'
          )
          if (typeof winManager.init === 'function') {
            await winManager.init()
          }
          manager = winManager
          break
        }
        case 'fedora': {
          const KsCtor = ManagerClass as unknown as new (
            username: string,
            password: string,
            applications: UnattendedApplication[],
            vmId?: string,
            locale?: string,
            keyboard?: string,
            timezone?: string,
            opts?: { scripts?: ScriptExecutionConfig[] }
          ) => UnattendedManagerInterface
          manager = new KsCtor(
            this.config.username,
            this.config.password,
            applications as unknown as UnattendedApplication[],
            this.config.vmId,
            this.config.locale,
            this.config.keyboard,
            this.config.timezone,
            { scripts: this.config.scripts ?? [] }
          )
          break
        }
        case 'ubuntu':
        default: {
          const CiCtor = ManagerClass as unknown as new (
            username: string,
            password: string,
            applications: UnattendedApplication[],
            vmId?: string,
            scripts?: ScriptExecutionConfig[],
            opts?: { locale?: string; keyboard?: string; timezone?: string }
          ) => UnattendedManagerInterface
          manager = new CiCtor(
            this.config.username,
            this.config.password,
            applications as unknown as UnattendedApplication[],
            this.config.vmId,
            this.config.scripts ?? [],
            {
              locale: this.config.locale,
              keyboard: this.config.keyboard,
              timezone: this.config.timezone
            }
          )
          break
        }
      }

      this.debug.log(`Manager loaded successfully for ${os}`)
      return manager
    } catch (error) {
      // If it's already an UnattendedError, rethrow
      if (isUnattendedError(error)) {
        throw error
      }

      const message = error instanceof Error ? error.message : String(error)
      throw new UnattendedError(
        UnattendedErrorCode.MANAGER_NOT_FOUND,
        `Failed to load unattended manager for ${os}: ${message}`,
        error instanceof Error ? error : undefined,
        this.config.vmId
      )
    }
  }
}
