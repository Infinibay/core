import {
  SpiceDisplayProvider,
  InfiniGpuDisplayProvider
} from '../src/display/DisplayProvider'
import { QemuCommandBuilder } from '../src/core/QemuCommandBuilder'

describe('InfiniGPU DisplayProvider & QemuCommandBuilder.addVirtioGpuGl', () => {
  const ENV_KEYS = [
    'INFINIGPU_VNC_BIND_ADDR',
    'INFINIGPU_SPICE_BIND_ADDR',
    'INFINIGPU_VENUS_ENABLED',
    'INFINIGPU_VENUS_HOSTMEM_MB'
  ] as const
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
  })

  describe('SpiceDisplayProvider', () => {
    it('emits standard SPICE args with QXL VGA', () => {
      const provider = new SpiceDisplayProvider()
      const res = provider.buildDisplayArgs({
        port: 5901,
        addr: '127.0.0.1',
        hasPassword: false,
        enableAgent: true
      })

      expect(res.effectiveProtocol).toBe('spice')
      expect(res.fellBackToSpice).toBe(false)
      expect(res.fallbackReason).toBeUndefined()
      expect(res.attachSpiceAgent).toBe(true)
      expect(res.args).toContain('-spice')
      expect(res.args).toContain('-vga')
      expect(res.args).toContain('qxl')
    })
  })

  describe('InfiniGpuDisplayProvider', () => {
    it('emits virtio-vga-gl and egl-headless when renderNode exists', () => {
      const provider = new InfiniGpuDisplayProvider()
      const res = provider.buildDisplayArgs({
        port: 5902,
        addr: '127.0.0.1',
        hasPassword: true,
        enableAgent: true,
        renderNode: '/dev/dri/renderD128',
        existsSync: (p) => p === '/dev/dri/renderD128'
      })

      expect(res.effectiveProtocol).toBe('infinigpu')
      expect(res.fellBackToSpice).toBe(false)
      expect(res.fallbackReason).toBeUndefined()
      expect(res.renderNode).toBe('/dev/dri/renderD128')
      expect(res.args).toContain('-spice')
      expect(res.args).not.toContain('qxl')

      const vgaIdx = res.args.indexOf('-vga')
      expect(vgaIdx).toBeGreaterThan(-1)
      expect(res.args[vgaIdx + 1]).toBe('none')

      const deviceIdx = res.args.indexOf('-device')
      expect(deviceIdx).toBeGreaterThan(-1)
      expect(res.args[deviceIdx + 1]).toBe('virtio-vga-gl')

      const displayIdx = res.args.indexOf('-display')
      expect(displayIdx).toBeGreaterThan(-1)
      expect(res.args[displayIdx + 1]).toBe('egl-headless,rendernode=/dev/dri/renderD128')

      const vncIdx = res.args.indexOf('-vnc')
      expect(vncIdx).toBeGreaterThan(-1)
      expect(res.args[vncIdx + 1]).toBe('127.0.0.1:102')
    })

    it('emits venus=on,blob=on when enableVenus is true', () => {
      const provider = new InfiniGpuDisplayProvider()
      const res = provider.buildDisplayArgs({
        port: 5903,
        addr: '127.0.0.1',
        hasPassword: false,
        renderNode: '/dev/dri/renderD128',
        enableVenus: true,
        existsSync: () => true
      })

      expect(res.effectiveProtocol).toBe('infinigpu')
      const deviceIdx = res.args.indexOf('-device')
      expect(res.args[deviceIdx + 1]).toBe('virtio-vga-gl,venus=on,blob=on,hostmem=2048M')
    })

    it('supports dbus display backend when requested', () => {
      const provider = new InfiniGpuDisplayProvider()
      const res = provider.buildDisplayArgs({
        port: 5904,
        addr: '127.0.0.1',
        hasPassword: false,
        renderNode: '/dev/dri/renderD129',
        displayBackend: 'dbus',
        dbusAddr: 'unix:path=/run/infinigpu/vm1.dbus',
        existsSync: () => true
      })

      expect(res.effectiveProtocol).toBe('infinigpu')
      const displayIdx = res.args.indexOf('-display')
      expect(res.args[displayIdx + 1]).toBe('dbus,gl=on,rendernode=/dev/dri/renderD129,addr=unix:path=/run/infinigpu/vm1.dbus')
    })

    it('emits audiodev=audio0 on dbus display when audioDev is passed', () => {
      const provider = new InfiniGpuDisplayProvider()
      const res = provider.buildDisplayArgs({
        port: 5904,
        addr: '127.0.0.1',
        hasPassword: false,
        renderNode: '/dev/dri/renderD128',
        displayBackend: 'dbus',
        dbusAddr: '/run/infinigpu/vm1.sock',
        audioDev: 'audio0',
        existsSync: () => true
      })

      expect(res.effectiveProtocol).toBe('infinigpu')
      const displayIdx = res.args.indexOf('-display')
      expect(res.args[displayIdx + 1]).toBe('dbus,gl=on,rendernode=/dev/dri/renderD128,addr=unix:path=/run/infinigpu/vm1.sock,audiodev=audio0')
    })

    it('honors INFINIGPU_VENUS_HOSTMEM_MB when enableVenus is true', () => {
      process.env.INFINIGPU_VENUS_HOSTMEM_MB = '4096'
      const provider = new InfiniGpuDisplayProvider()
      const res = provider.buildDisplayArgs({
        port: 5903,
        addr: '127.0.0.1',
        hasPassword: false,
        renderNode: '/dev/dri/renderD128',
        enableVenus: true,
        existsSync: () => true
      })

      const deviceIdx = res.args.indexOf('-device')
      expect(res.args[deviceIdx + 1]).toBe('virtio-vga-gl,venus=on,blob=on,hostmem=4096M')
    })

    it('automatically falls back to SPICE when renderNode does not exist', () => {
      const provider = new InfiniGpuDisplayProvider()
      const res = provider.buildDisplayArgs({
        port: 5905,
        addr: '127.0.0.1',
        hasPassword: false,
        renderNode: '/dev/dri/renderD999',
        existsSync: () => false
      })

      expect(res.effectiveProtocol).toBe('spice')
      expect(res.fellBackToSpice).toBe(true)
      expect(res.fallbackReason).toContain('/dev/dri/renderD999')
      expect(res.args).toContain('-spice')
      expect(res.args).toContain('qxl')
      expect(res.args).not.toContain('virtio-vga-gl')
      expect(res.args).not.toContain('-vnc')
    })

    it('automatically falls back to SPICE when renderNode is omitted', () => {
      const provider = new InfiniGpuDisplayProvider()
      const res = provider.buildDisplayArgs({
        port: 5906,
        addr: '127.0.0.1',
        hasPassword: false
      })

      expect(res.effectiveProtocol).toBe('spice')
      expect(res.fellBackToSpice).toBe(true)
      expect(res.fallbackReason).toMatch(/No GPU render node configured/i)
      expect(res.args).toContain('qxl')
    })
  })

  describe('QemuCommandBuilder.addVirtioGpuGl', () => {
    it('appends virtio-vga-gl and egl-headless args', () => {
      const args = new QemuCommandBuilder()
        .addVirtioGpuGl({
          renderNode: '/dev/dri/renderD128',
          enableVenus: true,
          hostmemMB: 256
        })
        .build()

      expect(args).toEqual([
        '-vga', 'none',
        '-device', 'virtio-vga-gl,venus=on,blob=on,hostmem=256M',
        '-display', 'egl-headless,rendernode=/dev/dri/renderD128'
      ])
    })

    it('rejects renderNode paths containing commas to prevent QEMU option splicing', () => {
      const builder = new QemuCommandBuilder()
      expect(() =>
        builder.addVirtioGpuGl({ renderNode: '/dev/dri/renderD128,gl=off' })
      ).toThrow()
    })

    it('applies DisplayProviderResult and attaches SPICE agent channel when requested', () => {
      const provider = new InfiniGpuDisplayProvider()
      const result = provider.buildDisplayArgs({
        port: 5910,
        addr: '127.0.0.1',
        hasPassword: false,
        enableAgent: true,
        renderNode: '/dev/dri/renderD128',
        existsSync: () => true
      })

      const args = new QemuCommandBuilder()
        .applyDisplayProviderResult(result)
        .build()

      expect(args).toContain('virtio-vga-gl')
      expect(args).toContain('virtio-serial-pci,id=virtio-serial0')
      expect(args).toContain('virtserialport,chardev=spicechannel0,name=com.redhat.spice.0')
    })

    it('emits dedicated iothread, vhost-net, rtc clock/driftfix, and validated CPU features', () => {
      const args = new QemuCommandBuilder()
        .setRtc('utc', { clock: 'host', driftfix: 'slew' })
        .setCpu('host', 6, undefined, undefined, ['host-cache-info=on', 'hv_time', 'hv_spinlocks=0x1fff'])
        .addDisks([{ path: '/disk.qcow2', format: 'qcow2', bus: 'virtio', cache: 'writeback', discard: true, iothread: true }])
        .addNetwork({ tapName: 'tap0', mac: '52:54:00:00:00:01', model: 'virtio-net-pci', vhost: true })
        .build()

      expect(args).toContain('base=utc,clock=host,driftfix=slew')
      expect(args).toContain('host,host-cache-info=on,hv_time,hv_spinlocks=0x1fff')
      expect(args).toContain('iothread,id=iothread0')
      expect(args).toContain('file=/disk.qcow2,format=qcow2,if=none,id=drive0,cache=writeback,file.locking=on,discard=unmap')
      expect(args).toContain('virtio-blk-pci,drive=drive0,iothread=iothread0')
      expect(args).toContain('tap,id=net0,ifname=tap0,script=no,downscript=no,vhost=on')
    })

    it('rejects unsafe CPU feature flags containing commas or spaces', () => {
      const builder = new QemuCommandBuilder()
      expect(() => builder.setCpu('host', 4, undefined, undefined, ['hv_time,enforce=off'])).toThrow()
      expect(() => builder.setCpu('host', 4, undefined, undefined, ['hv_time -S'])).toThrow()
    })
  })
})
