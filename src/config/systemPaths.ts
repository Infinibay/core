/**
 * Centralized host/system path configuration for Infinibay Core.
 *
 * Every path has a production-safe default and can be overridden via
 * environment variables for custom host layouts, containers, or tests.
 */

import * as path from 'path'

const DEFAULT_NFTABLES_PERSIST_DIR = '/etc/infinization/nftables'
const DEFAULT_ROMS_DIR = '/var/lib/infinibay/roms'
const DEFAULT_UEFI_FIRMWARE_DIRS: readonly string[] = [
  '/usr/share/OVMF',
  '/usr/share/edk2',
  '/usr/share/qemu',
  '/usr/share/AAVMF'
]
const DEFAULT_NFT_BINARY = '/usr/sbin/nft'

/**
 * Read a canonical `INFINIBAY_CORE_*` env var with backward-compatible fallback
 * to its deprecated `INFINIZATION_*` counterpart.
 */
export function getCoreEnv (canonicalKey: string, legacyKey: string): string | undefined {
  const canonical = process.env[canonicalKey]?.trim()
  if (canonical) return canonical
  const legacy = process.env[legacyKey]?.trim()
  return legacy || undefined
}

/**
 * Resolve whether the QEMU seccomp sandbox opt-out env var is active.
 * Checks `INFINIBAY_CORE_DISABLE_SANDBOX` first, falling back to legacy
 * `INFINIZATION_DISABLE_SANDBOX`. Accepts `'1'` or `'true'`.
 */
export function isDisableSandboxEnv (): boolean {
  const raw = getCoreEnv('INFINIBAY_CORE_DISABLE_SANDBOX', 'INFINIZATION_DISABLE_SANDBOX')
  return raw === '1' || raw === 'true'
}

function parseDirList (envValue: string | undefined, fallback: readonly string[]): readonly string[] {
  if (!envValue || envValue.trim().length === 0) {
    return fallback
  }
  const dirs = envValue
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  return dirs.length > 0 ? dirs : fallback
}

/** Directory where nftables persistence snapshots and lock files are stored. */
export const NFTABLES_PERSIST_DIR: string =
  getCoreEnv('INFINIBAY_CORE_NFTABLES_PERSIST_DIR', 'INFINIZATION_NFTABLES_PERSIST_DIR') || DEFAULT_NFTABLES_PERSIST_DIR

/** Allowed directory for GPU/PCI passthrough ROM files. */
export const ROMS_DIR: string =
  getCoreEnv('INFINIBAY_CORE_ROMS_DIR', 'INFINIZATION_ROMS_DIR') || DEFAULT_ROMS_DIR

/** Allowed host directories containing UEFI/OVMF firmware images. */
export const UEFI_FIRMWARE_DIRS: readonly string[] = parseDirList(
  getCoreEnv('INFINIBAY_CORE_UEFI_FIRMWARE_DIRS', 'INFINIZATION_UEFI_FIRMWARE_DIRS'),
  DEFAULT_UEFI_FIRMWARE_DIRS
)

/** Path to the nftables binary used in exported ruleset shebangs. */
export const NFT_BINARY: string =
  getCoreEnv('INFINIBAY_CORE_NFT_BINARY', 'INFINIZATION_NFT_BINARY') || DEFAULT_NFT_BINARY

/** Supported hypervisor execution backends. Defaults to 'qemu'. */
export type HypervisorKind = 'qemu' | 'hyperion'

const DEFAULT_HYPERION_BINARY = '/usr/local/bin/hyperion'
const DEFAULT_HYPERION_FB_DIR = '/dev/shm/hyperion'
const DEFAULT_HYPERION_RUN_DIR = '/run/hyperion'

/**
 * Resolve the active hypervisor backend (`'qemu'` default, or `'hyperion'` when
 * `INFINIBAY_HYPERVISOR=hyperion` or explicitly overridden).
 */
export function getHypervisorKind (override?: HypervisorKind): HypervisorKind {
  if (override === 'hyperion' || override === 'qemu') {
    return override
  }
  const raw = process.env.INFINIBAY_HYPERVISOR?.trim().toLowerCase()
  return raw === 'hyperion' ? 'hyperion' : 'qemu'
}

/** Path to the Hyperion VMM binary (`INFINIBAY_HYPERION_BIN`). */
export function getHyperionBinary (): string {
  return process.env.INFINIBAY_HYPERION_BIN?.trim() || DEFAULT_HYPERION_BINARY
}

/** Shared-memory directory for Hyperion HFB0 framebuffers (`INFINIBAY_HYPERION_FB_DIR`). */
export function getHyperionFbDir (): string {
  return process.env.INFINIBAY_HYPERION_FB_DIR?.trim() || DEFAULT_HYPERION_FB_DIR
}

/** Runtime directory for Hyperion control sockets (`INFINIBAY_HYPERION_RUN_DIR`). */
export function getHyperionRunDir (): string {
  return process.env.INFINIBAY_HYPERION_RUN_DIR?.trim() || DEFAULT_HYPERION_RUN_DIR
}
