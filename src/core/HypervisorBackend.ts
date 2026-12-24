/**
 * HypervisorBackend - Shared hypervisor-agnostic process and control client interfaces
 *
 * Allows VMLifecycle, EventHandler, StateSync, InstallationMonitor, UnattendedInstaller,
 * and Infinization to drive either QEMU (`QemuProcess` + `QMPClient`) or Hyperion
 * (`HyperionProcess` + `HyperionCtlClient`) cleanly behind `INFINIBAY_HYPERVISOR`.
 */

import type { EventEmitter } from 'events'
import type {
  QMPStatusInfo,
  QMPCpuInfo,
  QMPBlockInfo,
  QMPBalloonInfo
} from '../types/qmp.types'
import { getHypervisorKind, type HypervisorKind } from '../config/systemPaths'

export { getHypervisorKind, type HypervisorKind }

/**
 * Common control-plane client interface implemented by both `QMPClient` (QEMU QMP)
 * and `HyperionCtlClient` (Hyperion `hyperionctl/1.0` NDJSON).
 *
 * Implementations emit lifecycle events (`SHUTDOWN`, `POWERDOWN`, `RESET`, `STOP`,
 * `RESUME`, `SUSPEND`, `WAKEUP`, `disconnect`, `reconnect`, `reconnect_failed`)
 * via EventEmitter.
 */
export interface VMControlClient extends EventEmitter {
  connect (): Promise<void>
  disconnect (): Promise<void>
  isConnected (): boolean
  isReconnecting (): boolean
  execute<T = unknown> (command: string, args?: Record<string, unknown>): Promise<T>
  queryStatus (): Promise<QMPStatusInfo>
  powerdown (): Promise<void>
  reset (): Promise<void>
  stop (): Promise<void>
  cont (): Promise<void>
  quit (options?: { ignoreErrors?: boolean }): Promise<void>
  eject (device: string, force?: boolean): Promise<void>
  queryCpus (): Promise<QMPCpuInfo[]>
  queryBlock (): Promise<QMPBlockInfo[]>
  balloon (value: number): Promise<void>
  queryBalloon (): Promise<QMPBalloonInfo>
}

/**
 * Common spawned-process handle interface implemented by `QemuProcess` and
 * `HyperionProcess`.
 */
export interface VMProcessHandle {
  setQmpSocketPath (path: string): void
  setPidFilePath (path: string): void
  setIdentityToken (token: string): void
  start (): Promise<void>
  stop (timeoutMs?: number): Promise<void>
  forceKill (): Promise<void>
  isAlive (): boolean
  getPid (): number | null
}
