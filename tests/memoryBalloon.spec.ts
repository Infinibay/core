import { EventEmitter } from 'events'
import { QemuCommandBuilder } from '../src/core/QemuCommandBuilder'
import { VMLifecycle } from '../src/core/VMLifecycle'
import { QMPClient } from '../src/core/QMPClient'
import { LifecycleErrorCode } from '../src/types/lifecycle.types'
import type { InfinizationDatabase } from '../src/db/PrismaAdapter'
import type { EventHandler } from '../src/sync/EventHandler'

jest.mock('../src/core/QMPClient')
jest.mock('../src/network/TapDeviceManager')
jest.mock('../src/network/NftablesService')
jest.mock('../src/storage/QemuImgService')
jest.mock('../src/system/CgroupsManager')

const MockedQMPClient = QMPClient as jest.MockedClass<typeof QMPClient>

class MockQMPClient extends EventEmitter {
  connect = jest.fn(async (): Promise<void> => {})
  disconnect = jest.fn(async (): Promise<void> => {})
  balloon = jest.fn(async (_value: number): Promise<void> => {})
  queryBalloon = jest.fn(async (): Promise<{ actual: number }> => ({ actual: 2048 * 1024 * 1024 }))
}

function createLifecycleWithMocks (vmRow: any, existingQmpClient?: MockQMPClient) {
  const prisma = {
    findMachineWithConfig: jest.fn(async () => vmRow)
  } as unknown as InfinizationDatabase

  const eventHandler = {
    getQMPClient: jest.fn(() => existingQmpClient ?? undefined)
  } as unknown as EventHandler

  const lifecycle = new VMLifecycle(prisma, eventHandler)
  return { lifecycle, prisma, eventHandler }
}

describe('QEMU Dynamic RAM Ballooning', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('QemuCommandBuilder.addMemoryBalloon()', () => {
    it('emits virtio-balloon-pci with deflate-on-oom=on and free-page-reporting=on by default', () => {
      const { args } = new QemuCommandBuilder()
        .addMemoryBalloon()
        .buildCommand()

      const idx = args.indexOf('-device')
      expect(idx).toBeGreaterThan(-1)
      expect(args[idx + 1]).toBe('virtio-balloon-pci,deflate-on-oom=on,free-page-reporting=on')
    })

    it('supports optional options object to disable individual flags', () => {
      const noOom = new QemuCommandBuilder()
        .addMemoryBalloon({ deflateOnOom: false })
        .buildCommand()
      expect(noOom.args).toEqual(['-device', 'virtio-balloon-pci,free-page-reporting=on'])

      const noFreePage = new QemuCommandBuilder()
        .addMemoryBalloon({ freePageReporting: false })
        .buildCommand()
      expect(noFreePage.args).toEqual(['-device', 'virtio-balloon-pci,deflate-on-oom=on'])

      const minimal = new QemuCommandBuilder()
        .addMemoryBalloon({ deflateOnOom: false, freePageReporting: false })
        .buildCommand()
      expect(minimal.args).toEqual(['-device', 'virtio-balloon-pci'])
    })
  })

  describe('VMLifecycle.setMemoryBalloon()', () => {
    const runningVm = {
      id: 'vm-1',
      name: 'test-vm',
      internalName: 'vm-test1',
      status: 'running',
      ramGB: 8,
      cpuCores: 4,
      os: 'ubuntu',
      configuration: {
        qmpSocketPath: '/var/run/qemu/vm-test1.sock',
        memoryBalloon: true
      }
    }

    it('rejects non-finite, non-integer, and below-512MB targets', async () => {
      const { lifecycle } = createLifecycleWithMocks(runningVm)

      for (const invalidTarget of [NaN, Infinity, -Infinity, 1024.5, 511, 0, -512]) {
        await expect(lifecycle.setMemoryBalloon('vm-1', invalidTarget)).rejects.toMatchObject({
          name: 'LifecycleError',
          code: LifecycleErrorCode.INVALID_CONFIG
        })
      }
    })

    it('rejects targetMB exceeding machine.ramGB * 1024', async () => {
      const { lifecycle } = createLifecycleWithMocks(runningVm)

      await expect(lifecycle.setMemoryBalloon('vm-1', 8193)).rejects.toMatchObject({
        name: 'LifecycleError',
        code: LifecycleErrorCode.INVALID_CONFIG
      })
    })

    it('rejects when VM is not found or not running', async () => {
      const missing = createLifecycleWithMocks(null)
      await expect(missing.lifecycle.setMemoryBalloon('vm-missing', 2048)).rejects.toMatchObject({
        name: 'LifecycleError',
        code: LifecycleErrorCode.VM_NOT_FOUND
      })

      const stopped = createLifecycleWithMocks({ ...runningVm, status: 'off' })
      await expect(stopped.lifecycle.setMemoryBalloon('vm-1', 2048)).rejects.toMatchObject({
        name: 'LifecycleError',
        code: LifecycleErrorCode.INVALID_STATE
      })
    })

    it('calls QMP balloon(targetMB * 1024 * 1024) and queryBalloon() using existing EventHandler client', async () => {
      const qmp = new MockQMPClient()
      qmp.queryBalloon.mockResolvedValue({ actual: 4096 * 1024 * 1024 })
      const { lifecycle } = createLifecycleWithMocks(runningVm, qmp)

      const result = await lifecycle.setMemoryBalloon('vm-1', 4096)

      expect(qmp.balloon).toHaveBeenCalledWith(4096 * 1024 * 1024)
      expect(qmp.queryBalloon).toHaveBeenCalledTimes(1)
      expect(qmp.disconnect).not.toHaveBeenCalled()
      expect(result).toEqual({ actualMB: 4096, targetMB: 4096 })
    })

    it('opens and disconnects a transient QMPClient when EventHandler is not attached', async () => {
      const transientQmp = new MockQMPClient()
      transientQmp.queryBalloon.mockResolvedValue({ actual: 512 * 1024 * 1024 })
      MockedQMPClient.mockImplementation(() => transientQmp as unknown as QMPClient)

      const { lifecycle } = createLifecycleWithMocks(runningVm)
      const result = await lifecycle.setMemoryBalloon('vm-1', 512)

      expect(MockedQMPClient).toHaveBeenCalledWith('/var/run/qemu/vm-test1.sock', expect.any(Object))
      expect(transientQmp.connect).toHaveBeenCalledTimes(1)
      expect(transientQmp.balloon).toHaveBeenCalledWith(512 * 1024 * 1024)
      expect(transientQmp.queryBalloon).toHaveBeenCalledTimes(1)
      expect(transientQmp.disconnect).toHaveBeenCalledTimes(1)
      expect(result).toEqual({ actualMB: 512, targetMB: 512 })
    })

    it('accepts exact upper bound targetMB === ramGB * 1024', async () => {
      const qmp = new MockQMPClient()
      qmp.queryBalloon.mockResolvedValue({ actual: 8192 * 1024 * 1024 })
      const { lifecycle } = createLifecycleWithMocks(runningVm, qmp)

      const result = await lifecycle.setMemoryBalloon('vm-1', 8192)
      expect(result).toEqual({ actualMB: 8192, targetMB: 8192 })
    })
  })

  describe('VMLifecycle.getMemoryBalloon()', () => {
    const runningVm = {
      id: 'vm-1',
      name: 'test-vm',
      internalName: 'vm-test1',
      status: 'running',
      ramGB: 8,
      cpuCores: 4,
      os: 'ubuntu',
      configuration: {
        qmpSocketPath: '/var/run/qemu/vm-test1.sock',
        memoryBalloon: true
      }
    }

    it('returns actualMB and allocatedMB for a running VM', async () => {
      const qmp = new MockQMPClient()
      qmp.queryBalloon.mockResolvedValue({ actual: 3072 * 1024 * 1024 })
      const { lifecycle } = createLifecycleWithMocks(runningVm, qmp)

      const info = await lifecycle.getMemoryBalloon('vm-1')
      expect(info).toEqual({ actualMB: 3072, allocatedMB: 8192 })
    })

    it('returns null when VM is missing, stopped, or QMP query fails', async () => {
      const missing = createLifecycleWithMocks(null)
      expect(await missing.lifecycle.getMemoryBalloon('vm-missing')).toBeNull()

      const stopped = createLifecycleWithMocks({ ...runningVm, status: 'off' })
      expect(await stopped.lifecycle.getMemoryBalloon('vm-1')).toBeNull()

      const qmp = new MockQMPClient()
      qmp.queryBalloon.mockRejectedValue(new Error('DeviceNotActive'))
      const failing = createLifecycleWithMocks(runningVm, qmp)
      expect(await failing.lifecycle.getMemoryBalloon('vm-1')).toBeNull()
    })
  })
})
