/**
 * StateSync tests:
 *  - ARCH-01 canonical 13-state QMP -> DB status mapping
 *  - syncState(), updateStatusDirect(), getVMStatus(), getVMPid(), getVMInfo(), clearVolatileMachineConfiguration()
 */
import { StateSync } from '../src/sync/StateSync'
import { QMPVMStatus } from '../src/types/qmp.types'
import { DatabaseAdapter, SyncErrorCode } from '../src/types/sync.types'
import type { VMControlClient } from '../src/core/HypervisorBackend'

function makeDb (): jest.Mocked<DatabaseAdapter> {
  return {
    findMachine: jest.fn(),
    findMachineWithConfig: jest.fn(),
    updateMachineStatus: jest.fn(),
    findRunningVMs: jest.fn().mockResolvedValue([]),
    findMachinesByStatuses: jest.fn().mockResolvedValue([]),
    findMachineByInternalName: jest.fn().mockResolvedValue(null),
    clearMachineConfiguration: jest.fn(),
    clearVolatileMachineConfiguration: jest.fn()
  } as unknown as jest.Mocked<DatabaseAdapter>
}

describe('ARCH-01 — StateSync.mapQMPStatusToDBStatus canonical mapping', () => {
  let stateSync: StateSync

  beforeEach(() => {
    stateSync = new StateSync(makeDb())
  })

  const EXPECTED_MAPPING: Array<[QMPVMStatus, string]> = [
    ['running', 'running'],
    ['paused', 'suspended'],
    ['shutdown', 'off'],
    ['inmigrate', 'starting'],
    ['postmigrate', 'suspended'],
    ['prelaunch', 'starting'],
    ['finish-migrate', 'suspended'],
    ['restore-vm', 'starting'],
    ['suspended', 'suspended'],
    ['watchdog', 'error'],
    ['guest-panicked', 'error'],
    ['io-error', 'error'],
    ['colo', 'running']
  ]

  it.each(EXPECTED_MAPPING)(
    'maps QMP status "%s" → DB status "%s"',
    (qmpStatus, expectedDbStatus) => {
      expect(stateSync.mapQMPStatusToDBStatus(qmpStatus)).toBe(expectedDbStatus)
    }
  )

  it('maps ALL 13 known QMP run-states (exhaustiveness guard)', () => {
    const allKnownStatuses: QMPVMStatus[] = [
      'running', 'paused', 'shutdown', 'inmigrate', 'postmigrate',
      'prelaunch', 'finish-migrate', 'restore-vm', 'suspended',
      'watchdog', 'guest-panicked', 'io-error', 'colo'
    ]
    for (const status of allKnownStatuses) {
      const result = stateSync.mapQMPStatusToDBStatus(status)
      expect(result).toBeDefined()
      expect(typeof result).toBe('string')
      expect(result.length).toBeGreaterThan(0)
    }
    expect(allKnownStatuses).toHaveLength(13)
  })

  it('falls back to "error" for an unknown/unrecognised QMP status', () => {
    expect(stateSync.mapQMPStatusToDBStatus('totally-unknown-state' as QMPVMStatus)).toBe('error')
    expect(stateSync.mapQMPStatusToDBStatus('' as QMPVMStatus)).toBe('error')
  })

  it('guest-panicked maps to "error" (NOT "off") — the ARCH-01 bug', () => {
    expect(stateSync.mapQMPStatusToDBStatus('guest-panicked')).toBe('error')
    expect(stateSync.mapQMPStatusToDBStatus('guest-panicked')).not.toBe('off')
  })
})

describe('StateSync — syncState, updateStatusDirect, and DB helpers', () => {
  let db: jest.Mocked<DatabaseAdapter>
  let stateSync: StateSync
  let qmp: { isConnected: jest.Mock; queryStatus: jest.Mock }

  beforeEach(() => {
    db = makeDb()
    stateSync = new StateSync(db)
    qmp = {
      isConnected: jest.fn().mockReturnValue(true),
      queryStatus: jest.fn().mockResolvedValue({ status: 'running', running: true, singlestep: false })
    }
  })

  it('syncState returns VM_NOT_FOUND when machine is absent and DB_ERROR when findMachine throws', async () => {
    db.findMachine.mockResolvedValueOnce(null)
    const missing = await stateSync.syncState('vm-1', qmp as unknown as VMControlClient)
    expect(missing.success).toBe(false)
    expect(missing.error).toBe(SyncErrorCode.VM_NOT_FOUND)

    db.findMachine.mockRejectedValueOnce(new Error('db down'))
    const err = await stateSync.syncState('vm-1', qmp as unknown as VMControlClient)
    expect(err.success).toBe(false)
    expect(err.error).toBe(SyncErrorCode.DB_ERROR)
  })

  it('syncState returns QMP_UNAVAILABLE when QMP is disconnected or queryStatus throws', async () => {
    db.findMachine.mockResolvedValue({ id: 'vm-1', status: 'running' })
    qmp.isConnected.mockReturnValueOnce(false)
    const disc = await stateSync.syncState('vm-1', qmp as unknown as VMControlClient)
    expect(disc.success).toBe(false)
    expect(disc.error).toBe(SyncErrorCode.QMP_UNAVAILABLE)

    qmp.queryStatus.mockRejectedValueOnce(new Error('timeout'))
    const fail = await stateSync.syncState('vm-1', qmp as unknown as VMControlClient)
    expect(fail.success).toBe(false)
    expect(fail.error).toBe(SyncErrorCode.QMP_UNAVAILABLE)
  })

  it('syncState skips DB update when unchanged, updates when changed, and reports DB_ERROR on update failure', async () => {
    db.findMachine.mockResolvedValue({ id: 'vm-1', status: 'running' })
    qmp.queryStatus.mockResolvedValueOnce({ status: 'running' })
    const same = await stateSync.syncState('vm-1', qmp as unknown as VMControlClient)
    expect(same.success).toBe(true)
    expect(db.updateMachineStatus).not.toHaveBeenCalled()

    qmp.queryStatus.mockResolvedValueOnce({ status: 'paused' })
    const changed = await stateSync.syncState('vm-1', qmp as unknown as VMControlClient)
    expect(changed.success).toBe(true)
    expect(changed.previousStatus).toBe('running')
    expect(changed.newStatus).toBe('suspended')
    expect(db.updateMachineStatus).toHaveBeenCalledWith('vm-1', 'suspended')

    qmp.queryStatus.mockResolvedValueOnce({ status: 'shutdown' })
    db.updateMachineStatus.mockRejectedValueOnce(new Error('write error'))
    const updFail = await stateSync.syncState('vm-1', qmp as unknown as VMControlClient)
    expect(updFail.success).toBe(false)
    expect(updFail.error).toBe(SyncErrorCode.DB_ERROR)
  })

  it('getVMStatus, getVMPid, getVMInfo, and clearVolatileMachineConfiguration delegate properly', async () => {
    db.findMachine.mockResolvedValueOnce(null)
    await expect(stateSync.getVMStatus('vm-x')).rejects.toThrow(/not found/)

    db.findMachine.mockResolvedValueOnce({ id: 'vm-1', status: 'off' })
    expect(await stateSync.getVMStatus('vm-1')).toBe('off')

    db.findMachineWithConfig.mockResolvedValueOnce({
      id: 'vm-1',
      status: 'running',
      configuration: { qemuPid: 1234, tapDeviceName: 'vnet-abc' }
    } as any)
    expect(await stateSync.getVMPid('vm-1')).toBe(1234)

    db.findMachineWithConfig.mockResolvedValueOnce(null)
    expect(await stateSync.getVMPid('vm-missing')).toBeNull()

    db.findMachineWithConfig.mockResolvedValueOnce({
      id: 'vm-1',
      status: 'running',
      configuration: { tapDeviceName: 'vnet-abc' }
    } as any)
    expect(await stateSync.getVMInfo('vm-1')).toEqual({ tapDeviceName: 'vnet-abc', hasCpuPinning: false })

    db.findMachineWithConfig.mockResolvedValueOnce(null)
    expect(await stateSync.getVMInfo('vm-missing')).toBeNull()

    await stateSync.clearVolatileMachineConfiguration('vm-1')
    expect(db.clearVolatileMachineConfiguration).toHaveBeenCalledWith('vm-1')
  })

  it('updateStatusDirect handles unchanged, changed, VM_NOT_FOUND, and DB_ERROR', async () => {
    db.findMachine.mockResolvedValueOnce({ id: 'vm-1', status: 'off' })
    const unchanged = await stateSync.updateStatusDirect('vm-1', 'off')
    expect(unchanged.success).toBe(true)
    expect(db.updateMachineStatus).not.toHaveBeenCalled()

    db.findMachine.mockResolvedValueOnce({ id: 'vm-1', status: 'running' })
    const updated = await stateSync.updateStatusDirect('vm-1', 'off')
    expect(updated.success).toBe(true)
    expect(updated.previousStatus).toBe('running')
    expect(updated.newStatus).toBe('off')

    db.findMachine.mockResolvedValueOnce(null)
    const missing = await stateSync.updateStatusDirect('vm-missing', 'off')
    expect(missing.success).toBe(false)
    expect(missing.error).toBe(SyncErrorCode.VM_NOT_FOUND)

    db.findMachine.mockRejectedValueOnce(new Error('connection reset'))
    const err = await stateSync.updateStatusDirect('vm-1', 'off')
    expect(err.success).toBe(false)
    expect(err.error).toBe(SyncErrorCode.DB_ERROR)
  })
})
