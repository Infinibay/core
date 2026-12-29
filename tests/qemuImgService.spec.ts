/**
 * Behavioural tests for QemuImgService — the IRREVERSIBLE disk-op surface
 * (create / resize / convert / info / check).
 *
 * These run WITHOUT a real `qemu-img` binary: CommandExecutor.execute is mocked,
 * so they exercise the fail-closed guards and error-mapping that real failures
 * trigger, on every platform and in CI. They complement (do not replace)
 * tests/backupRoundtrip.integration.spec.ts, which proves byte-level correctness
 * only where qemu-img is installed. See CODE_REVIEW_REPORT §C.4 TEST-04.
 */
import { QemuImgService } from '../src/storage/QemuImgService'
import { CommandExecutor } from '../src/utils/commandExecutor'
import { StorageError, StorageErrorCode } from '../src/types/storage.types'

/** Assert that a promise rejects with a StorageError carrying the given code. */
async function expectStorageError (p: Promise<unknown>, code: StorageErrorCode): Promise<StorageError> {
  const err = await p.then(
    () => { throw new Error('expected the operation to reject, but it resolved') },
    (e) => e
  )
  expect(err).toBeInstanceOf(StorageError)
  expect((err as StorageError).code).toBe(code)
  return err as StorageError
}

// The verbatim shape qemu-img uses when it cannot acquire the image lock (a
// running VM holds the write lock). Crucially it contains "Could not open" +
// "Failed to get" + "lock" but NEITHER "in use" NOR "locked" — the realistic
// input that catches a matcher only looking for 'in use'/'locked' (which would
// otherwise misclassify a live disk as IMAGE_NOT_FOUND). See CODE_REVIEW §C review.
const LOCK_ERR = `qemu-img: Could not open '/d.qcow2': Failed to get "write" lock\nIs another process using the image [/d.qcow2]?`

describe('QemuImgService — irreversible disk ops (behaviour, no real qemu-img)', () => {
  let execSpy: jest.SpyInstance
  let svc: QemuImgService

  beforeEach(() => {
    execSpy = jest.spyOn(CommandExecutor.prototype, 'execute')
    svc = new QemuImgService()
  })
  afterEach(() => jest.restoreAllMocks())

  describe('createImage', () => {
    it('rejects a backing-file (linked clone) on a non-qcow2 format BEFORE running qemu-img', async () => {
      execSpy.mockResolvedValue('')
      await expectStorageError(
        svc.createImage({ path: '/d.raw', sizeGB: 10, format: 'raw', backingFile: '/base.qcow2' }),
        StorageErrorCode.INVALID_FORMAT
      )
      expect(execSpy).not.toHaveBeenCalled()
    })

    it('builds a safe argv with the -- terminator for a plain qcow2 create', async () => {
      execSpy.mockResolvedValue('')
      await svc.createImage({ path: '/d.qcow2', sizeGB: 20, format: 'qcow2' })
      const args = execSpy.mock.calls[0][1] as string[]
      expect(args).toEqual(['create', '-f', 'qcow2', '--', '/d.qcow2', '20G'])
    })

    it('maps "already exists" to IMAGE_ALREADY_EXISTS', async () => {
      execSpy.mockRejectedValue(new Error("qemu-img: /d.qcow2: File exists"))
      await expectStorageError(
        svc.createImage({ path: '/d.qcow2', sizeGB: 1, format: 'qcow2' }),
        StorageErrorCode.IMAGE_ALREADY_EXISTS
      )
    })

    it('maps "Permission denied" to PERMISSION_DENIED', async () => {
      execSpy.mockRejectedValue(new Error('Permission denied'))
      await expectStorageError(
        svc.createImage({ path: '/d.qcow2', sizeGB: 1, format: 'qcow2' }),
        StorageErrorCode.PERMISSION_DENIED
      )
    })

    it('maps an unknown failure to COMMAND_FAILED', async () => {
      execSpy.mockRejectedValue(new Error('something exploded'))
      await expectStorageError(
        svc.createImage({ path: '/d.qcow2', sizeGB: 1, format: 'qcow2' }),
        StorageErrorCode.COMMAND_FAILED
      )
    })

    it('inherits backing virtualSize (not 1024M) when creating an hdi overlay with backingFile and omitted sizeGB', async () => {
      const fiftyGiB = 50 * 1024 * 1024 * 1024
      jest.spyOn(svc, 'getImageInfo').mockResolvedValueOnce({
        filename: '/base.hdi',
        format: 'hdi',
        virtualSize: fiftyGiB,
        actualSize: 10 * 1024 * 1024 * 1024
      })
      execSpy.mockResolvedValue('')

      await svc.createImage({
        path: '/delta.hdi',
        sizeGB: 0,
        format: 'hdi',
        backingFile: '/base.hdi'
      })

      expect(svc.getImageInfo).toHaveBeenCalledWith('/base.hdi')
      const [bin, args] = execSpy.mock.calls[0] as [string, string[]]
      expect(bin).toContain('hyperion')
      expect(args).toEqual(['img', 'create', '/delta.hdi', 'hdi', `${50 * 1024}M`, '/base.hdi'])
      expect(args).not.toContain('1024M')
    })
  })

  describe('resizeImage (destructive: VM must be stopped)', () => {
    it('rejects a non-positive size BEFORE running qemu-img (fail-closed guard)', async () => {
      execSpy.mockResolvedValue('')
      await expectStorageError(svc.resizeImage('/d.qcow2', 0), StorageErrorCode.INVALID_SIZE)
      await expectStorageError(svc.resizeImage('/d.qcow2', -5), StorageErrorCode.INVALID_SIZE)
      expect(execSpy).not.toHaveBeenCalled()
    })

    it('uses the -- terminator before the path', async () => {
      execSpy.mockResolvedValue('')
      await svc.resizeImage('/d.qcow2', 40)
      const args = execSpy.mock.calls[0][1] as string[]
      expect(args).toEqual(['resize', '--', '/d.qcow2', '40G'])
    })

    it('maps a REAL qemu-img lock failure to IMAGE_IN_USE (not IMAGE_NOT_FOUND) — do not resize a live disk', async () => {
      execSpy.mockRejectedValue(new Error(LOCK_ERR))
      await expectStorageError(svc.resizeImage('/d.qcow2', 40), StorageErrorCode.IMAGE_IN_USE)
    })

    it('maps a missing image to IMAGE_NOT_FOUND', async () => {
      execSpy.mockRejectedValue(new Error('Could not open /d.qcow2: No such file or directory'))
      await expectStorageError(svc.resizeImage('/d.qcow2', 40), StorageErrorCode.IMAGE_NOT_FOUND)
    })
  })

  describe('getImageInfo', () => {
    it('parses format/sizes and snapshots from --output=json', async () => {
      execSpy.mockResolvedValue(JSON.stringify({
        filename: '/d.qcow2', format: 'qcow2', 'virtual-size': 1024, 'actual-size': 512,
        snapshots: [{ id: '1', name: 'snap1', 'vm-state-size': 0, date: '2024-01-01', 'vm-clock-sec': '0' }]
      }))
      const info = await svc.getImageInfo('/d.qcow2')
      expect(info.format).toBe('qcow2')
      expect(info.virtualSize).toBe(1024)
      expect(info.snapshots).toHaveLength(1)
      expect(info.snapshots?.[0].name).toBe('snap1')
      expect(execSpy.mock.calls[0][1]).toEqual(['info', '--output=json', '--', '/d.qcow2'])
    })

    it('maps a lock failure to IMAGE_IN_USE', async () => {
      execSpy.mockRejectedValue(new Error(LOCK_ERR))
      await expectStorageError(svc.getImageInfo('/d.qcow2'), StorageErrorCode.IMAGE_IN_USE)
    })

    it('maps invalid JSON to PARSE_ERROR', async () => {
      execSpy.mockResolvedValue('not-json{')
      await expectStorageError(svc.getImageInfo('/d.qcow2'), StorageErrorCode.PARSE_ERROR)
    })
  })

  describe('convertImage', () => {
    it('re-throws a StorageError from the source-info probe (e.g. missing source) unchanged', async () => {
      // First call is getImageInfo(source) → reject as missing.
      execSpy.mockRejectedValueOnce(new Error('Could not open /src.qcow2: No such file'))
      await expectStorageError(
        svc.convertImage({ sourcePath: '/src.qcow2', destPath: '/dst.qcow2', destFormat: 'qcow2' }),
        StorageErrorCode.IMAGE_NOT_FOUND
      )
    })

    it('builds a hardened argv (-t none + -- terminator) on the convert call', async () => {
      execSpy.mockImplementation((_cmd: string, args: string[]) => {
        if (args[0] === 'info') return Promise.resolve(JSON.stringify({ filename: '/src.qcow2', format: 'qcow2', 'virtual-size': 1 }))
        return Promise.resolve('')
      })
      await svc.convertImage({ sourcePath: '/src.qcow2', destPath: '/dst.qcow2', destFormat: 'qcow2' })
      const convertArgs = execSpy.mock.calls.find(c => (c[1] as string[])[0] === 'convert')![1] as string[]
      expect(convertArgs).toContain('-t')
      expect(convertArgs).toContain('none')
      expect(convertArgs.slice(-3)).toEqual(['--', '/src.qcow2', '/dst.qcow2'])
    })
  })

  describe('checkImage', () => {
    it('does NOT throw when corruption is found — returns the parsed report off non-zero exit', async () => {
      // qemu-img check exits non-zero on corruption but still writes the JSON report;
      // CommandExecutor surfaces it on err.stdout.
      const report = JSON.stringify({ 'check-errors': 2, leaks: 1, corruptions: 3, 'total-clusters': 100, 'allocated-clusters': 50 })
      const err = Object.assign(new Error('qemu-img check exited 3'), { stdout: report })
      execSpy.mockRejectedValue(err)
      const res = await svc.checkImage('/d.qcow2')
      expect(res.corruptions).toBe(3)
      expect(res.errors).toBe(2)
      expect(res.leaks).toBe(1)
    })

    it('maps a lock failure to IMAGE_IN_USE', async () => {
      execSpy.mockRejectedValue(new Error(LOCK_ERR))
      await expectStorageError(svc.checkImage('/d.qcow2'), StorageErrorCode.IMAGE_IN_USE)
    })
  })
})

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

describe('QemuImgService — HDI paths, qcow2 options, convert & check edge cases', () => {
  let execSpy: jest.SpyInstance
  let svc: QemuImgService
  let tmpDir: string

  beforeEach(() => {
    execSpy = jest.spyOn(CommandExecutor.prototype, 'execute').mockResolvedValue('')
    svc = new QemuImgService()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qemu-img-svc-'))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('validates qcow2 clusterSize, preallocation, and sizeGB, and supports qcow2 linked clones', async () => {
    await svc.createImage({
      path: '/d.qcow2', sizeGB: 10, format: 'qcow2', clusterSize: 65536, preallocation: 'metadata'
    })
    expect(execSpy.mock.calls[0][1]).toEqual([
      'create', '-f', 'qcow2', '-o', 'cluster_size=65536,preallocation=metadata', '--', '/d.qcow2', '10G'
    ])

    await expectStorageError(
      svc.createImage({ path: '/d.qcow2', sizeGB: 10, format: 'qcow2', clusterSize: 99999 }),
      StorageErrorCode.COMMAND_FAILED
    )
    await expectStorageError(
      svc.createImage({ path: '/d.qcow2', sizeGB: 10, format: 'qcow2', preallocation: 'bogus' as any }),
      StorageErrorCode.COMMAND_FAILED
    )
    await expectStorageError(
      svc.createImage({ path: '/d.qcow2', sizeGB: 0, format: 'qcow2' }),
      StorageErrorCode.INVALID_SIZE
    )

    await svc.createImage({ path: '/clone.qcow2', sizeGB: 0, format: 'qcow2', backingFile: '/base.qcow2' })
    expect(execSpy.mock.calls[1][1]).toEqual([
      'create', '-f', 'qcow2', '-F', 'qcow2', '-b', '/base.qcow2', '--', '/clone.qcow2'
    ])
  })

  it('handles HDI create, getImageInfo (including HDI1 magic detection), resize, convert, and check', async () => {
    // HDI create plain & invalid size & error
    await expectStorageError(
      svc.createImage({ path: '/a.hdi', sizeGB: 0, format: 'hdi' }),
      StorageErrorCode.INVALID_SIZE
    )
    await svc.createImage({ path: '/a.hdi', sizeGB: 20, format: 'hdi' })
    expect(execSpy.mock.calls[0][1]).toEqual(['img', 'create', '/a.hdi', 'hdi', '20480M'])

    execSpy.mockRejectedValueOnce(new Error('hyperion crash'))
    await expectStorageError(
      svc.createImage({ path: '/a.hdi', sizeGB: 10, format: 'hdi' }),
      StorageErrorCode.COMMAND_FAILED
    )

    // HDI getImageInfo success, not found, error, and magic-byte detection on non-.hdi file
    const magicFile = path.join(tmpDir, 'disk.bin')
    fs.writeFileSync(magicFile, Buffer.from([0x48, 0x44, 0x49, 0x31, 0, 0, 0, 0]))
    execSpy.mockResolvedValueOnce(JSON.stringify({
      path: magicFile, virtual_size: 4096, allocated_clusters: 2, cluster_size: 1024, backing_file: '/base.hdi'
    }))
    const info = await svc.getImageInfo(magicFile)
    expect(info).toMatchObject({ format: 'hdi', virtualSize: 4096, actualSize: 2048, backingFile: '/base.hdi' })

    execSpy.mockRejectedValueOnce(new Error('No such file'))
    await expectStorageError(svc.getImageInfo('/missing.hdi'), StorageErrorCode.IMAGE_NOT_FOUND)
    execSpy.mockRejectedValueOnce(new Error('io error'))
    await expectStorageError(svc.getImageInfo('/broken.hdi'), StorageErrorCode.COMMAND_FAILED)

    // HDI resize success & error
    execSpy.mockResolvedValueOnce('')
    await svc.resizeImage('/a.hdi', 30)
    expect(execSpy.mock.calls[execSpy.mock.calls.length - 1][1]).toEqual(['img', 'resize', '/a.hdi', '30720M'])
    execSpy.mockRejectedValueOnce(new Error('resize err'))
    await expectStorageError(svc.resizeImage('/a.hdi', 30), StorageErrorCode.COMMAND_FAILED)

    // HDI convert & compressed qcow2 convert & invalid destFormat
    await expectStorageError(
      svc.convertImage({ sourcePath: '/a.qcow2', destPath: '/b.bad', destFormat: 'bad' as any }),
      StorageErrorCode.INVALID_FORMAT
    )
    jest.spyOn(svc, 'getImageInfo').mockResolvedValueOnce({ filename: '/a.hdi', format: 'hdi', virtualSize: 1024, actualSize: 512 })
    execSpy.mockResolvedValueOnce('')
    await svc.convertImage({ sourcePath: '/a.hdi', destPath: '/b.raw', destFormat: 'raw' })
    expect(execSpy.mock.calls[execSpy.mock.calls.length - 1][1]).toEqual(['img', 'convert', '/a.hdi', '/b.raw', 'raw'])

    jest.spyOn(svc, 'getImageInfo').mockResolvedValueOnce({ filename: '/a.raw', format: 'raw', virtualSize: 1024, actualSize: 512 })
    execSpy.mockResolvedValueOnce('')
    await svc.convertImage({ sourcePath: '/a.raw', destPath: '/b.qcow2', destFormat: 'qcow2', compress: true })
    expect(execSpy.mock.calls[execSpy.mock.calls.length - 1][1]).toContain('-c')

    // HDI check ok, corrupt, error
    execSpy.mockResolvedValueOnce(JSON.stringify({ ok: true, leaked_clusters: 0, corrupt_entries: 0 }))
    expect(await svc.checkImage('/a.hdi')).toMatchObject({ errors: 0, leaks: 0, corruptions: 0 })
    execSpy.mockResolvedValueOnce(JSON.stringify({ ok: false, leaked_clusters: 2, corrupt_entries: 3 }))
    expect(await svc.checkImage('/a.hdi')).toMatchObject({ errors: 3, leaks: 2, corruptions: 3 })
    execSpy.mockRejectedValueOnce(new Error('check crash'))
    await expectStorageError(svc.checkImage('/a.hdi'), StorageErrorCode.COMMAND_FAILED)
  })

  it('handles clean qemu-img check exit 0, message stdout fallback, missing image, and command failure', async () => {
    execSpy.mockResolvedValueOnce(JSON.stringify({ 'check-errors': 0, leaks: 0, corruptions: 0, 'total-clusters': 10, 'allocated-clusters': 5 }))
    expect(await svc.checkImage('/ok.qcow2')).toEqual({ errors: 0, leaks: 0, corruptions: 0, totalClusters: 10, allocatedClusters: 5 })

    // Legacy message-scraping fallback
    execSpy.mockRejectedValueOnce(new Error('exit 3\nstdout: {"check-errors":1,"leaks":0,"corruptions":0}\nstderr: warn'))
    expect((await svc.checkImage('/warn.qcow2')).errors).toBe(1)

    execSpy.mockRejectedValueOnce(new Error('Could not open /missing.qcow2: No such file'))
    await expectStorageError(svc.checkImage('/missing.qcow2'), StorageErrorCode.IMAGE_NOT_FOUND)

    execSpy.mockRejectedValueOnce(new Error('unexpected failure'))
    await expectStorageError(svc.checkImage('/err.qcow2'), StorageErrorCode.COMMAND_FAILED)
  })
})
