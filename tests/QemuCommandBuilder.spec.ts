import { QemuCommandBuilder } from '../src/core/QemuCommandBuilder'
import { computeDefaultHeliosShmSizeMB, resolveHeliosShmSizeMB } from '../src/core/VMLifecycle'

describe('QemuCommandBuilder Helios & GPU Wiring', () => {
  const savedShmDir = process.env.HELIOS_SHM_DIR
  const savedVncBind = process.env.INFINIGPU_VNC_BIND_ADDR

  beforeEach(() => {
    delete process.env.HELIOS_SHM_DIR
    process.env.INFINIGPU_VNC_BIND_ADDR = '127.0.0.1'
  })

  afterEach(() => {
    if (savedShmDir === undefined) {
      delete process.env.HELIOS_SHM_DIR
    } else {
      process.env.HELIOS_SHM_DIR = savedShmDir
    }
    if (savedVncBind === undefined) {
      delete process.env.INFINIGPU_VNC_BIND_ADDR
    } else {
      process.env.INFINIGPU_VNC_BIND_ADDR = savedVncBind
    }
  })

  describe('addHeliosIvshmem', () => {
    it('emits memory-backend-file and ivshmem-plain device args', () => {
      const args = new QemuCommandBuilder()
        .addHeliosIvshmem('/dev/shm/helios/vm-123.shm', 256)
        .build()

      expect(args).toEqual([
        '-object',
        'memory-backend-file,id=helios-shm0,mem-path=/dev/shm/helios/vm-123.shm,size=256M,share=on',
        '-device',
        'ivshmem-plain,id=helios-ivshmem0,memdev=helios-shm0'
      ])
    })

    it('honors custom HELIOS_SHM_DIR and rejects traversal outside allowed dir', () => {
      process.env.HELIOS_SHM_DIR = '/tmp/helios-shm-test'
      const args = new QemuCommandBuilder()
        .addHeliosIvshmem('/tmp/helios-shm-test/win11.shm', 512)
        .build()

      expect(args).toContain(
        'memory-backend-file,id=helios-shm0,mem-path=/tmp/helios-shm-test/win11.shm,size=512M,share=on'
      )

      expect(() =>
        new QemuCommandBuilder().addHeliosIvshmem('/etc/passwd', 256)
      ).toThrow(/must reside under/)

      expect(() =>
        new QemuCommandBuilder().addHeliosIvshmem('/tmp/helios-shm-test/../escape.shm', 256)
      ).toThrow(/must reside under/)
    })

    it('rejects non-power-of-two or out-of-range sizes and comma injection', () => {
      expect(() =>
        new QemuCommandBuilder().addHeliosIvshmem('/dev/shm/helios/vm.shm', 300)
      ).toThrow(/power of two/)

      expect(() =>
        new QemuCommandBuilder().addHeliosIvshmem('/dev/shm/helios/vm.shm', 32)
      ).toThrow(/power of two/)

      expect(() =>
        new QemuCommandBuilder().addHeliosIvshmem('/dev/shm/helios/vm.shm,share=off', 256)
      ).toThrow()
    })
  })

  describe('addHeliosVsock', () => {
    it('emits vhost-vsock-pci when /dev/vhost-vsock is accessible', () => {
      const args = new QemuCommandBuilder()
        .addHeliosVsock(1024, { checkAccessible: () => true })
        .build()

      expect(args).toEqual([
        '-device',
        'vhost-vsock-pci,id=helios-vsock0,guest-cid=1024'
      ])
    })

    it('skips vhost-vsock-pci cleanly when /dev/vhost-vsock is unavailable or not writable', () => {
      const args = new QemuCommandBuilder()
        .addHeliosVsock(1024, { checkAccessible: () => false })
        .build()

      expect(args).toEqual([])
    })

    it('rejects reserved or out-of-range guest CIDs', () => {
      expect(() =>
        new QemuCommandBuilder().addHeliosVsock(2, { checkAccessible: () => true })
      ).toThrow(/heliosVsockCid/)

      expect(() =>
        new QemuCommandBuilder().addHeliosVsock(70000, { checkAccessible: () => true })
      ).toThrow(/heliosVsockCid/)
    })
  })

  describe('addHeliosDisplay', () => {
    it('emits virtio-vga with dbus gl=off and no virtio-vga-gl or venus', () => {
      const args = new QemuCommandBuilder()
        .addHeliosDisplay({
          displayBackend: 'dbus',
          dbusAddr: '/run/infinigpu-dbus/vm-1.sock',
          audioDev: 'audio0'
        })
        .build()

      expect(args).toEqual([
        '-vga', 'none',
        '-device', 'virtio-vga',
        '-display', 'dbus,gl=off,addr=unix:path=/run/infinigpu-dbus/vm-1.sock,audiodev=audio0'
      ])
      expect(args.join(' ')).not.toContain('virtio-vga-gl')
      expect(args.join(' ')).not.toContain('venus=on')
    })

    it('emits virtio-vga with VNC fallback when dbus is disabled', () => {
      const args = new QemuCommandBuilder()
        .addHeliosDisplay({
          displayBackend: 'vnc',
          vncDisplay: 105
        })
        .build()

      expect(args).toEqual([
        '-vga', 'none',
        '-device', 'virtio-vga',
        '-display', 'none',
        '-vnc', '127.0.0.1:105'
      ])
    })
  })

  describe('Helios SHM size RAM scaling & overrides', () => {
    it('scales default SHM size cleanly by VM RAM', () => {
      expect(computeDefaultHeliosShmSizeMB(32)).toBe(2048)
      expect(computeDefaultHeliosShmSizeMB(16)).toBe(2048)
      expect(computeDefaultHeliosShmSizeMB(12)).toBe(1024)
      expect(computeDefaultHeliosShmSizeMB(8)).toBe(1024)
      expect(computeDefaultHeliosShmSizeMB(6)).toBe(512)
      expect(computeDefaultHeliosShmSizeMB(4)).toBe(512)
      expect(computeDefaultHeliosShmSizeMB(2)).toBe(256)
      expect(computeDefaultHeliosShmSizeMB(undefined)).toBe(256)
    })

    it('honors per-VM override > explicit env > auto/empty env RAM scaling', () => {
      // Unset or "auto" env uses RAM scaling
      expect(resolveHeliosShmSizeMB(16, undefined, undefined)).toBe(2048)
      expect(resolveHeliosShmSizeMB(16, undefined, '')).toBe(2048)
      expect(resolveHeliosShmSizeMB(16, undefined, 'auto')).toBe(2048)
      expect(resolveHeliosShmSizeMB(8, undefined, 'auto')).toBe(1024)
      expect(resolveHeliosShmSizeMB(4, undefined, 'AUTO')).toBe(512)

      // Explicit valid env overrides RAM scaling
      expect(resolveHeliosShmSizeMB(16, undefined, '1024')).toBe(1024)
      expect(resolveHeliosShmSizeMB(2, undefined, '512')).toBe(512)

      // Invalid env falls back cleanly to RAM scaling
      expect(resolveHeliosShmSizeMB(16, undefined, '300')).toBe(2048)
      expect(resolveHeliosShmSizeMB(8, undefined, '300')).toBe(1024)

      // Per-VM override takes precedence over env
      expect(resolveHeliosShmSizeMB(16, 1024, '256')).toBe(1024)
      expect(resolveHeliosShmSizeMB(16, 512, 'auto')).toBe(512)
    })
  })
})
