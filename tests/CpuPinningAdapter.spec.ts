const execMock = jest.fn()
jest.mock('../src/utils/commandExecutor', () => ({
  CommandExecutor: jest.fn().mockImplementation(() => ({ execute: execMock }))
}))

const getOnlineCpusMock = jest.fn()
jest.mock('../src/cpu/CpuListUtils', () => ({
  getOnlineCpus: (...args: unknown[]) => getOnlineCpusMock(...args)
}))

const existsSyncMock = jest.fn()
const readdirSyncMock = jest.fn()
const readFileSyncMock = jest.fn()
jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  existsSync: (...args: unknown[]) => existsSyncMock(...args),
  readdirSync: (...args: unknown[]) => readdirSyncMock(...args),
  readFileSync: (...args: unknown[]) => readFileSyncMock(...args)
}))

import { CpuPinningAdapter } from '../src/cpu/CpuPinningAdapter'

describe('CpuPinningAdapter', () => {
  let adapter: CpuPinningAdapter

  beforeEach(() => {
    execMock.mockReset()
    getOnlineCpusMock.mockReset()
    existsSyncMock.mockReset()
    readdirSyncMock.mockReset()
    readFileSyncMock.mockReset()
    adapter = new CpuPinningAdapter()
  })

  it('returns unpinned result for strategy=none or vcpuCount<=0 without invoking numactl', async () => {
    const r1 = await adapter.generatePinningCommand(4, 'none', 'qemu-system-x86_64', ['-m', '4G'])
    expect(r1.pinningApplied).toBe(false)
    expect(r1.wrapperCommand).toBeNull()
    expect(execMock).not.toHaveBeenCalled()

    const r2 = await adapter.generatePinningCommand(0, 'basic', 'qemu-system-x86_64', [])
    expect(r2.pinningApplied).toBe(false)
    expect(execMock).not.toHaveBeenCalled()
  })

  it('skips pinning when numactl is not available and caches availability', async () => {
    execMock.mockRejectedValueOnce(new Error('not found'))

    const r1 = await adapter.generatePinningCommand(2, 'basic', 'qemu', [])
    expect(r1.pinningApplied).toBe(false)
    expect(execMock).toHaveBeenCalledTimes(1)

    expect(await adapter.isNumactlAvailable()).toBe(false)
    expect(execMock).toHaveBeenCalledTimes(1)

    adapter.clearCache()
    execMock.mockResolvedValueOnce('/usr/bin/numactl')
    expect(await adapter.isNumactlAvailable()).toBe(true)
    expect(execMock).toHaveBeenCalledTimes(2)
  })

  it('generates numactl args cleanly', () => {
    expect(adapter.generateNumactlArgs([0, 1, 2], [0])).toEqual(['--physcpubind=0,1,2', '--membind=0'])
    expect(adapter.generateNumactlArgs([], [0, 1])).toEqual(['--membind=0,1'])
    expect(adapter.generateNumactlArgs([4], [])).toEqual(['--physcpubind=4'])
    expect(adapter.generateNumactlArgs([], [])).toEqual([])
  })

  it('reads multi-node sysfs NUMA topology, intersects per-node/host online CPUs, and pins with basic & hybrid strategies', async () => {
    execMock.mockResolvedValue('/usr/bin/numactl')
    getOnlineCpusMock.mockResolvedValue(new Set([0, 1, 2, 3, 4, 5, 6, 7]))

    existsSyncMock.mockImplementation((p: unknown) => {
      const s = String(p)
      if (s === '/sys/devices/system/node/') return true
      if (s.endsWith('/node0/cpulist') || s.endsWith('/node1/cpulist')) return true
      if (s.endsWith('/node0/online')) return true
      if (s.endsWith('/node1/online')) return false
      return false
    })
    readdirSyncMock.mockReturnValue(['node0', 'node1', 'nodeX', 'possible'])
    readFileSyncMock.mockImplementation((p: unknown) => {
      const s = String(p)
      if (s.endsWith('/node0/cpulist')) return '0-3\n'
      if (s.endsWith('/node0/online')) return '0-2\n'
      if (s.endsWith('/node1/cpulist')) return '4-7,9\n'
      return ''
    })

    const topo = await adapter.getNumaTopology()
    expect(topo.isNumaSystem).toBe(true)
    expect(topo.nodes.get(0)).toEqual([0, 1, 2])
    expect(topo.nodes.get(1)).toEqual([4, 5, 6, 7])
    expect(topo.totalCpus).toBe(7)

    const basic = await adapter.generatePinningCommand(4, 'basic', 'qemu', ['-smp', '4'])
    expect(basic.pinningApplied).toBe(true)
    expect(basic.wrapperCommand).toBe('numactl')
    expect(basic.pinnedCores).toHaveLength(4)
    expect(basic.wrapperArgs[0]).toMatch(/^--physcpubind=/)
    expect(basic.wrapperArgs[1]).toMatch(/^--membind=/)

    const h1 = await adapter.generatePinningCommand(3, 'hybrid', 'qemu', [], { seed: 42 })
    const h2 = await adapter.generatePinningCommand(3, 'hybrid', 'qemu', [], { seed: 42 })
    expect(h1.hybridSeed).toBe(42)
    expect(h1.pinnedCores).toEqual(h2.pinnedCores)

    const hAuto = await adapter.generatePinningCommand(2, 'hybrid', 'qemu', [])
    expect(hAuto.pinningApplied).toBe(true)
    expect(typeof hAuto.hybridSeed).toBe('number')
  })

  it('drops offline cores at final filterOnlineCores check and skips pinning if all selected cores went offline', async () => {
    execMock.mockResolvedValue('/usr/bin/numactl')
    getOnlineCpusMock
      .mockResolvedValueOnce(new Set([0, 1]))
      .mockResolvedValueOnce(new Set([0]))
      .mockResolvedValueOnce(new Set([99]))

    existsSyncMock.mockImplementation((p: unknown) => {
      const s = String(p)
      return s === '/sys/devices/system/node/' || s.endsWith('/node0/cpulist')
    })
    readdirSyncMock.mockReturnValue(['node0'])
    readFileSyncMock.mockReturnValue('0-1\n')

    const partial = await adapter.generatePinningCommand(2, 'basic', 'qemu', [])
    expect(partial.pinningApplied).toBe(true)
    expect(partial.pinnedCores).toEqual([0])

    const allOffline = await adapter.generatePinningCommand(2, 'basic', 'qemu', [])
    expect(allOffline.pinningApplied).toBe(false)
    expect(allOffline.wrapperCommand).toBeNull()
  })

  it('falls back to /proc/cpuinfo when NUMA sysfs does not exist and defaults to 1 CPU if /proc/cpuinfo fails', async () => {
    existsSyncMock.mockReturnValue(false)
    readFileSyncMock.mockReturnValue('processor\t: 0\nprocessor\t: 1\nprocessor\t: 2\n')

    const topo = await adapter.getNumaTopology()
    expect(topo.isNumaSystem).toBe(false)
    expect(topo.totalCpus).toBe(3)
    expect(topo.nodes.get(0)).toEqual([0, 1, 2])

    adapter.clearCache()
    readFileSyncMock.mockImplementation(() => { throw new Error('EACCES') })
    const fallbackTopo = await adapter.getNumaTopology()
    expect(fallbackTopo.totalCpus).toBe(1)
    expect(fallbackTopo.nodes.get(0)).toEqual([0])
  })

  it('handles empty sysfs nodeDirs and sysfs read errors gracefully (returns totalCpus=0 and skips pinning)', async () => {
    execMock.mockResolvedValue('/usr/bin/numactl')
    existsSyncMock.mockReturnValue(true)
    readdirSyncMock.mockReturnValue([])

    const res = await adapter.generatePinningCommand(2, 'basic', 'qemu', [])
    expect(res.pinningApplied).toBe(false)

    adapter.clearCache()
    readdirSyncMock.mockImplementation(() => { throw new Error('EIO') })
    const topo = await adapter.getNumaTopology()
    expect(topo.totalCpus).toBe(0)
  })

  it('validates requested cores against online topology in validateCores()', async () => {
    existsSyncMock.mockImplementation((p: unknown) => {
      const s = String(p)
      return s === '/sys/devices/system/node/' || s.endsWith('/node0/cpulist')
    })
    readdirSyncMock.mockReturnValue(['node0'])
    readFileSyncMock.mockReturnValue('0-3\n')
    getOnlineCpusMock.mockResolvedValue(new Set([0, 1, 2]))

    await expect(adapter.validateCores([])).resolves.toBeUndefined()
    await expect(adapter.validateCores([0, 2])).resolves.toBeUndefined()
    await expect(adapter.validateCores([0, 3])).rejects.toThrow(/Invalid or offline CPU cores: 3/)

    getOnlineCpusMock.mockResolvedValue(null)
    await expect(adapter.validateCores([0, 1])).resolves.toBeUndefined()
  })
})
