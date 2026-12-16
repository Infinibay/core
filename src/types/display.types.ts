/**
 * Display configuration types for SPICE and VNC protocols
 * @module types/display
 */

// Re-export canonical types from qemu.types
import { DisplayType, VgaType } from './qemu.types'
export { DisplayType, VgaType }

// ============================================================================
// Constants
// ============================================================================

/** Base port for VNC display numbers (actual port = 5900 + display number) */
export const VNC_BASE_PORT = 5900

/** Maximum password length for VNC (QEMU limitation) */
export const VNC_MAX_PASSWORD_LENGTH = 8

/** Minimum valid SPICE port */
export const SPICE_MIN_PORT = 5900

/** Maximum valid SPICE port */
export const SPICE_MAX_PORT = 65535

/**
 * Default listen address for SPICE — LOOPBACK, not 0.0.0.0.
 *
 * A display server bound to 0.0.0.0 is reachable from any host that can route to
 * the hypervisor; combined with passwordless auto-`disable-ticketing` that was an
 * unauthenticated remote framebuffer/keyboard/clipboard for every VM. We default
 * to loopback so the backend must opt in (and authenticate) to expose a console
 * off-host. Callers that need remote access should bind a management interface and
 * set a per-VM password (delivered over QMP, not the cmdline).
 */
export const DEFAULT_SPICE_ADDR = '127.0.0.1'

/** Default listen address for VNC — loopback (see DEFAULT_SPICE_ADDR). */
export const DEFAULT_VNC_ADDR = '127.0.0.1'

/** Loopback addresses considered "not reachable off-host" for fail-closed checks. */
export const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', 'localhost'])

/** True if `addr` is a loopback bind (safe to run unauthenticated). */
export function isLoopbackAddr (addr: string): boolean {
  return LOOPBACK_ADDRS.has(addr.trim().toLowerCase())
}

/** Wildcard bind addresses — always bindable regardless of host IP. */
export const WILDCARD_ADDRS = new Set(['0.0.0.0', '::', '*'])

/**
 * Resolve the address QEMU should actually bind the display server to,
 * self-healing a persisted address that can no longer be bound.
 *
 * A concrete routable IP that was frozen into the DB (e.g. the host/container
 * address at create time) becomes UNBINDABLE the moment that IP changes —
 * container restart, DHCP renewal, host reboot, or the VM migrating to another
 * node. QEMU then dies at startup with `reds_init_socket: binding socket ...
 * failed` / `failed to initialize spice server`, leaving the VM permanently
 * unstartable. Guarding here makes start() robust to all of those.
 *
 * Rules (order matters):
 *  - empty/unset            -> `fallback` (secure loopback default)
 *  - loopback or wildcard   -> unchanged (both are always bindable)
 *  - concrete IP that is a  -> unchanged (still valid on this host)
 *    current local interface
 *  - concrete IP that is NOT -> `0.0.0.0` (bind-all: always bindable AND keeps
 *    a local interface          the console reachable on whatever the current
 *                               address is; a password still gates access)
 *
 * @param configured   the persisted bind address (graphicHost), possibly stale
 * @param localAddrs   the set of IPv4/IPv6 addresses currently bound to local
 *                     interfaces (injected for testability)
 * @param fallback     address to use when nothing is configured
 */
export function resolveBindAddress (
  configured: string | null | undefined,
  localAddrs: Set<string>,
  fallback: string = DEFAULT_SPICE_ADDR
): string {
  const addr = (configured ?? '').trim()
  if (addr === '') return fallback
  const lower = addr.toLowerCase()
  if (LOOPBACK_ADDRS.has(lower) || WILDCARD_ADDRS.has(lower)) return addr
  // A concrete IP: keep it only if the host can still bind it.
  if (localAddrs.has(addr)) return addr
  return '0.0.0.0'
}

// ============================================================================
// Enums
// ============================================================================

/**
 * Error codes for display configuration validation
 */
export enum DisplayErrorCode {
  INVALID_PORT = 'INVALID_PORT',
  INVALID_PASSWORD = 'INVALID_PASSWORD',
  INVALID_ADDRESS = 'INVALID_ADDRESS',
  INVALID_DISPLAY_NUMBER = 'INVALID_DISPLAY_NUMBER',
  PASSWORD_TOO_LONG = 'PASSWORD_TOO_LONG',
  PORT_OUT_OF_RANGE = 'PORT_OUT_OF_RANGE',
  CONFLICTING_OPTIONS = 'CONFLICTING_OPTIONS',
  INVALID_COMPRESSION_MODE = 'INVALID_COMPRESSION_MODE',
  INVALID_STREAMING_MODE = 'INVALID_STREAMING_MODE',
  INVALID_GL_CONFIG = 'INVALID_GL_CONFIG',
  RENDERNODE_NOT_FOUND = 'RENDERNODE_NOT_FOUND'
}

// ============================================================================
// SPICE Optimization Types
// ============================================================================

/**
 * Image compression algorithms for SPICE
 */
export type SpiceImageCompression =
  | 'auto_glz'  // Auto GLZ (default, best for most cases)
  | 'auto_lz'   // Auto LZ
  | 'quic'      // SFALIC algorithm
  | 'glz'       // LZ with global dictionary
  | 'lz'        // Lempel-Ziv
  | 'off'       // No compression

/**
 * WAN compression modes for JPEG and zlib-glz
 */
export type SpiceWanCompression = 'auto' | 'never' | 'always'

/**
 * Video streaming detection and compression modes
 */
export type SpiceStreamingMode =
  | 'off'     // Disable video streaming detection
  | 'all'     // Treat all video as stream
  | 'filter'  // Smart detection (default)

/**
 * Playback compression toggle
 */
export type SpicePlaybackCompression = 'on' | 'off'

// ============================================================================
// Interfaces
// ============================================================================

/**
 * Configuration options for SPICE display
 */
export interface SpiceConfigOptions {
  /** SPICE listening port (5900-65535) */
  port: number
  /** Listen address (IPv4, IPv6, or hostname) */
  addr?: string
  /** Authentication password */
  password?: string
  /** Disable ticket-based authentication (mutually exclusive with password) */
  disableTicketing?: boolean
  /** Enable SPICE guest agent for copy/paste via virtio-serial (default: true) */
  enableAgent?: boolean

  // ===== Compression Options =====
  /** Image compression algorithm (default: 'auto_glz') */
  imageCompression?: SpiceImageCompression
  /** JPEG compression for WAN (default: 'auto') */
  jpegWanCompression?: SpiceWanCompression
  /** zlib-glz compression for WAN (default: 'auto') */
  zlibGlzWanCompression?: SpiceWanCompression

  // ===== Streaming Options =====
  /** Video streaming detection and compression (default: 'filter') */
  streamingVideo?: SpiceStreamingMode

  // ===== Audio Options =====
  /** Playback compression using CELT algorithm (default: 'on') */
  playbackCompression?: SpicePlaybackCompression

  // ===== GL Acceleration =====
  /** Enable OpenGL acceleration (requires recent QEMU/SPICE, local-only) */
  gl?: boolean
  /** GPU render node for GL acceleration (e.g., '/dev/dri/renderD128') */
  rendernode?: string

  // ===== Display Options =====
  /** Disable copy/paste functionality (default: false) */
  disableCopyPaste?: boolean
  /** Disable agent file transfer (default: false) */
  disableAgentFileXfer?: boolean
  /** Enable seamless migration (default: false) */
  seamlessMigration?: boolean
}

/**
 * Configuration options for VNC display
 */
export interface VncConfigOptions {
  /** Display number (0-99, actual port = 5900 + display) */
  display: number
  /** Listen address (IPv4, IPv6, or hostname) */
  addr?: string
  /** Enable password authentication */
  password?: boolean
}

/**
 * Configuration options for InfiniGPU shared GPU display
 */
export interface InfiniGpuConfigOptions {
  /** Transport/fallback SPICE port (5900-65535) */
  port: number
  /** Listen address (default: 127.0.0.1) */
  addr?: string
  /** Authentication password (optional; delivered via QMP when omitted) */
  password?: string
  /** Disable ticket-based authentication (only valid on loopback) */
  disableTicketing?: boolean
  /** Enable SPICE guest agent for copy/paste via virtio-serial (default: true) */
  enableAgent?: boolean
  /** Host DRM render node path (e.g., '/dev/dri/renderD128') */
  renderNode?: string
  /** Enable Vulkan Venus + blob resources on virtio-vga-gl (default: false) */
  enableVenus?: boolean
  /** Display backend ('egl-headless' default, or 'dbus' for out-of-process capture) */
  displayBackend?: 'egl-headless' | 'dbus'
  /** Optional D-Bus address when displayBackend is 'dbus' */
  dbusAddr?: string
}

/**
 * Structured validation error with code and message
 */
export interface ValidationError {
  /** Error code identifying the type of validation failure */
  code: DisplayErrorCode
  /** Human-readable error message */
  message: string
}

/**
 * Result of display configuration validation
 */
export interface DisplayValidationResult {
  /** Whether the configuration is valid */
  valid: boolean
  /** Array of validation error messages (for backward compatibility) */
  errors: string[]
  /** Array of structured validation errors with codes */
  validationErrors: ValidationError[]
}

/**
 * Generated QEMU command arguments for display configuration
 */
export interface DisplayCommandArgs {
  /** Array of QEMU command-line arguments */
  args: string[]
  /** VGA device type to use */
  vgaType: VgaType
}

// ============================================================================
// Error Class
// ============================================================================

/**
 * Error class for display configuration errors
 */
export class DisplayError extends Error {
  /** Error code identifying the type of error */
  public readonly code: DisplayErrorCode
  /** Additional context about the error */
  public readonly context?: Record<string, unknown>

  constructor(
    code: DisplayErrorCode,
    message: string,
    context?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'DisplayError'
    this.code = code
    this.context = context

    // Maintains proper stack trace for where error was thrown
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, DisplayError)
    }
  }
}
