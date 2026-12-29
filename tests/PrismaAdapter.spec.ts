/**
 * PrismaAdapter unit tests (DB-FREE).
 *
 * These tests drive a hand-rolled fake PrismaClientLike — there is NO real
 * database connection. They lock in the security-critical contracts identified
 * by the adversarial audit:
 *
 *   1. transitionVMStatus surfaces a VERSION_CONFLICT when the optimistic-lock
 *      updateMany returns count === 0 (a concurrent process won the race).
 *   2. The read paths fail CLOSED: a transient DB error must RE-THROW, never be
 *      collapsed into the `null`/`[]` that means "not found". Collapsing would,
 *      e.g., make the orphan scanner SIGKILL a live VM's QEMU on a DB blip.
 *   3. parseDiskPaths throws on a present-but-corrupt blob and returns null on
 *      absent — it must never silently drop a multi-disk VM's data disks.
 *   4. A transient P2034 (write-conflict/deadlock) is retried, then surfaced.
 *   5. The configuration mapper round-trips the advanced columns
 *      (tpmSocketPath/guestAgentSocketPath/virtioDriversIso/NUMA) from a select
 *      that includes them — guarding the just-fixed data-loss regression.
 */

import { PrismaAdapter } from '../src/db/PrismaAdapter'
import { PrismaAdapterError, PrismaAdapterErrorCode } from '../src/types/db.types'

// ---------------------------------------------------------------------------
// Fake PrismaClientLike scaffolding
// ---------------------------------------------------------------------------

type AnyArgs = Record<string, unknown>

/**
 * Builds a fake Prisma client whose every method throws by default, so each
 * test must explicitly opt into the behavior it exercises. This guarantees we
 * never accidentally pass because an unimplemented method returned undefined.
 */
function makeFakePrisma (overrides: {
  machine?: Partial<Record<string, (args: AnyArgs) => unknown>>
  machineConfiguration?: Partial<Record<string, (args: AnyArgs) => unknown>>
  transaction?: (fn: (tx: any) => Promise<unknown>) => Promise<unknown>
} = {}): any {
  const notImplemented = (name: string) => () => {
    throw new Error(`fake.${name} not configured for this test`)
  }

  const machine = {
    findUnique: notImplemented('machine.findUnique'),
    findFirst: notImplemented('machine.findFirst'),
    findMany: notImplemented('machine.findMany'),
    update: notImplemented('machine.update'),
    updateMany: notImplemented('machine.updateMany'),
    ...(overrides.machine ?? {})
  }

  const machineConfiguration = {
    upsert: notImplemented('machineConfiguration.upsert'),
    updateMany: notImplemented('machineConfiguration.updateMany'),
    ...(overrides.machineConfiguration ?? {})
  }

  const client: any = {
    machine,
    machineConfiguration,
    $transaction:
      overrides.transaction ??
      (async (fn: (tx: any) => Promise<unknown>) => fn(client))
  }

  return client
}

/** A fully-populated configuration row including the advanced columns. */
function fullConfigRow () {
  return {
    machineId: 'm-1',
    qemuPid: 4321,
    tapDeviceName: 'vnet-1',
    qmpSocketPath: '/run/qmp/m-1.sock',
    graphicProtocol: 'spice',
    graphicPort: 5900,
    graphicPassword: 'secret',
    graphicHost: '127.0.0.1',
    assignedGpuBus: null,
    bridge: 'virbr0',
    machineType: 'q35',
    cpuModel: 'host',
    diskBus: 'virtio',
    diskCacheMode: 'writeback',
    networkModel: 'virtio-net-pci',
    networkQueues: 4,
    memoryBalloon: true,
    diskPaths: ['/var/lib/vm/m-1.qcow2', '/var/lib/vm/m-1-data.qcow2'],
    uefiFirmware: '/usr/share/OVMF/OVMF_CODE.fd',
    hugepages: true,
    cpuPinning: { cores: [0, 1, 2, 3] },
    enableNumaCtlPinning: true,
    cpuPinningStrategy: 'hybrid',
    tpmSocketPath: '/run/swtpm/m-1.sock',
    guestAgentSocketPath: '/run/qga/m-1.sock',
    agentSocketPath: '/run/infini/m-1.sock',
    virtioDriversIso: '/var/lib/iso/virtio-win.iso',
    enableAudio: true,
    enableUsbTablet: true
  }
}

function fullMachineRow (overrides: AnyArgs = {}) {
  return {
    id: 'm-1',
    status: 'off',
    name: 'VM One',
    internalName: 'vm-one',
    os: 'win11',
    cpuCores: 4,
    ramGB: 8,
    diskSizeGB: 64,
    gpuPciAddress: null,
    version: 1,
    configuration: fullConfigRow(),
    firewallRuleSet: null,
    department: null,
    ...overrides
  }
}

// ---------------------------------------------------------------------------
// 1. transitionVMStatus → VERSION_CONFLICT when updateMany count === 0
// ---------------------------------------------------------------------------

describe('transitionVMStatus optimistic locking', () => {
  it('throws VERSION_CONFLICT when tx.machine.updateMany returns count === 0', async () => {
    const prisma = makeFakePrisma({
      machine: {
        findUnique: async () => fullMachineRow({ status: 'off', version: 1 }),
        // Simulate a concurrent writer: the conditional updateMany matches 0 rows.
        updateMany: async () => ({ count: 0 })
      }
    })
    const adapter = new PrismaAdapter(prisma)

    await expect(
      adapter.transitionVMStatus('m-1', 'off', 'starting', 1)
    ).rejects.toMatchObject({ code: PrismaAdapterErrorCode.VERSION_CONFLICT })
  })

  it('throws VERSION_CONFLICT when the current version does not match expected', async () => {
    const prisma = makeFakePrisma({
      machine: {
        findUnique: async () => fullMachineRow({ status: 'off', version: 7 }),
        updateMany: async () => ({ count: 1 })
      }
    })
    const adapter = new PrismaAdapter(prisma)

    await expect(
      adapter.transitionVMStatus('m-1', 'off', 'starting', 1)
    ).rejects.toMatchObject({ code: PrismaAdapterErrorCode.VERSION_CONFLICT })
  })

  it('succeeds and returns the incremented version when the lock holds', async () => {
    const prisma = makeFakePrisma({
      machine: {
        findUnique: async () => fullMachineRow({ status: 'off', version: 1 }),
        updateMany: async () => ({ count: 1 })
      }
    })
    const adapter = new PrismaAdapter(prisma)

    const result = await adapter.transitionVMStatus('m-1', 'off', 'starting', 1)
    expect(result.success).toBe(true)
    expect(result.newVersion).toBe(2)
    expect(result.vmConfig.status).toBe('starting')
    expect(result.vmConfig.version).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// updateMachineStatus onlyIfNotIn guard: never clobber a terminal 'error'
// ---------------------------------------------------------------------------

describe('updateMachineStatus onlyIfNotIn guard', () => {
  it('folds the guard into the WHERE clause as an atomic conditional update', async () => {
    let capturedWhere: any
    const prisma = makeFakePrisma({
      machine: {
        updateMany: async (args: AnyArgs) => {
          capturedWhere = (args as any).where
          return { count: 1 }
        }
      }
    })
    const adapter = new PrismaAdapter(prisma)

    await adapter.updateMachineStatus('m-1', 'off', { onlyIfNotIn: ['error'] })

    // The status check must live in WHERE (one statement), NOT a read-then-write.
    expect(capturedWhere).toEqual({ id: 'm-1', status: { notIn: ['error'] } })
  })

  it('does not throw when the guard matches 0 rows (row was in a guarded state)', async () => {
    const prisma = makeFakePrisma({
      machine: {
        // Simulate the row already being 'error': the guarded update matches nothing.
        updateMany: async () => ({ count: 0 })
      }
    })
    const adapter = new PrismaAdapter(prisma)

    await expect(
      adapter.updateMachineStatus('m-1', 'off', { onlyIfNotIn: ['error'] })
    ).resolves.toBeUndefined()
  })

  it('uses a bare id WHERE when no guard is given (backward compatible)', async () => {
    let capturedWhere: any
    const prisma = makeFakePrisma({
      machine: {
        updateMany: async (args: AnyArgs) => {
          capturedWhere = (args as any).where
          return { count: 1 }
        }
      }
    })
    const adapter = new PrismaAdapter(prisma)

    await adapter.updateMachineStatus('m-1', 'off')

    expect(capturedWhere).toEqual({ id: 'm-1' })
  })

  it('treats an empty onlyIfNotIn array as no guard', async () => {
    let capturedWhere: any
    const prisma = makeFakePrisma({
      machine: {
        updateMany: async (args: AnyArgs) => {
          capturedWhere = (args as any).where
          return { count: 1 }
        }
      }
    })
    const adapter = new PrismaAdapter(prisma)

    await adapter.updateMachineStatus('m-1', 'off', { onlyIfNotIn: [] })

    expect(capturedWhere).toEqual({ id: 'm-1' })
  })
})

// ---------------------------------------------------------------------------
// 2. Fail-CLOSED read contract: re-throw, never collapse to null/[]
// ---------------------------------------------------------------------------

describe('fail-closed read contract', () => {
  const dbError = () => {
    throw new Error('connection terminated unexpectedly')
  }

  it('findMachineByInternalName re-throws on a DB error (does not return null)', async () => {
    const prisma = makeFakePrisma({ machine: { findFirst: async () => dbError() } })
    const adapter = new PrismaAdapter(prisma)

    await expect(adapter.findMachineByInternalName('vm-one')).rejects.toBeInstanceOf(
      PrismaAdapterError
    )
  })

  it('findRunningVMs re-throws on a DB error (does not return [])', async () => {
    const prisma = makeFakePrisma({ machine: { findMany: async () => dbError() } })
    const adapter = new PrismaAdapter(prisma)

    await expect(adapter.findRunningVMs()).rejects.toBeInstanceOf(PrismaAdapterError)
  })

  it('getFirewallRules re-throws on a DB error (does not return [])', async () => {
    const prisma = makeFakePrisma({ machine: { findUnique: async () => dbError() } })
    const adapter = new PrismaAdapter(prisma)

    await expect(adapter.getFirewallRules('m-1')).rejects.toBeInstanceOf(
      PrismaAdapterError
    )
  })

  it('getDepartmentFirewallPolicy re-throws on a DB error (does not return null)', async () => {
    const prisma = makeFakePrisma({ machine: { findUnique: async () => dbError() } })
    const adapter = new PrismaAdapter(prisma)

    await expect(adapter.getDepartmentFirewallPolicy('m-1')).rejects.toBeInstanceOf(
      PrismaAdapterError
    )
  })

  it('getFirewallRules still throws MACHINE_NOT_FOUND for a genuinely missing VM (null, not error)', async () => {
    const prisma = makeFakePrisma({ machine: { findUnique: async () => null } })
    const adapter = new PrismaAdapter(prisma)

    await expect(adapter.getFirewallRules('m-1')).rejects.toMatchObject({
      code: PrismaAdapterErrorCode.MACHINE_NOT_FOUND
    })
  })

  describe('getFirewallRulesSplit', () => {
    const mkRule = (id: string, overridesDept = false) => ({
      id,
      name: `rule-${id}`,
      description: null,
      action: 'ACCEPT',
      direction: 'IN',
      priority: 100,
      protocol: 'tcp',
      srcPortStart: null,
      srcPortEnd: null,
      dstPortStart: 80,
      dstPortEnd: 80,
      srcIpAddr: null,
      srcIpMask: null,
      dstIpAddr: null,
      dstIpMask: null,
      connectionState: null,
      overridesDept
    })

    it('returns department and VM rules in separate arrays (preserving override flag)', async () => {
      const machine = {
        id: 'm-1',
        department: {
          id: 'd-1',
          name: 'eng',
          firewallRuleSet: {
            id: 'rs-dept',
            name: 'dept-rules',
            rules: [mkRule('dept-1'), mkRule('dept-2')]
          }
        },
        firewallRuleSet: {
          id: 'rs-vm',
          name: 'vm-rules',
          rules: [mkRule('vm-1', true)]
        }
      }
      const client = { machine: { findUnique: jest.fn().mockResolvedValue(machine) } }
      const adapter = new PrismaAdapter(client as any)
      const r = await adapter.getFirewallRulesSplit('m-1')
      expect(r.departmentRules).toHaveLength(2)
      expect(r.vmRules).toHaveLength(1)
      // overridesDept flag must survive the mapping so NftablesService.mergeRules
      // can apply override semantics (the whole point of the split).
      expect(r.vmRules[0].overridesDept).toBe(true)
    })

    it('returns empty arrays when the VM has no rule sets', async () => {
      const machine = { id: 'm-1', department: null, firewallRuleSet: null }
      const client = { machine: { findUnique: jest.fn().mockResolvedValue(machine) } }
      const adapter = new PrismaAdapter(client as any)
      const r = await adapter.getFirewallRulesSplit('m-1')
      expect(r).toEqual({ departmentRules: [], vmRules: [] })
    })

    it('throws MACHINE_NOT_FOUND when the VM does not exist (fail-closed, not empty)', async () => {
      const client = { machine: { findUnique: jest.fn().mockResolvedValue(null) } }
      const adapter = new PrismaAdapter(client as any)
      await expect(adapter.getFirewallRulesSplit('missing')).rejects.toMatchObject({
        code: PrismaAdapterErrorCode.MACHINE_NOT_FOUND
      })
    })

    it('re-throws a DB error (fail-closed, never returns [])', async () => {
      const client = {
        machine: { findUnique: jest.fn().mockRejectedValue(new Error('connection lost')) }
      }
      const adapter = new PrismaAdapter(client as any)
      await expect(adapter.getFirewallRulesSplit('m-1')).rejects.toMatchObject({
        code: PrismaAdapterErrorCode.QUERY_FAILED
      })
    })
  })

  it('getDepartmentFirewallPolicy returns null for a genuinely missing/department-less VM', async () => {
    const prisma = makeFakePrisma({
      machine: { findUnique: async () => ({ id: 'm-1', status: 'off', department: null }) }
    })
    const adapter = new PrismaAdapter(prisma)

    await expect(adapter.getDepartmentFirewallPolicy('m-1')).resolves.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 3. parseDiskPaths: throw on corrupt, null on absent, pass-through on valid
// ---------------------------------------------------------------------------

describe('parseDiskPaths (via the config mapper)', () => {
  // parseDiskPaths is private; exercise it through findMachineWithConfig, which
  // runs the full mapToExtendedMachineConfiguration path.
  function adapterReturningConfig (diskPaths: unknown) {
    const row = fullMachineRow({ configuration: { ...fullConfigRow(), diskPaths } })
    const prisma = makeFakePrisma({ machine: { findUnique: async () => row } })
    return new PrismaAdapter(prisma)
  }

  it('returns null when diskPaths is null (absent)', async () => {
    const adapter = adapterReturningConfig(null)
    const cfg = await adapter.findMachineWithConfig('m-1')
    expect(cfg?.configuration?.diskPaths).toBeNull()
  })

  it('passes through a valid string[] blob', async () => {
    const paths = ['/a.qcow2', '/b.qcow2']
    const adapter = adapterReturningConfig(paths)
    const cfg = await adapter.findMachineWithConfig('m-1')
    expect(cfg?.configuration?.diskPaths).toEqual(paths)
  })

  it('throws (fail-closed) on a present-but-corrupt non-string[] blob', async () => {
    const adapter = adapterReturningConfig({ not: 'an array' })
    await expect(adapter.findMachineWithConfig('m-1')).rejects.toBeInstanceOf(
      PrismaAdapterError
    )
  })

  it('throws on a mixed array containing non-strings', async () => {
    const adapter = adapterReturningConfig(['/a.qcow2', 42])
    await expect(adapter.findMachineWithConfig('m-1')).rejects.toBeInstanceOf(
      PrismaAdapterError
    )
  })
})

// ---------------------------------------------------------------------------
// 4. P2034 retry then surface
// ---------------------------------------------------------------------------

describe('transitionVMStatus P2034 retry', () => {
  it('retries a transient P2034 then succeeds on a later attempt', async () => {
    let attempts = 0
    const prisma = makeFakePrisma({
      transaction: async (fn) => {
        attempts++
        if (attempts < 3) {
          // eslint-disable-next-line @typescript-eslint/no-throw-literal
          throw { code: 'P2034' }
        }
        return fn(prisma)
      },
      machine: {
        findUnique: async () => fullMachineRow({ status: 'off', version: 1 }),
        updateMany: async () => ({ count: 1 })
      }
    })
    const adapter = new PrismaAdapter(prisma)

    const result = await adapter.transitionVMStatus('m-1', 'off', 'starting', 1)
    expect(result.success).toBe(true)
    expect(attempts).toBe(3)
  })

  it('surfaces a P2034 that persists past MAX_TX_ATTEMPTS (mapped, not swallowed)', async () => {
    let attempts = 0
    const prisma = makeFakePrisma({
      transaction: async () => {
        attempts++
        // eslint-disable-next-line @typescript-eslint/no-throw-literal
        throw { code: 'P2034' }
      }
    })
    const adapter = new PrismaAdapter(prisma)

    await expect(
      adapter.transitionVMStatus('m-1', 'off', 'starting', 1)
    ).rejects.toBeInstanceOf(PrismaAdapterError)
    // 3 attempts total (MAX_TX_ATTEMPTS), all exhausted.
    expect(attempts).toBe(3)
  })
})

// ---------------------------------------------------------------------------
// 5. Mapper round-trips the advanced columns from an inclusive select
// ---------------------------------------------------------------------------

describe('configuration mapper round-trips advanced columns', () => {
  it('preserves tpm/guestAgent/virtio/NUMA/audio/usbTablet from the select', async () => {
    const row = fullMachineRow()
    const prisma = makeFakePrisma({ machine: { findUnique: async () => row } })
    const adapter = new PrismaAdapter(prisma)

    const cfg = await adapter.findMachineWithConfig('m-1')
    const c = cfg?.configuration
    expect(c).toBeTruthy()
    expect(c?.tpmSocketPath).toBe('/run/swtpm/m-1.sock')
    expect(c?.guestAgentSocketPath).toBe('/run/qga/m-1.sock')
    expect(c?.agentSocketPath).toBe('/run/infini/m-1.sock')
    expect(c?.infiniServiceSocketPath).toBe('/run/infini/m-1.sock')
    expect(c?.virtioDriversIso).toBe('/var/lib/iso/virtio-win.iso')
    expect(c?.enableNumaCtlPinning).toBe(true)
    expect(c?.cpuPinningStrategy).toBe('hybrid')
    expect(c?.enableAudio).toBe(true)
    expect(c?.enableUsbTablet).toBe(true)
    expect(c?.cpuPinning).toEqual({ cores: [0, 1, 2, 3] })
  })

  it('coerces an absent advanced column (undefined) to null, not undefined', async () => {
    const config = fullConfigRow()
    // Simulate a row where the column came back undefined (e.g. legacy NULL).
    delete (config as Record<string, unknown>).tpmSocketPath
    delete (config as Record<string, unknown>).enableNumaCtlPinning
    const row = fullMachineRow({ configuration: config })
    const prisma = makeFakePrisma({ machine: { findUnique: async () => row } })
    const adapter = new PrismaAdapter(prisma)

    const cfg = await adapter.findMachineWithConfig('m-1')
    expect(cfg?.configuration?.tpmSocketPath).toBeNull()
    expect(cfg?.configuration?.enableNumaCtlPinning).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 6. RunningVMRecord.internalName is populated (CROSS-UNIT CONTRACT for HealthMonitor)
// ---------------------------------------------------------------------------

describe('RunningVMRecord.internalName cross-unit contract', () => {
  it('findRunningVMs returns internalName for each VM', async () => {
    const prisma = makeFakePrisma({
      machine: {
        findMany: async () => [
          {
            id: 'm-1',
            status: 'running',
            internalName: 'vm-one',
            configuration: {
              qemuPid: 100,
              tapDeviceName: 'vnet-1',
              qmpSocketPath: '/run/qmp/m-1.sock',
              guestAgentSocketPath: '/run/qga/m-1.sock',
              agentSocketPath: '/run/infini/m-1.sock'
            }
          }
        ]
      }
    })
    const adapter = new PrismaAdapter(prisma)

    const vms = await adapter.findRunningVMs()
    expect(vms[0].internalName).toBe('vm-one')
    expect(vms[0].MachineConfiguration?.qemuPid).toBe(100)
  })

  it('findMachineByInternalName echoes the queried internalName', async () => {
    const prisma = makeFakePrisma({
      machine: {
        findFirst: async () => ({
          id: 'm-1',
          status: 'running',
          internalName: 'vm-one',
          configuration: null
        })
      }
    })
    const adapter = new PrismaAdapter(prisma)

    const vm = await adapter.findMachineByInternalName('vm-one')
    expect(vm?.internalName).toBe('vm-one')
  })

  it('findMachinesByStatuses returns internalName for each VM', async () => {
    const prisma = makeFakePrisma({
      machine: {
        findMany: async () => [
          { id: 'm-2', status: 'starting', internalName: 'vm-two', configuration: null }
        ]
      }
    })
    const adapter = new PrismaAdapter(prisma)

    const vms = await adapter.findMachinesByStatuses(['starting'])
    expect(vms[0].internalName).toBe('vm-two')
  })
})

describe('PrismaAdapter node scoping (G0 — node-scoped enumeration reads)', () => {
  // Captures the `where` each enumeration read sends to Prisma so we can PROVE
  // the nodeId predicate is (or is not) applied. This is the structural G0
  // guard: the three reads below drive destructive actions keyed on the LOCAL
  // /proc (crash-detect mark-off, transient reconcile, orphan reap). Unscoped,
  // a host enumerates another node's VMs and cross-kills them.
  function makeWhereCapturingPrisma (rows: any[]) {
    const captured: { findMany: any[], findFirst: any[] } = { findMany: [], findFirst: [] }
    const prisma = makeFakePrisma({
      machine: {
        findMany: async (args: AnyArgs) => { captured.findMany.push(args.where); return rows },
        findFirst: async (args: AnyArgs) => { captured.findFirst.push(args.where); return rows[0] ?? null }
      }
    })
    return { prisma, captured }
  }

  const ROW = { id: 'm-1', status: 'running', internalName: 'vm-one', configuration: null }

  it('node-scoped adapter filters findRunningVMs by nodeId', async () => {
    const { prisma, captured } = makeWhereCapturingPrisma([ROW])
    const adapter = new PrismaAdapter(prisma, 'node-A')
    await adapter.findRunningVMs()
    expect(captured.findMany[0]).toEqual({ status: 'running', nodeId: 'node-A' })
  })

  it('node-scoped adapter filters findMachinesByStatuses by nodeId', async () => {
    const { prisma, captured } = makeWhereCapturingPrisma([ROW])
    const adapter = new PrismaAdapter(prisma, 'node-A')
    await adapter.findMachinesByStatuses(['starting', 'off'])
    expect(captured.findMany[0]).toEqual({ status: { in: ['starting', 'off'] }, nodeId: 'node-A' })
  })

  it('node-scoped findMachineByInternalName matches this node OR any migrating VM (orphan map stays local but never reaps an in-flight move)', async () => {
    const { prisma, captured } = makeWhereCapturingPrisma([ROW])
    const adapter = new PrismaAdapter(prisma, 'node-A')
    await adapter.findMachineByInternalName('vm-one')
    // A LOCAL pidfile maps to one of THIS node's VMs — EXCEPT a VM that is
    // mid-migration ('moving', migrationJobId set), whose nodeId may still name the
    // source while its QEMU already runs on the destination. Surfacing moving VMs
    // regardless of owner lets HealthMonitor.checkOrphanProcesses recognise and skip
    // them instead of killing a legitimately-migrating process.
    expect(captured.findFirst[0]).toEqual({
      internalName: 'vm-one',
      OR: [{ nodeId: 'node-A' }, { status: 'moving' }]
    })
  })

  it("a node-scoped adapter's running-VM query carries nodeId so another node's rows are excluded (cross-kill prevented)", async () => {
    const { prisma, captured } = makeWhereCapturingPrisma([])
    const adapter = new PrismaAdapter(prisma, 'node-A')
    const vms = await adapter.findRunningVMs()
    expect(vms).toEqual([])
    expect(captured.findMany[0]).toHaveProperty('nodeId', 'node-A')
  })

  it('an UN-scoped adapter (single-host) sends NO nodeId predicate — behaviour preserved bit-for-bit', async () => {
    const { prisma, captured } = makeWhereCapturingPrisma([ROW])
    const adapter = new PrismaAdapter(prisma) // no nodeId
    await adapter.findRunningVMs()
    await adapter.findMachinesByStatuses(['off'])
    await adapter.findMachineByInternalName('vm-one')
    expect(captured.findMany[0]).toEqual({ status: 'running' })
    expect(captured.findMany[1]).toEqual({ status: { in: ['off'] } })
    expect(captured.findFirst[0]).toEqual({ internalName: 'vm-one' })
  })
})

describe('PrismaAdapter — remaining CRUD, error mapping & config helpers', () => {
  it('findMachine returns record, null when absent, and wraps DB errors', async () => {
    const prisma = makeFakePrisma({
      machine: {
        findUnique: jest.fn()
          .mockResolvedValueOnce({ id: 'm-1', status: 'running' })
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('boom'))
      }
    })
    const adapter = new PrismaAdapter(prisma)
    expect(await adapter.findMachine('m-1')).toEqual({ id: 'm-1', status: 'running' })
    expect(await adapter.findMachine('m-2')).toBeNull()
    await expect(adapter.findMachine('m-3')).rejects.toMatchObject({ code: PrismaAdapterErrorCode.QUERY_FAILED })
  })

  it('updateMachineStatus handles count=0 without guard and wraps DB errors', async () => {
    const prisma = makeFakePrisma({
      machine: {
        updateMany: jest.fn()
          .mockResolvedValueOnce({ count: 0 })
          .mockRejectedValueOnce(new Error('write err'))
      }
    })
    const adapter = new PrismaAdapter(prisma)
    await expect(adapter.updateMachineStatus('m-gone', 'off')).resolves.toBeUndefined()
    await expect(adapter.updateMachineStatus('m-1', 'off')).rejects.toMatchObject({ code: PrismaAdapterErrorCode.UPDATE_FAILED })
  })

  it('clearMachineConfiguration & clearVolatileMachineConfiguration succeed and wrap DB errors', async () => {
    const updateMany = jest.fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error('fail1'))
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error('fail2'))
    const prisma = makeFakePrisma({ machineConfiguration: { updateMany } })
    const adapter = new PrismaAdapter(prisma)

    await adapter.clearMachineConfiguration('m-1')
    await expect(adapter.clearMachineConfiguration('m-1')).rejects.toMatchObject({ code: PrismaAdapterErrorCode.UPDATE_FAILED })
    await adapter.clearVolatileMachineConfiguration('m-1')
    await expect(adapter.clearVolatileMachineConfiguration('m-1')).rejects.toMatchObject({ code: PrismaAdapterErrorCode.UPDATE_FAILED })
  })

  it('updateMachineConfiguration validates machineId, normalizes legacy infiniServiceSocketPath, and wraps DB errors', async () => {
    const upsert = jest.fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('upsert fail'))
    const prisma = makeFakePrisma({ machineConfiguration: { upsert } })
    const adapter = new PrismaAdapter(prisma)

    await expect(adapter.updateMachineConfiguration('', {})).rejects.toMatchObject({
      code: PrismaAdapterErrorCode.INVALID_INPUT
    })

    await adapter.updateMachineConfiguration('m-1', { infiniServiceSocketPath: '/run/legacy.sock' })
    expect(upsert.mock.calls[0][0].update).toMatchObject({ agentSocketPath: '/run/legacy.sock' })

    await expect(adapter.updateMachineConfiguration('m-1', { qemuPid: 1 })).rejects.toMatchObject({
      code: PrismaAdapterErrorCode.UPDATE_FAILED
    })
  })

  it('transitionVMStatus handles MACHINE_NOT_FOUND, status conflict, P2002, and P2025', async () => {
    const adapterMissing = new PrismaAdapter(makeFakePrisma({
      machine: { findUnique: async () => null }
    }))
    await expect(adapterMissing.transitionVMStatus('m-x', 'off', 'starting', 1))
      .rejects.toMatchObject({ code: PrismaAdapterErrorCode.MACHINE_NOT_FOUND })

    const adapterStatus = new PrismaAdapter(makeFakePrisma({
      machine: { findUnique: async () => fullMachineRow({ status: 'running', version: 1 }) }
    }))
    await expect(adapterStatus.transitionVMStatus('m-1', 'off', 'starting', 1))
      .rejects.toMatchObject({ code: PrismaAdapterErrorCode.UPDATE_FAILED })

    const adapterP2002 = new PrismaAdapter(makeFakePrisma({
      transaction: async () => { throw { code: 'P2002' } }
    }))
    await expect(adapterP2002.transitionVMStatus('m-1', 'off', 'starting', 1))
      .rejects.toMatchObject({ code: PrismaAdapterErrorCode.CONSTRAINT_VIOLATION })

    const adapterP2025 = new PrismaAdapter(makeFakePrisma({
      transaction: async () => { throw { code: 'P2025' } }
    }))
    await expect(adapterP2025.transitionVMStatus('m-1', 'off', 'starting', 1))
      .rejects.toMatchObject({ code: PrismaAdapterErrorCode.MACHINE_NOT_FOUND })
  })

  it('getFirewallRules sorts dept + VM rules by priority, and helper getters return expected values or throw on DB error', async () => {
    const makeRule = (id: string, priority: number) => ({
      id, name: id, description: null, action: 'ACCEPT', direction: 'IN',
      priority, protocol: 'tcp', srcPortStart: null, srcPortEnd: null,
      dstPortStart: 443, dstPortEnd: 443, srcIpAddr: null, srcIpMask: null,
      dstIpAddr: null, dstIpMask: null, connectionState: null, overridesDept: false
    })

    const prisma = makeFakePrisma({
      machine: {
        findUnique: jest.fn()
          .mockResolvedValueOnce({
            id: 'm-1',
            department: { id: 'd-1', name: 'eng', firewallRuleSet: { id: 'rs-d', name: 'd', internalName: 'd', priority: 1, isActive: true, rules: [makeRule('r2', 200)] } },
            firewallRuleSet: { id: 'rs-v', name: 'v', internalName: 'v', priority: 1, isActive: true, rules: [makeRule('r1', 50)] }
          })
          .mockResolvedValueOnce({ firewallRuleSetId: 'rs-v' })
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('db err'))
          .mockResolvedValueOnce({ internalName: 'vm-alpha' })
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('db err'))
      }
    })
    const adapter = new PrismaAdapter(prisma)

    const rules = await adapter.getFirewallRules('m-1')
    expect(rules.map(r => r.id)).toEqual(['r1', 'r2'])

    expect(await adapter.getFirewallRuleSetId('m-1')).toBe('rs-v')
    expect(await adapter.getFirewallRuleSetId('m-missing')).toBeNull()
    await expect(adapter.getFirewallRuleSetId('m-err')).rejects.toMatchObject({ code: PrismaAdapterErrorCode.QUERY_FAILED })

    expect(await adapter.getMachineDiskPath('m-1')).toContain('vm-alpha')
    expect(await adapter.getMachineDiskPath('m-missing')).toBeNull()
    await expect(adapter.getMachineInternalName('m-err')).rejects.toMatchObject({ code: PrismaAdapterErrorCode.QUERY_FAILED })
  })

  it('handles malformed cpuPinning gracefully and returns null when findMachineWithConfig finds no machine', async () => {
    const row1 = fullMachineRow({
      configuration: { ...fullConfigRow(), cpuPinning: 'not-an-object' },
      firewallRuleSet: { id: 'rs-1', name: 'vm', internalName: 'vm', priority: 1, isActive: true, rules: [] },
      department: { id: 'd-1', name: 'dept', firewallRuleSet: null }
    })
    const row2 = fullMachineRow({
      configuration: { ...fullConfigRow(), cpuPinning: { cores: ['bad'] } }
    })
    const prisma = makeFakePrisma({
      machine: {
        findUnique: jest.fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(row1)
          .mockResolvedValueOnce(row2)
          .mockRejectedValueOnce(new Error('db down'))
      }
    })
    const adapter = new PrismaAdapter(prisma)
    expect(await adapter.findMachineWithConfig('m-none')).toBeNull()
    const c1 = await adapter.findMachineWithConfig('m-1')
    expect(c1?.configuration?.cpuPinning).toBeNull()
    expect(c1?.firewallRuleSet?.id).toBe('rs-1')
    expect(c1?.department?.id).toBe('d-1')
    const c2 = await adapter.findMachineWithConfig('m-2')
    expect(c2?.configuration?.cpuPinning).toBeNull()
    await expect(adapter.findMachineWithConfig('m-err')).rejects.toMatchObject({ code: PrismaAdapterErrorCode.QUERY_FAILED })
  })

  it('findMachinesByStatuses wraps DB error and findMachineByInternalName nulls foreign moving VM config', async () => {
    const prisma = makeFakePrisma({
      machine: {
        findMany: jest.fn().mockRejectedValueOnce(new Error('fail')),
        findFirst: jest.fn().mockResolvedValueOnce({
          id: 'm-foreign',
          status: 'moving',
          nodeId: 'node-B',
          internalName: 'vm-moving',
          configuration: { qemuPid: 999, tapDeviceName: 'vnet-x', qmpSocketPath: '/run/x.sock' }
        })
      }
    })
    const adapter = new PrismaAdapter(prisma, 'node-A')
    await expect(adapter.findMachinesByStatuses(['starting'])).rejects.toMatchObject({ code: PrismaAdapterErrorCode.QUERY_FAILED })

    const rec = await adapter.findMachineByInternalName('vm-moving')
    expect(rec?.status).toBe('moving')
    expect(rec?.MachineConfiguration).toBeNull()
  })
})
