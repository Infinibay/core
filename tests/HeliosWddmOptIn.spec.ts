import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  HyperionSpecBuilder,
  resolveHyperionGpuDriverMode
} from '../src/core/HyperionSpecBuilder'
import { VMLifecycle } from '../src/core/VMLifecycle'

describe('Helios WDDM 2.x opt-in wiring (HYP-08 / INT-02)', () => {
  let tmpDir: string
  const origWddmEnv = process.env.INFINIBAY_HELIOS_WDDM
  const origHeliosEnv = process.env.INFINIGPU_HELIOS_ENABLED

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-wddm-optin-'))
    delete process.env.INFINIBAY_HELIOS_WDDM
    delete process.env.INFINIGPU_HELIOS_ENABLED
  })

  afterEach(() => {
    if (origWddmEnv === undefined) {
      delete process.env.INFINIBAY_HELIOS_WDDM
    } else {
      process.env.INFINIBAY_HELIOS_WDDM = origWddmEnv
    }
    if (origHeliosEnv === undefined) {
      delete process.env.INFINIGPU_HELIOS_ENABLED
    } else {
      process.env.INFINIGPU_HELIOS_ENABLED = origHeliosEnv
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('defaults HyperionSpecBuilder to gpuDriverMode="legacy" and omits heliosIrqSocketPath', () => {
    const builder = new HyperionSpecBuilder({
      vmId: 'vm-win-legacy',
      name: 'Win11 Legacy',
      internalName: 'vm-win-legacy',
      os: 'windows11',
      cpuCores: 4,
      ramGB: 8
    })

    const spec = builder.buildSpec()
    expect(spec.gpuDriverMode).toBe('legacy')
    expect(spec.heliosIrqSocketPath).toBeUndefined()
  })

  it('supports opt-in setGpuDriverMode("helios-wddm", irqSocketPath) and rejects invalid modes', () => {
    const builder = new HyperionSpecBuilder({
      vmId: 'vm-win-wddm',
      name: 'Win11 WDDM',
      internalName: 'vm-win-wddm',
      os: 'windows11',
      cpuCores: 4,
      ramGB: 8
    })

    builder.setGpuDriverMode('helios-wddm', '/run/hyperion/vm-win-wddm.helios-irq.sock')
    const specWddm = builder.buildSpec()
    expect(specWddm.gpuDriverMode).toBe('helios-wddm')
    expect(specWddm.heliosIrqSocketPath).toBe('/run/hyperion/vm-win-wddm.helios-irq.sock')

    // Switching back to legacy clears heliosIrqSocketPath
    builder.setGpuDriverMode('legacy')
    const specLegacy = builder.buildSpec()
    expect(specLegacy.gpuDriverMode).toBe('legacy')
    expect(specLegacy.heliosIrqSocketPath).toBeUndefined()

    // Rejects unknown modes
    expect(() => builder.setGpuDriverMode('invalid-mode' as never)).toThrow(/gpuDriverMode/i)
  })

  it('resolveHyperionGpuDriverMode enables helios-wddm via INFINIBAY_HELIOS_WDDM=1 ONLY for Windows guests unless explicit', () => {
    expect(resolveHyperionGpuDriverMode(undefined, 'windows11', undefined)).toBe('legacy')
    expect(resolveHyperionGpuDriverMode(undefined, 'windows11', '0')).toBe('legacy')
    expect(resolveHyperionGpuDriverMode(undefined, 'windows11', '1')).toBe('helios-wddm')
    expect(resolveHyperionGpuDriverMode(undefined, 'ubuntu-24.04', '1')).toBe('legacy')
    // Explicit overrides win over env flag
    expect(resolveHyperionGpuDriverMode('legacy', 'windows11', '1')).toBe('legacy')
    expect(resolveHyperionGpuDriverMode('helios-wddm', 'ubuntu-24.04', undefined)).toBe('helios-wddm')
  })

  it('VMLifecycle.buildHyperionSpec threads gpuDriverMode and heliosIrqSocketPath for helios-wddm while leaving legacy/Linux untouched', () => {
    process.env.INFINIGPU_HELIOS_ENABLED = 'true'
    const runDir = path.join(tmpDir, 'run-hyperion')
    fs.mkdirSync(runDir, { recursive: true })
    const diskPath = path.join(tmpDir, 'disks', 'vm-wddm.raw')
    fs.mkdirSync(path.dirname(diskPath), { recursive: true })
    fs.writeFileSync(diskPath, Buffer.alloc(512, 0))

    const lifecycle = new VMLifecycle({} as never, {} as never, undefined, {
      diskDir: path.join(tmpDir, 'disks'),
      qmpSocketDir: path.join(tmpDir, 'sockets'),
      pidfileDir: path.join(tmpDir, 'pids'),
      hypervisor: 'hyperion',
      hyperionRunDir: runDir
    })

    const buildSpec = (lifecycle as unknown as {
      buildHyperionSpec: (...args: unknown[]) => HyperionSpecBuilder
    }).buildHyperionSpec.bind(lifecycle)

    // 1. Default legacy Windows VM
    const legacyBuilder = buildSpec(
      {
        vmId: 'vm-leg-1',
        name: 'WinLegacy',
        internalName: 'vm-leg-1',
        os: 'windows11',
        cpuCores: 4,
        ramGB: 8,
        disks: [{ sizeGB: 40, format: 'raw' }],
        bridge: 'virbr0',
        displayType: 'infinigpu',
        displayPort: 5901,
        gpuMode: 'shared'
      },
      [diskPath],
      path.join(runDir, 'vm-leg-1.ctl'),
      path.join(tmpDir, 'pids', 'vm-leg-1.pid'),
      'tap0',
      '52:54:00:00:00:01',
      { helios: { shmPath: '/dev/shm/helios/vm-leg-1.shm', sizeMB: 512, vsockCid: 120 } }
    )
    const legacySpec = legacyBuilder.buildSpec()
    expect(legacySpec.gpuDriverMode).toBe('legacy')
    expect(legacySpec.heliosIrqSocketPath).toBeUndefined()

    // 2. Opt-in helios-wddm Windows VM
    const wddmBuilder = buildSpec(
      {
        vmId: 'vm-wddm-1',
        name: 'WinWddm',
        internalName: 'vm-wddm-1',
        os: 'windows11',
        cpuCores: 4,
        ramGB: 8,
        disks: [{ sizeGB: 40, format: 'raw' }],
        bridge: 'virbr0',
        displayType: 'infinigpu',
        displayPort: 5901,
        gpuMode: 'shared',
        gpuDriverMode: 'helios-wddm'
      },
      [diskPath],
      path.join(runDir, 'vm-wddm-1.ctl'),
      path.join(tmpDir, 'pids', 'vm-wddm-1.pid'),
      'tap1',
      '52:54:00:00:00:02',
      {
        helios: { shmPath: '/dev/shm/helios/vm-wddm-1.shm', sizeMB: 512, vsockCid: 121 },
        gpuDriverMode: 'helios-wddm',
        heliosIrqSocketPath: path.join(runDir, 'vm-wddm-1.helios-irq.sock')
      }
    )
    const wddmSpec = wddmBuilder.buildSpec()
    expect(wddmSpec.gpuDriverMode).toBe('helios-wddm')
    expect(wddmSpec.heliosIrqSocketPath).toBe(path.join(runDir, 'vm-wddm-1.helios-irq.sock'))
    expect(wddmSpec.shmDevices).toEqual([
      { id: 'shm0', path: '/dev/shm/helios/vm-wddm-1.shm', sizeMB: 512 }
    ])

    // 3. INFINIBAY_HELIOS_WDDM=1 keeps Linux VM in legacy mode
    process.env.INFINIBAY_HELIOS_WDDM = '1'
    const linuxBuilder = buildSpec(
      {
        vmId: 'vm-linux-1',
        name: 'Ubuntu',
        internalName: 'vm-linux-1',
        os: 'ubuntu-24.04',
        cpuCores: 4,
        ramGB: 8,
        disks: [{ sizeGB: 40, format: 'raw' }],
        bridge: 'virbr0',
        displayType: 'infinigpu',
        displayPort: 5901,
        gpuMode: 'shared'
      },
      [diskPath],
      path.join(runDir, 'vm-linux-1.ctl'),
      path.join(tmpDir, 'pids', 'vm-linux-1.pid'),
      'tap2',
      '52:54:00:00:00:03',
      { helios: { shmPath: '/dev/shm/helios/vm-linux-1.shm', sizeMB: 512, vsockCid: 122 } }
    )
    expect(linuxBuilder.buildSpec().gpuDriverMode).toBe('legacy')
    expect(linuxBuilder.buildSpec().heliosIrqSocketPath).toBeUndefined()
  })

  it('registerVmWithHeliosHost includes irq_sock_path and wddm_mode=true ONLY in helios-wddm mode', async () => {
    const lifecycle = new VMLifecycle({} as never, {} as never, undefined, {
      diskDir: path.join(tmpDir, 'disks'),
      qmpSocketDir: path.join(tmpDir, 'sockets'),
      pidfileDir: path.join(tmpDir, 'pids'),
      hypervisor: 'hyperion',
      hyperionRunDir: path.join(tmpDir, 'run')
    })

    const sentBodies: Array<Record<string, unknown>> = []
    const origFetch = global.fetch
    global.fetch = (async (_url: unknown, init?: { body?: string }) => {
      if (init?.body) {
        sentBodies.push(JSON.parse(init.body))
      }
      return { ok: true, status: 200 } as Response
    }) as typeof fetch

    try {
      const reg = (lifecycle as unknown as {
        registerVmWithHeliosHost: (...args: unknown[]) => Promise<void>
      }).registerVmWithHeliosHost.bind(lifecycle)

      await reg('vm-leg', 'vm-leg', '/dev/shm/helios/vm-leg.shm', 512, 200, {})
      await reg('vm-wddm', 'vm-wddm', '/dev/shm/helios/vm-wddm.shm', 512, 201, {
        wddmMode: true,
        irqSockPath: '/run/hyperion/vm-wddm.helios-irq.sock'
      })
    } finally {
      global.fetch = origFetch
    }

    expect(sentBodies).toHaveLength(2)
    expect(sentBodies[0].wddm_mode).toBeUndefined()
    expect(sentBodies[0].irq_sock_path).toBeUndefined()
    expect(sentBodies[1].wddm_mode).toBe(true)
    expect(sentBodies[1].irq_sock_path).toBe('/run/hyperion/vm-wddm.helios-irq.sock')
  })
})
