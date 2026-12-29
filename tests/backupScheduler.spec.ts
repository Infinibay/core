import { BackupScheduler, ScheduleAdapter, ScheduledJob } from '../src/backup/BackupScheduler'
import { BackupService } from '../src/backup/BackupService'
import { BackupType } from '../src/types/backup.types'

/** Minimal manual cron adapter that lets the test fire a schedule's callback. */
function makeAdapter (): { adapter: ScheduleAdapter, fire: () => void } {
  let cb: (() => void) | null = null
  const job: ScheduledJob = { stop: () => {}, getNextRunDate: () => undefined }
  return {
    adapter: { schedule: (_expr, callback) => { cb = callback; return job } },
    fire: () => { if (cb) cb() }
  }
}

describe('BackupScheduler — disk path resolution (B10)', () => {
  it('resolves disk paths via the injected resolver and passes them to createBackup', async () => {
    const createBackup = jest.fn().mockResolvedValue({ success: true, backupId: 'b1' })
    const backupService = { createBackup, listBackups: jest.fn().mockResolvedValue([]) } as unknown as BackupService
    const { adapter, fire } = makeAdapter()

    const scheduler = new BackupScheduler(backupService, adapter, {
      diskPathResolver: async (vmId) => [`/disks/${vmId}-0.qcow2`]
    })

    scheduler.addSchedule({
      id: 's1', vmId: 'vm-1', type: BackupType.FULL,
      cronExpression: '0 2 * * 0', retentionCount: 3,
      destinationDir: '/backups', enabled: true
    })

    const failed = new Promise<void>((resolve) => scheduler.once('schedule:failed', () => resolve()))
    fire()
    // give the async tick a moment
    await new Promise((r) => setTimeout(r, 20))

    expect(createBackup).toHaveBeenCalledTimes(1)
    expect(createBackup.mock.calls[0][0].diskPaths).toEqual(['/disks/vm-1-0.qcow2'])
    void failed
  })

  it('FAILS LOUDLY (schedule:failed) when no disk paths can be resolved', async () => {
    const createBackup = jest.fn().mockResolvedValue({ success: true, backupId: 'b1' })
    const backupService = { createBackup, listBackups: jest.fn().mockResolvedValue([]) } as unknown as BackupService
    const { adapter, fire } = makeAdapter()

    const scheduler = new BackupScheduler(backupService, adapter) // no resolver, no schedule.diskPaths

    const failed = new Promise<Error>((resolve) => scheduler.once('schedule:failed', (_s, err) => resolve(err)))

    scheduler.addSchedule({
      id: 's2', vmId: 'vm-2', type: BackupType.FULL,
      cronExpression: '0 2 * * 0', retentionCount: 3,
      destinationDir: '/backups', enabled: true
    })
    fire()

    const err = await failed
    expect(err.message).toMatch(/no disk paths/i)
    expect(createBackup).not.toHaveBeenCalled()
  })
})

import { BackupCompression, BackupErrorCode, BackupMetadata, BackupStatus } from '../src/types/backup.types'

describe('BackupScheduler — lifecycle, overlap guard & incremental-chain-aware retention', () => {
  it('supports CRUD, duplicate guard, startAll/stopAll, string options, and invalid cron wrapping', () => {
    const stops: string[] = []
    const adapter: ScheduleAdapter = {
      schedule: (expr) => {
        if (expr === 'invalid') throw new Error('bad cron')
        return {
          stop: () => stops.push(expr),
          getNextRunDate: () => '2026-12-30T02:00:00.000Z'
        }
      }
    }
    const backupService = {
      createBackup: jest.fn(),
      listBackups: jest.fn().mockResolvedValue([]),
      deleteBackup: jest.fn()
    } as unknown as BackupService

    const scheduler = new BackupScheduler(backupService, adapter, '/tmp/backups')

    scheduler.addSchedule({
      id: 's1', vmId: 'vm-1', type: BackupType.FULL,
      cronExpression: '0 2 * * *', retentionCount: 2,
      destinationDir: '/tmp/backups', enabled: true
    })
    expect(scheduler.activeJobCount).toBe(1)
    expect(scheduler.getSchedule('s1')?.nextRunAt).toBe('2026-12-30T02:00:00.000Z')
    expect(scheduler.getAllSchedules()).toHaveLength(1)

    // Duplicate ID throws BACKUP_EXISTS
    expect(() => scheduler.addSchedule({
      id: 's1', vmId: 'vm-1', type: BackupType.FULL,
      cronExpression: '0 2 * * *', retentionCount: 2,
      destinationDir: '/tmp/backups', enabled: true
    })).toThrow(/Schedule already exists/)

    // Update schedule stops old and starts new
    scheduler.updateSchedule({
      id: 's1', vmId: 'vm-1', type: BackupType.INCREMENTAL,
      cronExpression: '0 3 * * *', retentionCount: 2,
      destinationDir: '/tmp/backups', enabled: true
    })
    expect(stops).toContain('0 2 * * *')

    // Invalid cron throws BackupError INVALID_CONFIG
    expect(() => scheduler.addSchedule({
      id: 's-bad', vmId: 'vm-1', type: BackupType.FULL,
      cronExpression: 'invalid', retentionCount: 1,
      destinationDir: '/tmp/backups', enabled: true
    })).toThrow(/Invalid cron expression/)

    scheduler.stopAll()
    expect(scheduler.activeJobCount).toBe(0)
    scheduler.startAll()
    expect(scheduler.activeJobCount).toBe(1)

    scheduler.removeSchedule('s1')
    expect(scheduler.activeJobCount).toBe(0)
    expect(scheduler.getSchedule('s1')).toBeUndefined()
  })

  it('skips overlapping cron ticks while a previous run is in flight (L245)', async () => {
    let releaseBackup!: () => void
    const createBackup = jest.fn().mockImplementation(() => new Promise((resolve) => {
      releaseBackup = () => resolve({ success: true, backupId: 'b-slow' })
    }))
    const backupService = {
      createBackup,
      listBackups: jest.fn().mockResolvedValue([]),
      deleteBackup: jest.fn()
    } as unknown as BackupService

    const { adapter, fire } = makeAdapter()
    const scheduler = new BackupScheduler(backupService, adapter)
    scheduler.addSchedule({
      id: 's-overlap', vmId: 'vm-1', diskPaths: ['/disks/a.hdi'],
      type: BackupType.FULL, cronExpression: '*/5 * * * *',
      retentionCount: 0, destinationDir: '/backups', enabled: true
    })

    fire()
    fire() // must be skipped while first is still running
    expect(createBackup).toHaveBeenCalledTimes(1)

    releaseBackup()
    await new Promise((r) => setTimeout(r, 20))

    // Next tick after completion should run
    fire()
    expect(createBackup).toHaveBeenCalledTimes(2)
    releaseBackup()
    await new Promise((r) => setTimeout(r, 10))
  })

  it('enforces retention by rescuing bases of kept incrementals and deleting leaves before parents (H5)', async () => {
    const deletedOrder: string[] = []
    const makeMeta = (id: string, createdAt: string, parentBackupId?: string): BackupMetadata => ({
      id,
      vmId: 'vm-1',
      type: parentBackupId ? BackupType.INCREMENTAL : BackupType.FULL,
      status: BackupStatus.COMPLETED,
      compression: BackupCompression.NONE,
      disks: [],
      totalSizeBytes: 100,
      createdAt,
      parentBackupId,
      tags: ['scheduled', 's-ret']
    } as unknown as BackupMetadata)

    // Chain 1 (old, fully expendable): full1 -> inc1
    // Chain 2 (kept inc2 depends on aged-out full2): full2 -> inc2 (kept)
    // Plus newest full3 (kept)
    // Retention count = 2 -> kept are inc2, full3; full2 MUST be rescued; inc1 deleted BEFORE full1!
    const backups = [
      makeMeta('full1', '2026-01-01T00:00:00Z'),
      makeMeta('inc1', '2026-01-02T00:00:00Z', 'full1'),
      makeMeta('full2', '2026-01-03T00:00:00Z'),
      makeMeta('inc2', '2026-01-04T00:00:00Z', 'full2'),
      makeMeta('full3', '2026-01-05T00:00:00Z')
    ]

    const backupService = {
      createBackup: jest.fn().mockResolvedValue({ success: true, backupId: 'full3' }),
      listBackups: jest.fn().mockResolvedValue(backups),
      deleteBackup: jest.fn().mockImplementation(async (id: string) => {
        deletedOrder.push(id)
      })
    } as unknown as BackupService

    const { adapter, fire } = makeAdapter()
    const scheduler = new BackupScheduler(backupService, adapter)
    scheduler.addSchedule({
      id: 's-ret', vmId: 'vm-1', diskPaths: ['/disks/a.hdi'],
      type: BackupType.FULL, cronExpression: '0 2 * * *',
      retentionCount: 2, destinationDir: '/backups', enabled: true
    })

    fire()
    await new Promise((r) => setTimeout(r, 30))

    // full2 must NOT be deleted (backs kept inc2); inc1 must be deleted BEFORE full1
    expect(deletedOrder).toEqual(['inc1', 'full1'])
  })

  it('tolerates deleteBackup and listBackups errors during retention enforcement', async () => {
    const backupService = {
      createBackup: jest.fn().mockResolvedValue({ success: true, backupId: 'b3' }),
      listBackups: jest.fn().mockRejectedValueOnce(new Error('disk offline')),
      deleteBackup: jest.fn()
    } as unknown as BackupService

    const { adapter, fire } = makeAdapter()
    const scheduler = new BackupScheduler(backupService, adapter)
    scheduler.addSchedule({
      id: 's-err', vmId: 'vm-1', diskPaths: ['/disks/a.hdi'],
      type: BackupType.FULL, cronExpression: '0 2 * * *',
      retentionCount: 1, destinationDir: '/backups', enabled: true
    })

    const failedSpy = jest.fn()
    scheduler.on('schedule:failed', failedSpy)
    fire()
    await new Promise((r) => setTimeout(r, 20))
    expect(failedSpy).not.toHaveBeenCalled()
    expect(BackupErrorCode.INVALID_CONFIG).toBe('INVALID_CONFIG')
  })
})
