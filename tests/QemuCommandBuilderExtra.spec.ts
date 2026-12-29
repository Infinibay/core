import { QemuCommandBuilder } from '../src/core/QemuCommandBuilder'
import { SpiceConfig } from '../src/display/SpiceConfig'
import { VncConfig } from '../src/display/VncConfig'
import { CpuPinningAdapter } from '../src/cpu/CpuPinningAdapter'
import { QemuArgValidationError } from '../src/utils/qemuArgSafety'

describe('QemuCommandBuilder — comprehensive builder surface', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('configures binary, KVM, machine options, memfd backend, RTC, CPU with features, memory, seccomp, runas', () => {
    const b = new QemuCommandBuilder()
    expect(b.getBinary()).toBe('qemu-system-x86_64')
    b.setBinary('/usr/bin/qemu-custom')
    expect(b.getBinary()).toBe('/usr/bin/qemu-custom')

    b.enableKvm()
      .setMachine('q35', { accel: 'kvm', kernelIrqchip: 'on', memoryBackend: 'mem0' })
      .addSharedMemfdBackend('mem0', 8)
      .setRtc('utc', { clock: 'host', driftfix: 'slew' })
      .setCpu('host', 4, 2, 1, ['hv_time', 'hv_spinlocks=0x1fff'])
      .setMemory(8)
      .enableSeccompSandbox()
      .setRunAs('qemu')
      .enableHugepages()
      .setFirmware('/usr/share/OVMF/OVMF_CODE.fd')
      .setUefiVars('/var/lib/infinization/disks/uefi-vars-vm1.fd')
      .setBootOrder(['c'], { once: 'd' })
      .addTPM('/run/swtpm/vm1.sock')
      .addGuestAgentChannel('/run/qga/vm1.sock')
      .addInfiniServiceChannel('/run/infini/vm1.sock')
      .addSharedFolder('/srv/shared', 'dept_share')
      .addSecondCdrom('/iso/virtio-win.iso')
      .addAudioDevice('dbus')
      .addUsbTablet()
      .addVirtioTablet()
      .addUsbKeyboard()
      .addUsbRedirChannel('/run/usb/vm1-0.sock', 0)
      .setProcessOptions({
        vmId: 'vm-1',
        name: 'vm-1',
        uuid: '12345678-1234-1234-1234-1234567890ab',
        daemonize: true,
        pidfile: '/run/qemu/vm-1.pid'
      })
      .addRawArg('-no-user-config')

    expect(b.isDaemonizeEnabled()).toBe(true)
    expect(b.getPidfilePath()).toBe('/run/qemu/vm-1.pid')

    const { command, args } = b.buildCommand()
    expect(command).toBe('/usr/bin/qemu-custom')
    expect(args).toContain('-enable-kvm')
    expect(args).toContain('q35,accel=kvm,kernel-irqchip=on,memory-backend=mem0')
    expect(args).toContain('memory-backend-memfd,id=mem0,size=8G,share=on')
    expect(args).toContain('base=utc,clock=host,driftfix=slew')
    expect(args).toContain('host,hv_time,hv_spinlocks=0x1fff')
    expect(args).toContain('cores=4,threads=2,sockets=1')
    expect(args).toContain('-sandbox')
    expect(args).toContain('-runas')
    expect(args).toContain('-mem-prealloc')
    expect(args).toContain('order=c,once=d')
    expect(args).toContain('tpm-tis,tpmdev=tpm0')
    expect(args).toContain('virtserialport,chardev=chagent0,name=org.qemu.guest_agent.0')
    expect(args).toContain('virtserialport,chardev=chinfini0,name=org.infinibay.agent')
    expect(args).toContain('virtio-9p-pci,id=fs_dept0,fsdev=fsdev_dept0,mount_tag=dept_share')
    expect(args).toContain('ide-cd,drive=cdrom1')
    expect(args).toContain('dbus,id=audio0')
    expect(args).toContain('usb-tablet')
    expect(args).toContain('virtio-tablet-pci')
    expect(args).toContain('usb-kbd')
    expect(args).toContain('usb-redir,chardev=usbredir0,id=usbredirdev0')
    expect(args).toContain('-no-user-config')
    // Only one virtio-serial-pci and one qemu-xhci controller added
    expect(args.filter(a => a === 'virtio-serial-pci,id=virtio-serial0')).toHaveLength(1)
    expect(args.filter(a => a === 'qemu-xhci,id=usb')).toHaveLength(1)
  })

  it('rejects invalid memfd size, invalid CPU feature flags, and invalid USB redir slot', () => {
    const b = new QemuCommandBuilder()
    expect(() => b.addSharedMemfdBackend('m', 0)).toThrow(/Invalid RAM size/)
    expect(() => b.setCpu('host', 2, undefined, undefined, ['bad,flag'])).toThrow(QemuArgValidationError)
    expect(() => b.addUsbRedirChannel('/run/u.sock', -1)).toThrow(/Invalid USB redirection slot/)
  })

  it('configures disks (iothread + discard + standard) and network (single vhost + multi-queue)', () => {
    const b = new QemuCommandBuilder()
      .addDisks([
        { path: '/disks/os.qcow2', format: 'qcow2', bus: 'virtio', cache: 'writeback', discard: true, iothread: true },
        { path: '/disks/data.raw', format: 'raw', bus: 'sata', cache: 'none', discard: true }
      ])
      .addNetwork({ tapName: 'vnet-1', mac: '52:54:00:00:00:01', model: 'virtio-net-pci', vhost: true })
      .addNetwork({ tapName: 'vnet-2', mac: '52:54:00:00:00:02', model: 'virtio-net-pci', queues: 4 })

    const args = b.build()
    expect(args).toContain('iothread,id=iothread0')
    expect(args).toContain('virtio-blk-pci,drive=drive0,iothread=iothread0')
    expect(args.some(a => a.includes('file=/disks/data.raw,format=raw,if=sata,cache=none,file.locking=on,index=1,discard=unmap'))).toBe(true)
    expect(args).toContain('tap,id=net0,ifname=vnet-1,script=no,downscript=no,vhost=on')
    expect(args).toContain('tap,id=net0,ifname=vnet-2,script=no,downscript=no,queues=4,vhost=on')
    expect(args).toContain('virtio-net-pci,netdev=net0,mac=52:54:00:00:00:02,mq=on,vectors=10')
  })

  it('configures SPICE (SpiceConfig + custom QXL mem + legacy), VNC (VncConfig + legacy), VirtioGpuGl, and DisplayProviderResult', () => {
    const b1 = new QemuCommandBuilder()
    const spiceCfg = new SpiceConfig({ port: 5901, addr: '127.0.0.1', password: 'secret', enableAgent: true })
    b1.addSpice(spiceCfg, 64)
    expect(b1.build()).toContain('qxl-vga,vgamem_mb=64')
    expect(b1.build()).toContain('spicevmc,id=spicechannel0,name=vdagent')

    const b2 = new QemuCommandBuilder()
    b2.addSpice({ port: 5902, addr: '127.0.0.1', disableTicketing: true, enableAgent: false }, 32)
    expect(b2.build()).toContain('port=5902,addr=127.0.0.1,disable-ticketing=on')
    expect(b2.build()).toContain('qxl-vga,vgamem_mb=32')

    const b3 = new QemuCommandBuilder()
    b3.addVnc(new VncConfig({ display: 2, addr: '127.0.0.1', password: true }))
    expect(b3.build()).toEqual(['-vnc', '127.0.0.1:2,password=on', '-vga', 'std'])

    const b4 = new QemuCommandBuilder()
    b4.addVnc({ display: 3, addr: '127.0.0.1', password: true })
    expect(b4.build()).toEqual(['-vnc', '127.0.0.1:3,password=on', '-vga', 'std'])

    const b5 = new QemuCommandBuilder()
    b5.addVirtioGpuGl({ renderNode: '/dev/dri/renderD128', enableVenus: true, hostmemMB: 512, displayBackend: 'dbus', dbusAddr: '/run/dbus.sock' })
    expect(b5.build()).toContain('virtio-vga-gl,venus=on,blob=on,hostmem=512M')
    expect(b5.build()).toContain('dbus,gl=on,rendernode=/dev/dri/renderD128,addr=/run/dbus.sock')

    const b6 = new QemuCommandBuilder()
    b6.applyDisplayProviderResult({ args: ['-display', 'none'], attachSpiceAgent: true } as any)
    expect(b6.build()).toContain('spicevmc,id=spicechannel0,name=vdagent')
  })

  it('configures Helios ivshmem, vsock, display (dbus + vnc), and VFIO GPU/PCI passthrough', () => {
    const b = new QemuCommandBuilder()
      .addHeliosIvshmem('/dev/shm/helios/vm1.shm', 256)
      .addHeliosVsock(100, { checkAccessible: () => true })
      .addHeliosVsock(101, { checkAccessible: () => false })
      .addHeliosDisplay({ displayBackend: 'dbus', dbusAddr: '/run/dbus/vm1.sock', audioDev: 'audio0' })
      .addHeliosDisplay({ displayBackend: 'vnc', vncBindAddr: '127.0.0.1', vncDisplay: 105 })
      .addGpuWithAudio('01:00.0', '01:00.1', '/var/lib/infinibay/roms/gpu.rom')
      .addPciPassthrough('04:00.0', '/var/lib/infinibay/roms/usb.rom')
      .addMemoryBalloon({ deflateOnOom: true, freePageReporting: false })

    const args = b.build()
    expect(args).toContain('memory-backend-file,id=helios-shm0,mem-path=/dev/shm/helios/vm1.shm,size=256M,share=on')
    expect(args).toContain('vhost-vsock-pci,id=helios-vsock0,guest-cid=100')
    expect(args.some(a => a.includes('guest-cid=101'))).toBe(false)
    expect(args).toContain('dbus,gl=off,addr=unix:path=/run/dbus/vm1.sock,audiodev=audio0')
    expect(args).toContain('127.0.0.1:105')
    expect(args).toContain('vfio-pci,host=01:00.0,multifunction=on,romfile=/var/lib/infinibay/roms/gpu.rom')
    expect(args).toContain('vfio-pci,host=01:00.1')
    expect(args).toContain('vfio-pci,host=04:00.0,romfile=/var/lib/infinibay/roms/usb.rom')
    expect(args).toContain('virtio-balloon-pci,deflate-on-oom=on')

    // Validation errors
    expect(() => b.addHeliosIvshmem('/tmp/outside.shm', 256)).toThrow(QemuArgValidationError)
    expect(() => b.addHeliosIvshmem('/dev/shm/helios/vm1.shm', 100)).toThrow(QemuArgValidationError)
    expect(() => b.addHeliosVsock(2)).toThrow(QemuArgValidationError)
    expect(() => b.addHeliosDisplay({ displayBackend: 'vnc', vncDisplay: 70000 })).toThrow(QemuArgValidationError)
    expect(() => b.addGpuPassthrough('bad')).toThrow(/Invalid PCI address/)
    expect(() => b.addGpuWithAudio('bad', '01:00.1')).toThrow(/Invalid GPU PCI/)
    expect(() => b.addGpuWithAudio('01:00.0', 'bad')).toThrow(/Invalid audio PCI/)
    expect(() => b.addGpuWithAudio('01:00.0', '01:00.0')).toThrow(/must differ/)
    expect(() => b.addPciPassthrough('bad')).toThrow(/Invalid PCI address/)
    expect(() => b.addGpuPassthrough('01:00.0', '/etc/passwd')).toThrow(/ROM file must be in/)
  })

  it('supports CPU pinning wrapper via buildCommandWithPinning (disabled and enabled)', async () => {
    const b1 = new QemuCommandBuilder().enableKvm()
    expect(b1.isCpuPinningEnabled()).toBe(false)
    expect(b1.getCpuPinningStrategy()).toBe('none')
    const unpinned = await b1.buildCommandWithPinning()
    expect(unpinned.pinningApplied).toBe(false)
    expect(unpinned.wrapperCommand).toBeNull()

    jest.spyOn(CpuPinningAdapter.prototype, 'generatePinningCommand').mockResolvedValue({
      wrapperCommand: 'numactl',
      wrapperArgs: ['--physcpubind=0,1', '--membind=0'],
      originalCommand: 'qemu-system-x86_64',
      originalArgs: ['-enable-kvm'],
      pinningApplied: true,
      pinnedCores: [0, 1],
      numaNodes: [0]
    })

    const b2 = new QemuCommandBuilder().enableKvm().enableCpuPinning('basic', 2)
    expect(b2.isCpuPinningEnabled()).toBe(true)
    expect(b2.getCpuPinningStrategy()).toBe('basic')
    const pinned = await b2.buildCommandWithPinning()
    expect(pinned.pinningApplied).toBe(true)
    expect(pinned.wrapperCommand).toBe('numactl')
    expect(pinned.pinnedCores).toEqual([0, 1])
  })
})
