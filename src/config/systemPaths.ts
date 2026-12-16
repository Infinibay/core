/**
 * Centralized host/system path configuration for Infinization.
 *
 * Every path has a production-safe default and can be overridden via
 * environment variables for custom host layouts, containers, or tests.
 */

import * as path from 'path'

const DEFAULT_NFTABLES_PERSIST_DIR = '/etc/infinization/nftables'
const DEFAULT_ROMS_DIR = '/var/lib/infinization/roms'
const DEFAULT_UEFI_FIRMWARE_DIRS: readonly string[] = [
  '/usr/share/OVMF',
  '/usr/share/edk2',
  '/usr/share/qemu',
  '/usr/share/AAVMF'
]
const DEFAULT_NFT_BINARY = '/usr/sbin/nft'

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
  process.env.INFINIZATION_NFTABLES_PERSIST_DIR?.trim() || DEFAULT_NFTABLES_PERSIST_DIR

/** Allowed directory for GPU/PCI passthrough ROM files. */
export const ROMS_DIR: string =
  process.env.INFINIZATION_ROMS_DIR?.trim() || DEFAULT_ROMS_DIR

/** Allowed host directories containing UEFI/OVMF firmware images. */
export const UEFI_FIRMWARE_DIRS: readonly string[] = parseDirList(
  process.env.INFINIZATION_UEFI_FIRMWARE_DIRS,
  DEFAULT_UEFI_FIRMWARE_DIRS
)

/** Path to the nftables binary used in exported ruleset shebangs. */
export const NFT_BINARY: string =
  process.env.INFINIZATION_NFT_BINARY?.trim() || DEFAULT_NFT_BINARY
