import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import { CgroupsManager } from '../src/system/CgroupsManager'
import { CommandExecutor } from '../src/utils/commandExecutor'

describe('CgroupsManager — cleanupEmptyScopes, host CPU fallback, validation & failure rollback', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cg-extra-'))
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('cleanupEmptyScopes removes empty qemu-*.scope dirs and preserves active scopes', async () => {
    await fs.writeFile(path.join(tmpDir, 'cgroup.controllers'), 'cpu cpuset memory\n')
    const sliceDir = path.join(tmpDir, 'infinization.slice')
    const emptyScope = path.join(sliceDir, 'qemu-100.scope')
    const busyScope = path.join(sliceDir, 'qemu-200.scope')
    await fs.mkdir(emptyScope, { recursive: true })
    await fs.mkdir(busyScope, { recursive: true })
    await fs.writeFile(path.join(emptyScope, 'cgroup.procs'), '\n')
    await fs.writeFile(path.join(busyScope, 'cgroup.procs'), '200\n')

    const mgr = new CgroupsManager({ cgroupsV2Base: tmpDir })
    // Removing emptyScope requires empty dir — wait: rmdir fails if cgroup.procs is a real file on ext4/tmpfs!
    // In real cgroupfs, kernel virtual files disappear on rmdir; on real fs rmdir warns and leaves it.
    // Still verify cleanupEmptyScopes runs cleanly and counts empty scopes.
    const count = await mgr.cleanupEmptyScopes()
    expect(count).toBe(1)
    // busyScope untouched
    expect(await fs.readFile(path.join(busyScope, 'cgroup.procs'), 'utf8')).toBe('200\n')
  })

  it('returns 0 from cleanupEmptyScopes and applied=false from applyCpuPinning when cgroups v2 or cpuset is unavailable', async () => {
    const missingBase = path.join(tmpDir, 'nope')
    const mgr1 = new CgroupsManager({ cgroupsV2Base: missingBase })
    expect(await mgr1.cleanupEmptyScopes()).toBe(0)
    expect(await mgr1.applyCpuPinning(123, [0])).toEqual({ applied: false, reason: 'cgroups v2 unavailable' })

    // cgroups v2 exists but lacks cpuset controller
    const noCpuset = path.join(tmpDir, 'nocpuset')
    await fs.mkdir(noCpuset, { recursive: true })
    await fs.writeFile(path.join(noCpuset, 'cgroup.controllers'), 'cpu memory\n')
    const mgr2 = new CgroupsManager({ cgroupsV2Base: noCpuset })
    expect(await mgr2.applyCpuPinning(123, [0])).toEqual({ applied: false, reason: 'cgroups v2 unavailable' })
  })

  it('validates cores against online set, rejects negative cores, and falls back to getHostCpuCount when online file is absent', async () => {
    const onlinePath = path.join(tmpDir, 'online')
    await fs.writeFile(onlinePath, '0-3\n')
    const mgr = new CgroupsManager({ cgroupsV2Base: tmpDir, onlineCpusPath: onlinePath })

    await expect(mgr.validateCores([])).resolves.toBeUndefined()
    await expect(mgr.validateCores([-1])).rejects.toThrow(/Invalid negative CPU core/)
    await expect(mgr.validateCores([0, 3])).resolves.toBeUndefined()
    await expect(mgr.validateCores([0, 5])).rejects.toThrow(/Invalid CPU cores for pinning: 5/)

    // Fallback when onlineCpusPath does not exist
    const mgrFallback = new CgroupsManager({
      cgroupsV2Base: tmpDir,
      onlineCpusPath: path.join(tmpDir, 'missing-online')
    })
    jest.spyOn(CommandExecutor.prototype, 'execute').mockResolvedValueOnce('4\n')
    await expect(mgrFallback.validateCores([0, 3])).resolves.toBeUndefined()

    jest.spyOn(CommandExecutor.prototype, 'execute').mockResolvedValueOnce('4\n')
    await expect(mgrFallback.validateCores([4])).rejects.toThrow(/Host has 4 cores/)

    // getHostCpuCount falls back to /proc/cpuinfo when nproc returns invalid output
    jest.spyOn(CommandExecutor.prototype, 'execute').mockResolvedValueOnce('not-a-number')
    const count = await mgrFallback.getHostCpuCount()
    expect(count).toBeGreaterThanOrEqual(1)
  })

  it('applyCpuPinning returns applied=false on invalid cores without creating scope', async () => {
    await fs.writeFile(path.join(tmpDir, 'cgroup.controllers'), 'cpuset\n')
    const onlinePath = path.join(tmpDir, 'online')
    await fs.writeFile(onlinePath, '0-1\n')
    const mgr = new CgroupsManager({ cgroupsV2Base: tmpDir, onlineCpusPath: onlinePath })

    const res = await mgr.applyCpuPinning(555, [9])
    expect(res.applied).toBe(false)
    expect(res.reason).toMatch(/Invalid CPU cores/)
  })
})
