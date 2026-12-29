import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { BackupScheduleService } from '../src/backup/BackupScheduleService'
import { ScheduleAdapter, ScheduledJob } from '../src/backup/BackupScheduler'
import { BackupService } from '../src/backup/BackupService'
import {
  BackupCompression,
  BackupError,
  BackupErrorCode,
  BackupType
} from '../src/types/backup.types'

function makeFakeAdapter () {
  const handles: Array<{ expr: string; fn: () => void; stopped: boolean; started: boolean }> = []
  const adapter: ScheduleAdapter & {
    handles: typeof handles
    shouldThrowOnSchedule?: boolean
  } = {
    handles,
    shouldThrowOnSchedule: false,
    schedule (cronExpression: string, callback: () => void): ScheduledJob {
      if (adapter.shouldThrowOnSchedule) {
        throw new Error(`Invalid cron in adapter: ${cronExpression}`)
      }
      const record = { expr: cronExpression, fn: callback, stopped: false, started: true }
      handles.push(record)
      return {
        stop: () => { record.stopped = true; record.started = false },
        getNextRunDate: () => undefined
      }
    }
  }
  return adapter
}

function makeMockBackupService (): BackupService {
  return {
    createBackup: jest.fn(),
    listBackups: jest.fn().mockResolvedValue([]),
    deleteBackup: jest.fn().mockResolvedValue(undefined)
  } as unknown as BackupService
}

describe('BackupScheduleService', () => {
  let tmpDir: string
  let backupService: BackupService
  let adapter: ReturnType<typeof makeFakeAdapter>
  let service: BackupScheduleService

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-sched-svc-'))
    backupService = makeMockBackupService()
    adapter = makeFakeAdapter()
    service = new BackupScheduleService(backupService, adapter, {
      backupRootDir: tmpDir,
      diskPathResolver: async (vmId) => [`/disks/${vmId}.hdi`]
    })
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  describe('createSchedule & validation', () => {
    it('creates, persists, registers cron job, and emits schedule:created', async () => {
      const createdEvents: unknown[] = []
      const persistedEvents: number[] = []
      service.on('schedule:created', (s) => createdEvents.push(s))
      service.on('persisted', (n) => persistedEvents.push(n))

      const created = await service.createSchedule({
        vmId: 'vm-1',
        diskPaths: ['/disks/vm-1.hdi'],
        type: BackupType.FULL,
        cronExpression: '0 2 * * 0',
        retentionCount: 5,
        compression: BackupCompression.GZIP,
        label: 'Weekly full'
      })

      expect(created.id).toBeTruthy()
      expect(created.vmId).toBe('vm-1')
      expect(created.enabled).toBe(true)
      expect(created.retentionCount).toBe(5)
      expect(created.destinationDir).toBe(path.join(tmpDir, 'vm-1'))
      expect(service.scheduleCount).toBe(1)
      expect(service.activeJobCount).toBe(1)
      expect(createdEvents).toHaveLength(1)
      expect(persistedEvents).toEqual([1])

      // Verify persisted JSON on disk
      const raw = JSON.parse(await fs.readFile(path.join(tmpDir, 'schedules.json'), 'utf-8'))
      expect(raw.version).toBe(1)
      expect(raw.schedules).toHaveLength(1)
      expect(raw.schedules[0].id).toBe(created.id)
    })

    it('creates a disabled schedule without starting a cron job', async () => {
      const created = await service.createSchedule({
        vmId: 'vm-disabled',
        type: BackupType.INCREMENTAL,
        cronExpression: '30 3 * * *',
        enabled: false
      })

      expect(created.enabled).toBe(false)
      expect(service.scheduleCount).toBe(1)
      expect(service.activeJobCount).toBe(0)
    })

    it('rejects empty vmId, empty/malformed cronExpression, invalid type, and negative retentionCount', async () => {
      await expect(service.createSchedule({
        vmId: '   ',
        type: BackupType.FULL,
        cronExpression: '0 2 * * *'
      })).rejects.toMatchObject({ code: BackupErrorCode.INVALID_CONFIG })

      await expect(service.createSchedule({
        vmId: 'vm-1',
        type: BackupType.FULL,
        cronExpression: ''
      })).rejects.toMatchObject({ code: BackupErrorCode.INVALID_CONFIG })

      await expect(service.createSchedule({
        vmId: 'vm-1',
        type: BackupType.FULL,
        cronExpression: '0 2 * *' // only 4 fields
      })).rejects.toMatchObject({ code: BackupErrorCode.INVALID_CONFIG })

      await expect(service.createSchedule({
        vmId: 'vm-1',
        type: 'BOGUS' as BackupType,
        cronExpression: '0 2 * * *'
      })).rejects.toMatchObject({ code: BackupErrorCode.INVALID_CONFIG })

      await expect(service.createSchedule({
        vmId: 'vm-1',
        type: BackupType.FULL,
        cronExpression: '0 2 * * *',
        retentionCount: -1
      })).rejects.toMatchObject({ code: BackupErrorCode.INVALID_CONFIG })
    })
  })

  describe('getSchedule, listSchedules, updateSchedule, deleteSchedule', () => {
    it('returns defensive copies from getSchedule and listSchedules (all and filtered by vmId)', async () => {
      const s1 = await service.createSchedule({
        vmId: 'vm-a',
        type: BackupType.FULL,
        cronExpression: '0 1 * * *'
      })
      const s2 = await service.createSchedule({
        vmId: 'vm-b',
        type: BackupType.INCREMENTAL,
        cronExpression: '0 2 * * *'
      })

      const fetched = await service.getSchedule(s1.id)
      expect(fetched?.vmId).toBe('vm-a')
      // Mutating copy must not affect internal cache
      fetched!.label = 'mutated'
      expect((await service.getSchedule(s1.id))?.label).toBeUndefined()
      expect(await service.getSchedule('missing-id')).toBeUndefined()

      const all = await service.listSchedules()
      expect(all.map(s => s.id).sort()).toEqual([s1.id, s2.id].sort())

      const filtered = await service.listSchedules('vm-b')
      expect(filtered).toHaveLength(1)
      expect(filtered[0].id).toBe(s2.id)
    })

    it('updates schedule fields, validates changed cronExpression, and persists', async () => {
      const updatedEvents: unknown[] = []
      service.on('schedule:updated', (s) => updatedEvents.push(s))

      const created = await service.createSchedule({
        vmId: 'vm-1',
        type: BackupType.FULL,
        cronExpression: '0 1 * * *'
      })

      const updated = await service.updateSchedule(created.id, {
        type: BackupType.INCREMENTAL,
        cronExpression: '15 4 * * 1',
        retentionCount: 14,
        destinationDir: path.join(tmpDir, 'custom'),
        compression: BackupCompression.NONE,
        enabled: false,
        label: 'Updated label'
      })

      expect(updated.type).toBe(BackupType.INCREMENTAL)
      expect(updated.cronExpression).toBe('15 4 * * 1')
      expect(updated.retentionCount).toBe(14)
      expect(updated.destinationDir).toBe(path.join(tmpDir, 'custom'))
      expect(updated.compression).toBe(BackupCompression.NONE)
      expect(updated.enabled).toBe(false)
      expect(updated.label).toBe('Updated label')
      expect(service.activeJobCount).toBe(0)
      expect(updatedEvents).toHaveLength(1)

      await expect(service.updateSchedule(created.id, { cronExpression: 'bad' }))
        .rejects.toMatchObject({ code: BackupErrorCode.INVALID_CONFIG })

      await expect(service.updateSchedule('nonexistent', { label: 'x' }))
        .rejects.toMatchObject({ code: BackupErrorCode.BACKUP_NOT_FOUND })
    })

    it('enables and disables schedules idempotently', async () => {
      const created = await service.createSchedule({
        vmId: 'vm-1',
        type: BackupType.FULL,
        cronExpression: '0 1 * * *',
        enabled: true
      })

      // Already enabled -> idempotent, no extra update
      const stillEnabled = await service.enableSchedule(created.id)
      expect(stillEnabled.enabled).toBe(true)
      expect(service.activeJobCount).toBe(1)

      // Disable -> stops job
      const disabled = await service.disableSchedule(created.id)
      expect(disabled.enabled).toBe(false)
      expect(service.activeJobCount).toBe(0)

      // Already disabled -> idempotent
      const stillDisabled = await service.disableSchedule(created.id)
      expect(stillDisabled.enabled).toBe(false)

      // Re-enable -> starts job
      const reEnabled = await service.enableSchedule(created.id)
      expect(reEnabled.enabled).toBe(true)
      expect(service.activeJobCount).toBe(1)
    })

    it('deletes a schedule, stops its job, persists, and emits schedule:deleted', async () => {
      const deletedIds: string[] = []
      service.on('schedule:deleted', (id) => deletedIds.push(id))

      const created = await service.createSchedule({
        vmId: 'vm-1',
        type: BackupType.FULL,
        cronExpression: '0 1 * * *'
      })

      await service.deleteSchedule(created.id)

      expect(service.scheduleCount).toBe(0)
      expect(service.activeJobCount).toBe(0)
      expect(deletedIds).toEqual([created.id])
      expect(await service.getSchedule(created.id)).toBeUndefined()

      await expect(service.deleteSchedule(created.id))
        .rejects.toMatchObject({ code: BackupErrorCode.BACKUP_NOT_FOUND })
    })
  })

  describe('start() / stop() & disk persistence / fail-closed quarantine', () => {
    it('starts fresh when schedules.json does not exist', async () => {
      const loaded: number[] = []
      service.on('loaded', (n) => loaded.push(n))

      await service.start()
      expect(loaded).toEqual([0])
      expect(service.scheduleCount).toBe(0)
    })

    it('reloads persisted schedules across service restart and stops all jobs on stop()', async () => {
      await service.createSchedule({
        vmId: 'vm-1',
        type: BackupType.FULL,
        cronExpression: '0 2 * * *',
        enabled: true
      })
      await service.createSchedule({
        vmId: 'vm-2',
        type: BackupType.INCREMENTAL,
        cronExpression: '0 3 * * *',
        enabled: false
      })
      await service.stop()
      expect(service.activeJobCount).toBe(0)

      // New service instance reading from same tmpDir
      const adapter2 = makeFakeAdapter()
      const service2 = new BackupScheduleService(backupService, adapter2, {
        backupRootDir: tmpDir
      })
      const loaded: number[] = []
      service2.on('loaded', (n) => loaded.push(n))

      await service2.start()
      expect(loaded).toEqual([2])
      expect(service2.scheduleCount).toBe(2)
      expect(service2.activeJobCount).toBe(1)
    })

    it('quarantines corrupt JSON schedules.json and fails closed', async () => {
      const storePath = path.join(tmpDir, 'schedules.json')
      await fs.writeFile(storePath, '{not valid json', 'utf-8')

      await expect(service.start()).rejects.toMatchObject({
        name: 'BackupError',
        code: BackupErrorCode.INVALID_CONFIG
      })

      // Corrupt file moved to .corrupt
      const quarantined = await fs.readFile(`${storePath}.corrupt`, 'utf-8')
      expect(quarantined).toBe('{not valid json')
    })

    it('quarantines unsupported store schema version and fails closed', async () => {
      const storePath = path.join(tmpDir, 'schedules.json')
      await fs.writeFile(storePath, JSON.stringify({ version: 99, schedules: [] }), 'utf-8')

      await expect(service.start()).rejects.toMatchObject({ code: BackupErrorCode.INVALID_CONFIG })
      const exists = await fs.access(`${storePath}.corrupt`).then(() => true, () => false)
      expect(exists).toBe(true)
    })

    it('tolerates per-schedule registration error on reload without crashing loadFromDisk', async () => {
      const storePath = path.join(tmpDir, 'schedules.json')
      await fs.writeFile(storePath, JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        schedules: [{
          id: 'sched-bad',
          vmId: 'vm-1',
          type: BackupType.FULL,
          cronExpression: '0 2 * * *',
          retentionCount: 3,
          destinationDir: tmpDir,
          compression: BackupCompression.GZIP,
          enabled: true
        }]
      }), 'utf-8')

      adapter.shouldThrowOnSchedule = true
      await service.start()
      expect(service.scheduleCount).toBe(1)
      expect(service.activeJobCount).toBe(0)
    })
  })
})
