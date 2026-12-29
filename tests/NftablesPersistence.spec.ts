const execMock = jest.fn()
jest.mock('@utils/commandExecutor', () => ({
  CommandExecutor: jest.fn().mockImplementation(() => ({ execute: execMock }))
}))

import { promises as fs } from 'fs'
import * as os from 'os'
import * as path from 'path'
import { NftablesPersistence } from '../src/network/NftablesPersistence'

const VALID_RULESET = `table bridge infinization {
\tchain forward {
\t\ttype filter hook forward priority 0; policy accept;
\t}
}
`

describe('NftablesPersistence', () => {
  let tmpDir: string
  let persistence: NftablesPersistence

  beforeEach(async () => {
    execMock.mockReset()
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nft-persist-test-'))
    persistence = new NftablesPersistence({
      persistenceDir: tmpDir,
      createBackup: true,
      useLocking: true
    })
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  describe('exportToDisk', () => {
    it('exports current ruleset atomically, creates .bak on second export, and releases lock', async () => {
      execMock.mockResolvedValue(VALID_RULESET)

      const first = await persistence.exportToDisk()
      expect(first.success).toBe(true)
      expect(first.filePath).toBe(path.join(tmpDir, 'infinization.nft'))

      const mainContent = await fs.readFile(first.filePath, 'utf-8')
      expect(mainContent).toContain('add table bridge infinization')
      expect(mainContent).toContain('flush table bridge infinization')
      expect(mainContent).toContain('chain forward')

      // Lock file must be cleaned up
      await expect(fs.access(path.join(tmpDir, '.lock'))).rejects.toThrow()

      // Second export creates .bak
      execMock.mockResolvedValue(VALID_RULESET + '# second\n')
      const second = await persistence.exportToDisk()
      expect(second.success).toBe(true)
      const bakContent = await fs.readFile(`${first.filePath}.bak`, 'utf-8')
      expect(bakContent).toBe(mainContent)
    })

    it('returns success with note when infinization table does not exist in kernel', async () => {
      execMock.mockRejectedValue(new Error('Error: No such file or directory'))
      const res = await persistence.exportToDisk()
      expect(res.success).toBe(true)
      expect(res.error).toMatch(/No infinization table/)
    })

    it('returns failure result when nft list table fails with unexpected error', async () => {
      execMock.mockRejectedValue(new Error('Operation not permitted'))
      const res = await persistence.exportToDisk()
      expect(res.success).toBe(false)
      expect(res.error).toMatch(/Operation not permitted/)
    })

    it('clears a stale lock file (>5 min old) and completes export', async () => {
      const lockFile = path.join(tmpDir, '.lock')
      await fs.writeFile(lockFile, '99999\n0\n')
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000)
      await fs.utimes(lockFile, tenMinutesAgo, tenMinutesAgo)

      execMock.mockResolvedValue(VALID_RULESET)
      const res = await persistence.exportToDisk()
      expect(res.success).toBe(true)
    })

    it('retries when lock is briefly held and succeeds once released', async () => {
      const lockFile = path.join(tmpDir, '.lock')
      await fs.writeFile(lockFile, `${process.pid}\n${Date.now()}\n`)
      setTimeout(() => { void fs.unlink(lockFile).catch(() => {}) }, 80)

      execMock.mockResolvedValue(VALID_RULESET)
      const res = await persistence.exportToDisk()
      expect(res.success).toBe(true)
    })
  })

  describe('restoreFromDisk & hasPersistenceFile', () => {
    it('returns rulesLoaded=false when no persistence file exists', async () => {
      expect(await persistence.hasPersistenceFile()).toBe(false)
      const res = await persistence.restoreFromDisk()
      expect(res.success).toBe(true)
      expect(res.rulesLoaded).toBe(false)
    })

    it('rejects invalid or empty ruleset format without invoking nft -f', async () => {
      const mainFile = path.join(tmpDir, 'infinization.nft')
      await fs.writeFile(mainFile, '   \n', 'utf-8')
      expect(await persistence.hasPersistenceFile()).toBe(false)

      await fs.writeFile(mainFile, 'table bridge infinization { }', 'utf-8') // missing chain forward
      expect(await persistence.hasPersistenceFile()).toBe(false)

      const res = await persistence.restoreFromDisk()
      expect(res.success).toBe(false)
      expect(res.rulesLoaded).toBe(false)
      expect(res.error).toMatch(/Invalid ruleset format/)
      expect(execMock).not.toHaveBeenCalled()
    })

    it('loads valid ruleset with nft -f and reports failure if nft errors', async () => {
      const mainFile = path.join(tmpDir, 'infinization.nft')
      await fs.writeFile(mainFile, VALID_RULESET, 'utf-8')
      expect(await persistence.hasPersistenceFile()).toBe(true)

      execMock.mockResolvedValueOnce('')
      const ok = await persistence.restoreFromDisk()
      expect(ok.success).toBe(true)
      expect(ok.rulesLoaded).toBe(true)
      expect(execMock).toHaveBeenCalledWith('nft', ['-f', mainFile])

      execMock.mockRejectedValueOnce(new Error('syntax error'))
      const fail = await persistence.restoreFromDisk()
      expect(fail.success).toBe(false)
      expect(fail.rulesLoaded).toBe(false)
      expect(fail.error).toMatch(/syntax error/)
    })
  })

  describe('rollbackToBackup, removePersistenceFile, getStatus', () => {
    it('fails rollback cleanly when backup is missing or malformed, and restores valid backup', async () => {
      const noBak = await persistence.rollbackToBackup()
      expect(noBak.success).toBe(false)
      expect(noBak.error).toMatch(/No backup file/)

      const bakFile = path.join(tmpDir, 'infinization.nft.bak')
      await fs.writeFile(bakFile, 'garbage', 'utf-8')
      const badBak = await persistence.rollbackToBackup()
      expect(badBak.success).toBe(false)
      expect(badBak.error).toMatch(/Invalid ruleset format/)

      await fs.writeFile(bakFile, VALID_RULESET, 'utf-8')
      execMock.mockResolvedValueOnce('')
      const ok = await persistence.rollbackToBackup()
      expect(ok.success).toBe(true)
      expect(ok.rulesLoaded).toBe(true)
      expect(execMock).toHaveBeenCalledWith('nft', ['-f', bakFile])
      expect(await fs.readFile(path.join(tmpDir, 'infinization.nft'), 'utf-8')).toBe(VALID_RULESET)

      execMock.mockRejectedValueOnce(new Error('nft failed'))
      const fail = await persistence.rollbackToBackup()
      expect(fail.success).toBe(false)
    })

    it('reports accurate status and removes both main and backup files', async () => {
      const mainFile = path.join(tmpDir, 'infinization.nft')
      const bakFile = path.join(tmpDir, 'infinization.nft.bak')
      await fs.writeFile(mainFile, VALID_RULESET, 'utf-8')
      await fs.writeFile(bakFile, VALID_RULESET, 'utf-8')

      execMock.mockResolvedValueOnce(VALID_RULESET)
      const status = await persistence.getStatus()
      expect(status.persistenceDir).toBe(tmpDir)
      expect(status.mainFileExists).toBe(true)
      expect(status.backupFileExists).toBe(true)
      expect(status.mainFileModified?.getTime()).toBeGreaterThan(0)
      expect(status.tableExists).toBe(true)

      execMock.mockRejectedValueOnce(new Error('no table'))
      const removed = await persistence.removePersistenceFile()
      expect(removed).toBe(true)
      const statusAfter = await persistence.getStatus()
      expect(statusAfter.mainFileExists).toBe(false)
      expect(statusAfter.backupFileExists).toBe(false)
      expect(statusAfter.tableExists).toBe(false)
    })

    it('works with locking and backup disabled', async () => {
      const noLock = new NftablesPersistence({
        persistenceDir: tmpDir,
        createBackup: false,
        useLocking: false
      })
      execMock.mockResolvedValue(VALID_RULESET)
      expect((await noLock.exportToDisk()).success).toBe(true)
      expect((await noLock.exportToDisk()).success).toBe(true)
      await expect(fs.access(path.join(tmpDir, 'infinization.nft.bak'))).rejects.toThrow()
    })
  })
})
