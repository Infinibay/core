import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { HealthMonitor } from '../src/sync/HealthMonitor'
import { TapDeviceManager } from '../src/network/TapDeviceManager'
import { NftablesService } from '../src/network/NftablesService'
import { CgroupsManager } from '../src/system/CgroupsManager'
import { DatabaseAdapter, CleanupAlertEvent, CrashEvent } from '../src/types/sync.types'
import { PrismaAdapterError, PrismaAdapterErrorCode } from '../src/types/db.types'
import { KeyedMutex } from '../src/utils/KeyedMutex'
import * as processIdentity from '../src/utils/processIdentity'

function makeDb (overrides: Partial<DatabaseAdapter> = {}): jest.Mocked<DatabaseAdapter> {
  return {
    findMachine: jest.fn().mockResolvedValue(null),
    findMachineWithConfig: jest.fn().mockResolvedValue(null),
    updateMachineStatus: jest.fn().mockResolvedValue(undefined),
    findRunningVMs: jest.fn().mockResolvedValue([]),
    findMachinesByStatuses: jest.fn().mockResolvedValue([]),
    findMachineByInternalName: jest.fn().mockResolvedValue(null),
    clearMachineConfiguration: jest.fn().mockResolvedValue(undefined),
    clearVolatileMachineConfiguration: jest.fn().mockResolvedValue(undefined),
    ...overrides
  } as unknown as jest.Mocked<DatabaseAdapter>
}

describe('HealthMonitor — lifecycle, crash detection, orphan reaping & cleanup orchestration', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-full-test-'))
    jest.spyOn(TapDeviceManager.prototype, 'detachFromBridge').mockResolvedValue(undefined)
    jest.spyOn(NftablesService.prototype, 'detachJumpRules').mockResolvedValue(undefined)
    jest.spyOn(CgroupsManager.prototype, 'cleanupEmptyScopes').mockResolvedValue(0)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('starts, emits check-complete, avoids duplicate starts, and stops cleanly', async () => {
    const db = makeDb()
    const monitor = new HealthMonitor(db, { checkIntervalMs: 60_000, pidfileDir: tmpDir })
    const checks: unknown[] = []
    monitor.on('check-complete', (s) => checks.push(s))

    expect(monitor.isMonitoring()).toBe(false)
    await monitor.start()
    expect(monitor.isMonitoring()).toBe(true)
    expect(checks).toHaveLength(1)

    // Double start is a no-op
    await monitor.start()
    expect(checks).toHaveLength(1)

    await monitor.stop()
    expect(monitor.isMonitoring()).toBe(false)
    // Double stop is a no-op
    await monitor.stop()
  })

  it('does not arm interval if stop() is called while initial runCheck() is awaiting', async () => {
    let releaseFind!: () => void
    const db = makeDb({
      findRunningVMs: jest.fn().mockImplementation(() => new Promise((resolve) => {
        releaseFind = () => resolve([])
      }))
    })
    const monitor = new HealthMonitor(db, { checkIntervalMs: 50, pidfileDir: tmpDir })
    const startPromise = monitor.start()
    await monitor.stop()
    releaseFind()
    await startPromise
    expect(monitor.isMonitoring()).toBe(false)
  })

  it('checkAllVMs handles no-PID, alive, unknown-identity, dead/recycled-PID crash with full cleanup, and DB error', async () => {
    const qmpSock = path.join(tmpDir, 'vm-dead.sock')
    const qgaSock = path.join(tmpDir, 'vm-dead.qga')
    const agentSock = path.join(tmpDir, 'vm-dead.agent')
    const deadPidFile = path.join(tmpDir, 'vm-dead.pid')
    fs.writeFileSync(qmpSock, '')
    fs.writeFileSync(qgaSock, '')
    fs.writeFileSync(agentSock, '')
    fs.writeFileSync(deadPidFile, '999999\n')

    const db = makeDb({
      findRunningVMs: jest.fn().mockResolvedValue([
        { id: 'vm-nopid', status: 'running', internalName: 'vm-nopid', MachineConfiguration: { qemuPid: null, tapDeviceName: null, qmpSocketPath: null } },
        { id: 'vm-alive', status: 'running', internalName: 'vm-alive', MachineConfiguration: { qemuPid: 101, tapDeviceName: 'vnet-1', qmpSocketPath: null } },
        { id: 'vm-unk', status: 'running', internalName: 'vm-unk', MachineConfiguration: { qemuPid: 102, tapDeviceName: 'vnet-2', qmpSocketPath: null } },
        {
          id: 'vm-dead',
          status: 'running',
          internalName: 'vm-dead',
          MachineConfiguration: {
            qemuPid: 999999,
            tapDeviceName: 'vnet-dead',
            qmpSocketPath: qmpSock,
            guestAgentSocketPath: qgaSock,
            agentSocketPath: agentSock
          }
        }
      ])
    })

    jest.spyOn(processIdentity, 'isProcessAlive').mockImplementation((pid) => pid === 101 || pid === 102)
    jest.spyOn(processIdentity, 'pidIdentityState').mockImplementation((pid) => (pid === 101 ? 'match' : 'unknown'))

    const onCrashDetected = jest.fn().mockResolvedValue(undefined)
    const crashes: CrashEvent[] = []
    const monitor = new HealthMonitor(db, {
      pidfileDir: tmpDir,
      enableCleanup: true,
      onCrashDetected,
      vmLock: new KeyedMutex()
    })
    monitor.on('crash', (e) => crashes.push(e))

    expect(monitor.checkVM('vm-alive', 101)).toBe(true)
    const summary = await monitor.checkAllVMs()

    expect(summary.totalChecked).toBe(4)
    expect(summary.alive).toBe(3)
    expect(summary.crashed).toBe(1)
    expect(onCrashDetected).toHaveBeenCalledWith('vm-dead')
    expect(crashes).toHaveLength(1)
    expect(crashes[0].cleanupPerformed).toBe(true)
    expect(db.updateMachineStatus).toHaveBeenCalledWith('vm-dead', 'off', { onlyIfNotIn: ['error'] })
    expect(db.clearVolatileMachineConfiguration).toHaveBeenCalledWith('vm-dead')
    expect(fs.existsSync(qmpSock)).toBe(false)
    expect(fs.existsSync(qgaSock)).toBe(false)
    expect(fs.existsSync(agentSock)).toBe(false)
    expect(fs.existsSync(deadPidFile)).toBe(false)

    // DB error during findRunningVMs emits error event cleanly
    db.findRunningVMs.mockRejectedValueOnce(new Error('db unreachable'))
    const errSummary = await monitor.checkAllVMs()
    expect(errSummary.totalChecked).toBe(0)
  })

  it('checkOrphanProcesses handles invalid/dead pidfiles, DB outages (fail-closed), moving/transient VMs, grace period, PID mismatch, and true orphans', async () => {
    const oldTime = new Date(Date.now() - 60_000)
    const writePid = (name: string, content: string, backdate = true) => {
      const p = path.join(tmpDir, `${name}.pid`)
      fs.writeFileSync(p, content)
      if (backdate) fs.utimesSync(p, oldTime, oldTime)
      return p
    }

    const badPid = writePid('vm-bad', 'not-a-number')
    const deadPid = writePid('vm-stale', '200')
    writePid('vm-db-err', '201')
    const noDbPid = writePid('vm-deleted', '202')
    writePid('vm-moving', '203')
    writePid('vm-starting', '204')
    writePid('vm-fresh', '205', false) // fresh <15s grace window
    const mismatchPid = writePid('vm-mismatch', '206')
    const offOrphanPid = writePid('vm-off-orphan', '207')

    jest.spyOn(processIdentity, 'isProcessAlive').mockImplementation((pid) => pid !== 200)
    jest.spyOn(processIdentity, 'forceKillProcess').mockResolvedValue({
      skipped: false,
      confirmedGone: true
    } as any)

    const db = makeDb({
      findMachineByInternalName: jest.fn().mockImplementation(async (name: string) => {
        if (name === 'vm-db-err') throw new PrismaAdapterError('db blip', PrismaAdapterErrorCode.QUERY_FAILED)
        if (name === 'vm-deleted') return null
        if (name === 'vm-moving') return { id: 'id-mov', status: 'moving', internalName: name, MachineConfiguration: null }
        if (name === 'vm-starting') return { id: 'id-st', status: 'starting', internalName: name, MachineConfiguration: null }
        if (name === 'vm-fresh') return { id: 'id-fr', status: 'off', internalName: name, MachineConfiguration: null }
        if (name === 'vm-mismatch') return { id: 'id-mm', status: 'running', internalName: name, MachineConfiguration: { qemuPid: 999, tapDeviceName: null, qmpSocketPath: null } }
        if (name === 'vm-off-orphan') return { id: 'id-off', status: 'off', internalName: name, MachineConfiguration: { qemuPid: 207, tapDeviceName: 'vnet-off', qmpSocketPath: null } }
        return null
      })
    })

    const monitor = new HealthMonitor(db, { pidfileDir: tmpDir })
    const orphans = await monitor.checkOrphanProcesses()

    // Invalid and dead pidfiles removed
    expect(fs.existsSync(badPid)).toBe(false)
    expect(fs.existsSync(deadPid)).toBe(false)
    // Deleted, PID-mismatch, and old-off-orphan were killed
    expect(orphans.map(o => o.pid).sort()).toEqual([202, 206, 207])
    expect(fs.existsSync(noDbPid)).toBe(false)
    expect(fs.existsSync(mismatchPid)).toBe(false)
    expect(fs.existsSync(offOrphanPid)).toBe(false)
    // DB-error, moving, starting, and fresh-grace pidfiles untouched
    expect(fs.existsSync(path.join(tmpDir, 'vm-db-err.pid'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'vm-moving.pid'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'vm-starting.pid'))).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'vm-fresh.pid'))).toBe(true)
  })

  it('retryCleanup skips DB clear and emits cleanup-alert when an upstream resource fails retries', async () => {
    // Speed up CleanupOrchestrator sleep via prototype spy or fake timers? Use fast mock!
    jest.spyOn(NftablesService.prototype, 'detachJumpRules').mockRejectedValue(new Error('nft locked'))
    // Speed up backoff by mocking global setTimeout for short sleeps in this test
    const origSetTimeout = global.setTimeout
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: (...a: any[]) => void) => origSetTimeout(fn, 1)) as any)

    const db = makeDb()
    const alerts: CleanupAlertEvent[] = []
    const onCleanupAlert = jest.fn().mockRejectedValue(new Error('webhook down'))
    const monitor = new HealthMonitor(db, { pidfileDir: tmpDir, onCleanupAlert })
    monitor.on('cleanup-alert', (a) => alerts.push(a))

    const res = await monitor.retryCleanup('vm-fail', {
      qemuPid: 123,
      tapDeviceName: 'vnet-1',
      qmpSocketPath: null,
      guestAgentSocketPath: null,
      agentSocketPath: null
    })

    expect(res.failedCleanups).toBeGreaterThanOrEqual(2) // firewall + skipped DB
    expect(db.clearVolatileMachineConfiguration).not.toHaveBeenCalled()
    expect(alerts).toHaveLength(1)
    expect(onCleanupAlert).toHaveBeenCalledTimes(1)
  })
})
