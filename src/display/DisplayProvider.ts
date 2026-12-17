/**
 * DisplayProvider abstraction for decoupling QEMU display backends
 * (SPICE today, InfiniGPU shared-GPU acceleration with automatic SPICE fallback).
 *
 * @module display/DisplayProvider
 */

import * as fs from 'fs'
import { DisplayProtocol } from '../types/lifecycle.types'
import { DEFAULT_SPICE_ADDR } from '../types/display.types'
import { SpiceConfig } from './SpiceConfig'
import { assertSafeOptionValue, assertSafePath } from '../utils/qemuArgSafety'

export interface DisplayProviderContext {
  /** Listening TCP port for display transport (5900-65535) */
  port: number
  /** Listen address (defaults to 127.0.0.1) */
  addr?: string
  /**
   * Whether a display password will be set (typically over QMP set_password).
   * When false and no inline password is supplied, disable-ticketing=on is emitted.
   */
  hasPassword: boolean
  /** Optional inline password (prefer QMP set_password in production) */
  password?: string
  /** Whether to attach the SPICE vdagent virtio-serial channel */
  enableAgent?: boolean
  /** QXL VRAM in MB when using SPICE (default: 16) */
  qxlMemoryMB?: number
  /** Host DRM render node path for InfiniGPU shared GPU (e.g. '/dev/dri/renderD128') */
  renderNode?: string
  /** Enable VirGL Vulkan Venus + blob resources on virtio-vga-gl */
  enableVenus?: boolean
  /** Host GL display backend for InfiniGPU ('egl-headless' default, or 'dbus') */
  displayBackend?: 'egl-headless' | 'dbus'
  /** Optional D-Bus address when displayBackend === 'dbus' */
  dbusAddr?: string
  /** Optional QEMU audiodev ID to attach to -display dbus (e.g. 'audio0') */
  audioDev?: string
  /** Optional injectable fs.existsSync predicate for deterministic unit testing */
  existsSync?: (filePath: string) => boolean
}

export interface DisplayProviderResult {
  /** Effective display protocol actually configured (may be 'spice' on fallback) */
  effectiveProtocol: DisplayProtocol
  /** QEMU command-line arguments generated for the display */
  args: string[]
  /** True if the provider fell back to SPICE due to unavailable GPU/render node */
  fellBackToSpice: boolean
  /** Human-readable reason when fellBackToSpice is true */
  fallbackReason?: string
  /** Whether QemuCommandBuilder should attach the SPICE vdagent virtio-serial channel */
  attachSpiceAgent: boolean
  /** Active DRM render node when InfiniGPU shared GPU is enabled */
  renderNode?: string
}

export interface DisplayProvider {
  readonly protocol: DisplayProtocol
  buildDisplayArgs (ctx: DisplayProviderContext): DisplayProviderResult
}

/**
 * Standard SPICE display provider using QXL VGA and optimized compression/streaming.
 */
export class SpiceDisplayProvider implements DisplayProvider {
  public readonly protocol: DisplayProtocol = 'spice'

  buildDisplayArgs (ctx: DisplayProviderContext): DisplayProviderResult {
    const addr = ctx.addr ?? DEFAULT_SPICE_ADDR
    const enableAgent = ctx.enableAgent ?? true
    const qxlMemoryMB = ctx.qxlMemoryMB ?? 16

    const spiceConfig = new SpiceConfig({
      port: ctx.port,
      addr,
      password: ctx.password,
      disableTicketing: !ctx.hasPassword && !ctx.password,
      enableAgent,
      imageCompression: 'auto_glz',
      jpegWanCompression: 'auto',
      zlibGlzWanCompression: 'auto',
      streamingVideo: 'filter',
      playbackCompression: 'on',
      gl: false,
      disableCopyPaste: false,
      disableAgentFileXfer: false,
      seamlessMigration: false
    })

    const { args } = spiceConfig.generateArgs()
    const finalArgs = [...args]

    if (qxlMemoryMB !== 16) {
      const vgaIndex = finalArgs.lastIndexOf('-vga')
      if (vgaIndex !== -1) {
        finalArgs.splice(vgaIndex, 2)
      }
      finalArgs.push('-vga', 'none', '-device', `qxl-vga,vgamem_mb=${qxlMemoryMB}`)
    }

    return {
      effectiveProtocol: 'spice',
      args: finalArgs,
      fellBackToSpice: false,
      attachSpiceAgent: enableAgent
    }
  }
}

/**
 * InfiniGPU shared-GPU display provider.
 *
 * Uses VirtIO-GPU GL (`virtio-vga-gl`, optionally with Vulkan Venus + blob resources)
 * backed by a host DRM render node (`/dev/dri/renderD*`) via `-display egl-headless`
 * (or `-display dbus` when requested), paired with SPICE transport args for remote
 * session delivery and clipboard/audio/input channels.
 *
 * Fail-safe: if `renderNode` is omitted or does not exist on the host filesystem,
 * automatically falls back to `SpiceDisplayProvider` with `fallbackReason` populated
 * so no VM is ever left inaccessible.
 */
export class InfiniGpuDisplayProvider implements DisplayProvider {
  public readonly protocol: DisplayProtocol = 'infinigpu'
  private readonly spiceFallback: SpiceDisplayProvider

  constructor (spiceFallback?: SpiceDisplayProvider) {
    this.spiceFallback = spiceFallback ?? new SpiceDisplayProvider()
  }

  buildDisplayArgs (ctx: DisplayProviderContext): DisplayProviderResult {
    const exists = ctx.existsSync ?? fs.existsSync
    const renderNode = ctx.renderNode?.trim()

    if (!renderNode) {
      const fallback = this.spiceFallback.buildDisplayArgs(ctx)
      return {
        ...fallback,
        fellBackToSpice: true,
        fallbackReason: 'No GPU render node configured for InfiniGPU; fell back to SPICE'
      }
    }

    if (!exists(renderNode)) {
      const fallback = this.spiceFallback.buildDisplayArgs(ctx)
      return {
        ...fallback,
        fellBackToSpice: true,
        fallbackReason: `GPU render node '${renderNode}' not found on host; fell back to SPICE`
      }
    }

    const safeRenderNode = assertSafePath(renderNode, 'gpuRenderNode')
    const addr = assertSafeOptionValue(
      process.env.INFINIGPU_SPICE_BIND_ADDR ?? ctx.addr ?? DEFAULT_SPICE_ADDR,
      'spiceBindAddr'
    )
    const enableAgent = ctx.enableAgent ?? true

    // Build transport args via SpiceConfig (for internal loopback audio/clipboard/fallback).
    // In InfiniGPU mode SPICE is published strictly on host loopback behind infinigpu-host's
    // HMAC-authenticated :9443 server, so disable-ticketing=on and raw PCM (playback-compression=off)
    // let infinigpu-host capture guest audio with minimal latency.
    const transportConfig = new SpiceConfig({
      port: ctx.port,
      addr,
      password: ctx.password,
      disableTicketing: !ctx.password,
      enableAgent,
      imageCompression: 'auto_glz',
      jpegWanCompression: 'auto',
      zlibGlzWanCompression: 'auto',
      streamingVideo: 'filter',
      playbackCompression: 'off',
      gl: false,
      disableCopyPaste: false,
      disableAgentFileXfer: false,
      seamlessMigration: false
    })

    const transportArgs = [...transportConfig.generateArgs().args]
    const vgaIndex = transportArgs.lastIndexOf('-vga')
    if (vgaIndex !== -1) {
      transportArgs.splice(vgaIndex, 2)
    }

    // Build virtio-vga-gl device argument
    const gpuDeviceParts = ['virtio-vga-gl']
    const venusEnabled = ctx.enableVenus === true || process.env.INFINIGPU_VENUS_ENABLED === 'true'
    if (venusEnabled) {
      const hostmemMB = Number.parseInt(process.env.INFINIGPU_VENUS_HOSTMEM_MB ?? '2048', 10)
      gpuDeviceParts.push('venus=on', 'blob=on')
      if (Number.isFinite(hostmemMB) && hostmemMB >= 256) {
        gpuDeviceParts.push(`hostmem=${hostmemMB}M`)
      }
    }

    // Build host GL display backend argument
    const backend = ctx.displayBackend ?? 'egl-headless'
    if (backend === 'dbus') {
      const dbusParts = ['dbus', 'gl=on', `rendernode=${safeRenderNode}`]
      if (ctx.dbusAddr) {
        const safeSock = assertSafePath(ctx.dbusAddr, 'dbusAddr')
        const addrVal = safeSock.startsWith('unix:') ? safeSock : `unix:path=${safeSock}`
        dbusParts.push(`addr=${addrVal}`)
      }
      if (ctx.audioDev) {
        dbusParts.push(`audiodev=${assertSafeOptionValue(ctx.audioDev, 'audioDev')}`)
      }
      // QEMU forbids -vnc and -spice alongside -display dbus,gl=on because D-Bus
      // owns the GL context and provides video (DMA-BUF), input, cursor, and audio.
      const args: string[] = [
        '-vga', 'none',
        '-device', gpuDeviceParts.join(','),
        '-display', dbusParts.join(',')
      ]
      return {
        effectiveProtocol: 'infinigpu',
        args,
        fellBackToSpice: false,
        attachSpiceAgent: false,
        renderNode: safeRenderNode
      }
    }

    const displayArg = `egl-headless,rendernode=${safeRenderNode}`
    const vncDisplay = Math.max(100, (ctx.port - 5900) + 100)
    const vncBindAddr = assertSafeOptionValue(process.env.INFINIGPU_VNC_BIND_ADDR ?? '127.0.0.1', 'vncBindAddr')

    const args: string[] = [
      ...transportArgs,
      '-vga', 'none',
      '-device', gpuDeviceParts.join(','),
      '-display', displayArg,
      '-vnc', `${vncBindAddr}:${vncDisplay}`
    ]

    return {
      effectiveProtocol: 'infinigpu',
      args,
      fellBackToSpice: false,
      attachSpiceAgent: enableAgent,
      renderNode: safeRenderNode
    }
  }
}
