import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  HyperionSpecBuilder,
  detectHyperionDiskFormat,
  QCOW2_MAGIC
} from '../src/core/HyperionSpecBuilder'

describe('HyperionSpecBuilder', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyperion-spec-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('builds a valid schemaVersion=1 spec with UEFI, TPM, generic shmDevices/vsock, serial channels, and one-shot CD boot', () => {
    const rawDisk = path.join(tmpDir, 'vm-win11.raw')
    fs.writeFileSync(rawDisk, Buffer.alloc(512, 0))

    const builder = new HyperionSpecBuilder({
      vmId: 'vm-uuid-11',
      name: 'Win11 Workstation',
      internalName: 'vm-win11',
      uuid: '48595052-1100-4000-8000-000000000001',
      os: 'windows11',
      cpuCores: 6,
      ramGB: 8
    })

    const ctlSock = path.join(tmpDir, 'vm-win11.sock')
    const pidFile = path.join(tmpDir, 'vm-win11.pid')
    const specFile = path.join(tmpDir, 'vm-win11.spec.json')

    builder
      .setBinary('/opt/hyperion/bin/hyperion')
      .setControlPaths(ctlSock, pidFile, specFile)
      .addDisks([{ path: rawDisk, format: 'raw', cache: 'none', discard: true }])
      .addCdrom('/var/lib/infinibay/isos/win11.iso')
      .addSecondCdrom('/var/lib/infinibay/isos/virtio-win.iso')
      .setBootOrder(['c'], { once: 'd' })
      .setNetwork({ tapDevice: 'tap-w11', macAddress: '52:54:00:12:34:56', queues: 2, vhost: true })
      .setFirmware('/usr/share/edk2/x64/OVMF_CODE.secboot.4m.fd', path.join(tmpDir, 'uefi-vars-vm-uuid-11.fd'))
      .setTpm(path.join(tmpDir, 'vm-win11-tpm.sock'))
      .addGuestAgentChannel(path.join(tmpDir, 'vm-win11-ga.sock'))
      .addInfiniServiceChannel(path.join(tmpDir, 'vm-uuid-11.socket'))
      .setCpuPinningList([0, 1, 2, 3, 2])
      .setDisplay({ width: 1920, height: 1080, fbShmPath: '/dev/shm/hyperion/vm-uuid-11.fb' })
      .addShmDevice({ id: 'shm0', path: '/dev/shm/helios/vm-uuid-11.shm', sizeMB: 1024 })
      .setVsock(420)
      .setAudio(true)
      .setTablet(true)

    const spec = builder.buildSpec()
    expect(spec.schemaVersion).toBe(1)
    expect(spec.ramMB).toBe(8192)
    expect(spec.hyperv).toBe(true)
    expect(spec.secureBoot).toBe(true)
    expect(spec.bootOrder).toEqual(['disk'])
    expect(spec.bootOnce).toBe('cdrom')
    expect(spec.cpuPinning).toEqual([0, 1, 2, 3])
    expect(spec.disks).toEqual([
      { id: 'disk0', path: rawDisk, format: 'raw', cache: 'none', discard: true, readonly: false }
    ])
    expect(spec.cdroms).toEqual([
      { id: 'cdrom0', path: '/var/lib/infinibay/isos/win11.iso', readonly: true },
      { id: 'cdrom1', path: '/var/lib/infinibay/isos/virtio-win.iso', readonly: true }
    ])
    expect(spec.serialChannels).toEqual([
      { name: 'org.qemu.guest_agent.0', socketPath: path.join(tmpDir, 'vm-win11-ga.sock') },
      { name: 'org.infinibay.agent', socketPath: path.join(tmpDir, 'vm-uuid-11.socket') }
    ])
    expect(spec.shmDevices).toEqual([
      { id: 'shm0', path: '/dev/shm/helios/vm-uuid-11.shm', sizeMB: 1024 }
    ])
    expect(spec.vsock).toEqual({
      enabled: true,
      cid: 420
    })
    expect(spec.audio).toEqual({
      enabled: true,
      shmPath: '/dev/shm/hyperion/vm-uuid-11.audio'
    })
    expect('helios' in spec).toBe(false)

    const writtenPath = builder.writeSpecFile()
    expect(writtenPath).toBe(specFile)
    const parsed = JSON.parse(fs.readFileSync(writtenPath, 'utf8'))
    expect(parsed.vmId).toBe('vm-uuid-11')
    expect(parsed.ctlSocketPath).toBe(ctlSock)

    const cmd = builder.buildCommand()
    expect(cmd.command).toBe('/opt/hyperion/bin/hyperion')
    expect(cmd.args).toEqual([
      'run',
      '--spec', specFile,
      '--ctl-sock', ctlSock,
      '--pidfile', pidFile,
      '--daemonize'
    ])
  })

  it('supports fractional ramGB (e.g. 0.5 GB -> 512 MB)', () => {
    const builder = new HyperionSpecBuilder({
      vmId: 'vm-tiny',
      name: 'Tiny',
      internalName: 'vm-tiny',
      os: 'ubuntu',
      cpuCores: 1,
      ramGB: 0.5
    })
    const spec = builder.buildSpec()
    expect(spec.ramMB).toBe(512)
    expect(spec.hyperv).toBe(false)
  })

  it('supports native qcow2 and mixed qcow2 + raw disk images in Hyperion specs', () => {
    const qcow2Disk = path.join(tmpDir, 'vm-main.qcow2')
    const rawDisk = path.join(tmpDir, 'vm-data.raw')
    fs.writeFileSync(qcow2Disk, Buffer.concat([QCOW2_MAGIC, Buffer.alloc(60, 0)]))
    fs.writeFileSync(rawDisk, Buffer.alloc(512, 0))

    const builder = new HyperionSpecBuilder({
      vmId: 'vm-q',
      name: 'Q',
      internalName: 'vm-q',
      os: 'ubuntu',
      cpuCores: 2,
      ramGB: 4
    })
    builder.addDisks([
      { path: qcow2Disk, format: 'qcow2', cache: 'writeback', discard: true },
      { path: rawDisk, format: 'raw', cache: 'none', discard: false },
      { path: path.join(tmpDir, 'uncreated-clone.qcow2') }
    ])

    const spec = builder.buildSpec()
    expect(spec.disks).toEqual([
      { id: 'disk0', path: qcow2Disk, format: 'qcow2', cache: 'writeback', discard: true, readonly: false },
      { id: 'disk1', path: rawDisk, format: 'raw', cache: 'none', discard: false, readonly: false },
      { id: 'disk2', path: path.join(tmpDir, 'uncreated-clone.qcow2'), format: 'qcow2', cache: 'writeback', discard: true, readonly: false }
    ])
  })

  it('auto-detects qcow2 QFI\\xfb magic header even when a disk is named .raw or declared raw', () => {
    const disguisedQcow2 = path.join(tmpDir, 'disguised.raw')
    const header = Buffer.concat([QCOW2_MAGIC, Buffer.alloc(60, 0)])
    fs.writeFileSync(disguisedQcow2, header)

    expect(detectHyperionDiskFormat(disguisedQcow2, 'raw')).toBe('qcow2')

    const builder = new HyperionSpecBuilder({
      vmId: 'vm-disguised',
      name: 'Disguised',
      internalName: 'vm-disguised',
      os: 'ubuntu',
      cpuCores: 2,
      ramGB: 4
    })
    builder.addDisks([{ path: disguisedQcow2, format: 'raw' }])
    expect(builder.buildSpec().disks[0].format).toBe('qcow2')
  })

  it('rejects unsupported disk formats', () => {
    const builder = new HyperionSpecBuilder({
      vmId: 'vm-badfmt',
      name: 'BadFmt',
      internalName: 'vm-badfmt',
      os: 'ubuntu',
      cpuCores: 2,
      ramGB: 4
    })
    expect(() => {
      builder.addDisks([{ path: path.join(tmpDir, 'disk.vmdk'), format: 'vmdk' as never }])
    }).toThrow(/disk\.format/i)
  })

  it('configures generic HAU0 audio spec with explicit, derived, disabled, and validated shmPath', () => {
    const builder = new HyperionSpecBuilder({
      vmId: 'vm-audio',
      name: 'Audio',
      internalName: 'vm-audio',
      os: 'ubuntu',
      cpuCores: 2,
      ramGB: 4
    })

    // Default disabled
    expect(builder.buildSpec().enableAudio).toBe(false)
    expect(builder.buildSpec().audio).toEqual({ enabled: false, shmPath: '' })

    // Derived from display.fbShmPath directory when shmPath is omitted
    builder.setDisplay({ fbShmPath: '/dev/shm/hyperion/vm-audio.fb' })
    builder.setAudio(true)
    expect(builder.buildSpec().enableAudio).toBe(true)
    expect(builder.buildSpec().audio).toEqual({
      enabled: true,
      shmPath: '/dev/shm/hyperion/vm-audio.audio'
    })

    // Explicit override
    builder.setAudio(true, '/dev/shm/hyperion/custom-audio.audio')
    expect(builder.buildSpec().audio).toEqual({
      enabled: true,
      shmPath: '/dev/shm/hyperion/custom-audio.audio'
    })

    // Disabled clears shmPath
    builder.setAudio(false)
    expect(builder.buildSpec().enableAudio).toBe(false)
    expect(builder.buildSpec().audio).toEqual({ enabled: false, shmPath: '' })

    // Rejects unsafe path characters
    expect(() => builder.setAudio(true, '/dev/shm/hyperion/bad,path.audio')).toThrow(/audio\.shmPath/i)
  })

  it('validates shmDevice sizeMB power-of-two and vsock cid bounds', () => {
    const builder = new HyperionSpecBuilder({
      vmId: 'vm-h',
      name: 'H',
      internalName: 'vm-h',
      os: 'ubuntu',
      cpuCores: 2,
      ramGB: 4
    })
    expect(() => builder.addShmDevice({ id: 'shm0', path: '/dev/shm/helios/h.shm', sizeMB: 300 })).toThrow(/power of two/i)
    expect(() => builder.setVsock(2)).toThrow(/vsock\.cid/i)
  })

  it('resolves HyperionCtl socket path inside getHyperionRunDir() (/run/hyperion by default)', () => {
    const { VMLifecycle } = require('../src/core/VMLifecycle') as typeof import('../src/core/VMLifecycle')
    const { getHyperionRunDir } = require('../src/config/systemPaths') as typeof import('../src/config/systemPaths')

    const prevRunDir = process.env.INFINIBAY_HYPERION_RUN_DIR
    try {
      delete process.env.INFINIBAY_HYPERION_RUN_DIR
      expect(getHyperionRunDir()).toBe('/run/hyperion')

      const lifecycle = new VMLifecycle({} as never, {} as never, undefined, {
        diskDir: path.join(tmpDir, 'disks'),
        qmpSocketDir: path.join(tmpDir, 'sockets'),
        pidfileDir: path.join(tmpDir, 'pids'),
        hypervisor: 'hyperion'
      })
      const resolved = (lifecycle as unknown as { resolveHyperionCtlSocketPath: (n: string) => string })
        .resolveHyperionCtlSocketPath('vm-hyp-01')
      expect(resolved).toBe('/run/hyperion/vm-hyp-01.ctl')

      process.env.INFINIBAY_HYPERION_RUN_DIR = path.join(tmpDir, 'hyperion-run')
      const customResolved = (lifecycle as unknown as { resolveHyperionCtlSocketPath: (n: string) => string })
        .resolveHyperionCtlSocketPath('vm-hyp-01')
      expect(customResolved).toBe(path.join(tmpDir, 'hyperion-run', 'vm-hyp-01.ctl'))
    } finally {
      if (prevRunDir === undefined) {
        delete process.env.INFINIBAY_HYPERION_RUN_DIR
      } else {
        process.env.INFINIBAY_HYPERION_RUN_DIR = prevRunDir
      }
    }
  })

  it('serializes Hyperion network security, embedded DHCP, quotas, rateLimits, and HyperNet model', () => {
    const builder = new HyperionSpecBuilder({
      vmId: 'vm-net-sec',
      name: 'NetSec VM',
      internalName: 'vm-net-sec',
      uuid: '22222222-2222-4222-8222-222222222222',
      os: 'ubuntu-24.04',
      cpuCores: 4,
      ramGB: 4
    })
    builder.setNetwork({
      tapDevice: 'vnet-sec01',
      macAddress: '52:54:00:48:59:10',
      queues: 8,
      vhost: false,
      model: 'hypernet',
      ipConfig: {
        assignedIp: '10.10.100.15',
        prefixLen: 24,
        gatewayIp: '10.10.100.1',
        dnsIp: '10.10.100.1',
        embeddedDhcp: true,
        antiSpoofing: true
      },
      firewall: {
        enabled: true,
        defaultPolicy: 'deny',
        blockQuic443: true
      },
      quota: {
        txLimitBytes: 10_000_000_000,
        rxLimitBytes: 20_000_000_000,
        totalLimitBytes: 25_000_000_000
      },
      rateLimits: {
        txBytesPerSec: 125_000_000,
        maxTxPps: 50_000,
        maxSynPps: 500,
        maxBumPps: 200
      }
    })

    const spec = builder.buildSpec()
    expect(spec.network.model).toBe('hypernet')
    expect(spec.network.queues).toBe(8)
    expect(spec.network.ipConfig?.assignedIp).toBe('10.10.100.15')
    expect(spec.network.ipConfig?.embeddedDhcp).toBe(true)
    expect(spec.network.ipConfig?.antiSpoofing).toBe(true)
    expect(spec.network.firewall?.enabled).toBe(true)
    expect(spec.network.firewall?.defaultPolicy).toBe('deny')
    expect(spec.network.quota?.totalLimitBytes).toBe(25_000_000_000)
    expect(spec.network.rateLimits?.maxSynPps).toBe(500)
  })

  it('wires config.extraCdroms in VMLifecycle.buildHyperionSpec in exact cdrom0/cdrom1/cdrom2 order and ignores missing paths', () => {
    const { VMLifecycle } = require('../src/core/VMLifecycle') as typeof import('../src/core/VMLifecycle')
    const baseIso = path.join(tmpDir, 'windows11.iso')
    const seedIso = path.join(tmpDir, 'win-seed.iso')
    const virtioIso = path.join(tmpDir, 'virtio-win.iso')
    const diskPath = path.join(tmpDir, 'win11.hdi')
    fs.writeFileSync(baseIso, 'ISO0')
    fs.writeFileSync(seedIso, 'SEED1')
    fs.writeFileSync(virtioIso, 'VIRTIO2')
    fs.writeFileSync(diskPath, Buffer.alloc(512, 0))

    const lifecycle = new VMLifecycle({} as never, {} as never, undefined, {
      diskDir: tmpDir,
      qmpSocketDir: tmpDir,
      pidfileDir: tmpDir,
      hypervisor: 'hyperion'
    })

    const buildHyperionSpec = (lifecycle as unknown as {
      buildHyperionSpec: (
        config: Record<string, unknown>,
        diskPaths: string[],
        ctlSocketPath: string,
        pidFilePath: string,
        tapDevice: string,
        macAddress: string
      ) => HyperionSpecBuilder
    }).buildHyperionSpec.bind(lifecycle)

    const builder = buildHyperionSpec(
      {
        vmId: 'vm-win-extra-cd',
        name: 'Win11',
        internalName: 'win11-extra-cd',
        os: 'windows11',
        cpuCores: 4,
        ramGB: 8,
        disks: [{ name: 'main', sizeGB: 50, format: 'raw' }],
        isoPath: baseIso,
        extraCdroms: [seedIso, path.join(tmpDir, 'nonexistent.iso')],
        virtioDriversIso: virtioIso,
        displayType: 'infinigpu'
      },
      [diskPath],
      path.join(tmpDir, 'win11.ctl'),
      path.join(tmpDir, 'win11.pid'),
      'vnet-test0',
      '52:54:00:11:22:33'
    )

    const spec = builder.buildSpec()
    expect(spec.cdroms).toEqual([
      { id: 'cdrom0', path: baseIso, readonly: true },
      { id: 'cdrom1', path: seedIso, readonly: true },
      { id: 'cdrom2', path: virtioIso, readonly: true }
    ])
    expect(spec.bootOnce).toBe('cdrom')
  })
})
