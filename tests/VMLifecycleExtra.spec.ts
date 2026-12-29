import { EventEmitter } from 'events'
import {
  computeDefaultHeliosShmSizeMB,
  isValidHeliosShmSizeMB,
  resolveHeliosShmSizeMB,
  VMLifecycle
} from '../src/core/VMLifecycle'
import { PrismaAdapter } from '../src/db/PrismaAdapter'
import { EventHandler } from '../src/sync/EventHandler'
import { LifecycleError, LifecycleErrorCode } from '../src/types/lifecycle.types'

jest.mock('../src/network/TapDeviceManager')
jest.mock('../src/network/NftablesService')
jest.mock('../src/storage/QemuImgService')
jest.mock('../src/system/CgroupsManager')

class MockClient extends EventEmitter {
  isConnected = jest.fn().mockReturnValue(true)
  connect = jest.fn().mockResolvedValue(undefined)
  disconnect = jest.fn().mockResolvedValue(undefined)
  stop = jest.fn().mockResolvedValue(undefined)
  cont = jest.fn().mockResolvedValue(undefined)
  reset = jest.fn().mockResolvedValue(undefined)
  balloon = jest.fn().mockResolvedValue(undefined)
  queryBalloon = jest.fn().mockResolvedValue({ actual: 2048 * 1024 * 1024 })
  queryStatus = jest.fn().mockResolvedValue({ running: true, singlestep: false, status: 'running' })
}

function makeVmRow (overrides: Record<string, any> = {}) {
  return {
    id: 'vm-1',
    status: 'running',
    name: 'VM 1',
    internalName: 'vm-one',
    os: 'ubuntu',
    cpuCores: 4,
    ramGB: 8,
    diskSizeGB: 50,
    version: 1,
    configuration: {
      qemuPid: 1234,
      tapDeviceName: 'vnet-1',
      qmpSocketPath: '/run/qemu/vm-one.sock'
    },
    ...overrides
  }
}

describe('VMLifecycle — restart, suspend, resume, reset, balloon & Helios SHM sizing', () => {
  let prisma: any
  let eventHandler: any
  let client: MockClient
  let lifecycle: VMLifecycle

  beforeEach(() => {
    client = new MockClient()
    prisma = {
      findMachineWithConfig: jest.fn().mockResolvedValue(makeVmRow()),
      updateMachineStatus: jest.fn().mockResolvedValue(undefined)
    }
    eventHandler = {
      getQMPClient: jest.fn().mockReturnValue(client),
      attachToVM: jest.fn().mockResolvedValue(undefined),
      detachFromVM: jest.fn().mockResolvedValue(undefined)
    }
    lifecycle = new VMLifecycle(
      prisma as unknown as PrismaAdapter,
      eventHandler as unknown as EventHandler
    )
    // Speed up RESTART_DELAY_MS
    jest.spyOn(lifecycle as any, 'sleep').mockResolvedValue(undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('restart()', () => {
    it('stops then starts VM and handles stop failure, start failure, and thrown errors', async () => {
      const stopSpy = jest.spyOn(lifecycle, 'stop').mockResolvedValueOnce({
        success: true, message: 'stopped', vmId: 'vm-1', timestamp: new Date()
      })
      const startSpy = jest.spyOn(lifecycle, 'start').mockResolvedValueOnce({
        success: true, message: 'started', vmId: 'vm-1', timestamp: new Date()
      })

      const ok = await lifecycle.restart('vm-1')
      expect(ok.success).toBe(true)
      expect(stopSpy).toHaveBeenCalled()
      expect(startSpy).toHaveBeenCalled()

      stopSpy.mockResolvedValueOnce({
        success: false, message: 'stop fail', error: 'hung', vmId: 'vm-1', timestamp: new Date()
      })
      const stopFail = await lifecycle.restart('vm-1')
      expect(stopFail.success).toBe(false)
      expect(stopFail.error).toBe('hung')

      stopSpy.mockResolvedValueOnce({
        success: true, message: 'stopped', vmId: 'vm-1', timestamp: new Date()
      })
      startSpy.mockResolvedValueOnce({
        success: false, message: 'start fail', error: 'no kvm', vmId: 'vm-1', timestamp: new Date()
      })
      const startFail = await lifecycle.restart('vm-1')
      expect(startFail.success).toBe(false)
      expect(startFail.error).toBe('no kvm')

      stopSpy.mockRejectedValueOnce(new Error('unexpected'))
      await expect(lifecycle.restart('vm-1')).rejects.toThrow(LifecycleError)
    })
  })

  describe('suspend(), resume(), reset()', () => {
    it('suspends a running VM and enforces VM_NOT_FOUND, INVALID_STATE, missing QMP socket, and QMP errors', async () => {
      const ok = await lifecycle.suspend('vm-1')
      expect(ok.success).toBe(true)
      expect(client.stop).toHaveBeenCalled()
      expect(prisma.updateMachineStatus).toHaveBeenCalledWith('vm-1', 'suspended')

      prisma.findMachineWithConfig.mockResolvedValueOnce(null)
      await expect(lifecycle.suspend('vm-missing')).rejects.toMatchObject({ code: LifecycleErrorCode.VM_NOT_FOUND })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ status: 'off' }))
      await expect(lifecycle.suspend('vm-1')).rejects.toMatchObject({ code: LifecycleErrorCode.INVALID_STATE })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ configuration: { qmpSocketPath: null } }))
      await expect(lifecycle.suspend('vm-1')).rejects.toMatchObject({ code: LifecycleErrorCode.QMP_ERROR })

      client.stop.mockRejectedValueOnce(new Error('qmp died'))
      await expect(lifecycle.suspend('vm-1')).rejects.toMatchObject({ code: LifecycleErrorCode.QMP_ERROR })
    })

    it('resumes a suspended/paused VM and enforces state & QMP guards', async () => {
      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ status: 'suspended' }))
      const ok1 = await lifecycle.resume('vm-1')
      expect(ok1.success).toBe(true)
      expect(client.cont).toHaveBeenCalled()
      expect(prisma.updateMachineStatus).toHaveBeenCalledWith('vm-1', 'running')

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ status: 'paused' }))
      expect((await lifecycle.resume('vm-1')).success).toBe(true)

      prisma.findMachineWithConfig.mockResolvedValueOnce(null)
      await expect(lifecycle.resume('vm-missing')).rejects.toMatchObject({ code: LifecycleErrorCode.VM_NOT_FOUND })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ status: 'off' }))
      await expect(lifecycle.resume('vm-1')).rejects.toMatchObject({ code: LifecycleErrorCode.INVALID_STATE })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ status: 'suspended', configuration: { qmpSocketPath: null } }))
      await expect(lifecycle.resume('vm-1')).rejects.toMatchObject({ code: LifecycleErrorCode.QMP_ERROR })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ status: 'suspended' }))
      client.cont.mockRejectedValueOnce(new Error('qmp died'))
      await expect(lifecycle.resume('vm-1')).rejects.toMatchObject({ code: LifecycleErrorCode.QMP_ERROR })
    })

    it('resets a running VM and enforces state & QMP guards', async () => {
      const ok = await lifecycle.reset('vm-1')
      expect(ok.success).toBe(true)
      expect(client.reset).toHaveBeenCalled()

      prisma.findMachineWithConfig.mockResolvedValueOnce(null)
      await expect(lifecycle.reset('vm-missing')).rejects.toMatchObject({ code: LifecycleErrorCode.VM_NOT_FOUND })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ status: 'off' }))
      await expect(lifecycle.reset('vm-1')).rejects.toMatchObject({ code: LifecycleErrorCode.INVALID_STATE })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ configuration: { qmpSocketPath: null } }))
      await expect(lifecycle.reset('vm-1')).rejects.toMatchObject({ code: LifecycleErrorCode.QMP_ERROR })

      client.reset.mockRejectedValueOnce(new Error('reset failed'))
      await expect(lifecycle.reset('vm-1')).rejects.toMatchObject({ code: LifecycleErrorCode.QMP_ERROR })
    })
  })

  describe('setMemoryBalloon() & getMemoryBalloon()', () => {
    it('validates target bounds, state, and adjusts memory via QMP', async () => {
      await expect(lifecycle.setMemoryBalloon('vm-1', 256)).rejects.toMatchObject({ code: LifecycleErrorCode.INVALID_CONFIG })
      await expect(lifecycle.setMemoryBalloon('vm-1', 1024.5)).rejects.toMatchObject({ code: LifecycleErrorCode.INVALID_CONFIG })

      prisma.findMachineWithConfig.mockResolvedValueOnce(null)
      await expect(lifecycle.setMemoryBalloon('vm-1', 2048)).rejects.toMatchObject({ code: LifecycleErrorCode.VM_NOT_FOUND })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ ramGB: 0 }))
      await expect(lifecycle.setMemoryBalloon('vm-1', 2048)).rejects.toMatchObject({ code: LifecycleErrorCode.INVALID_CONFIG })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ ramGB: 4 }))
      await expect(lifecycle.setMemoryBalloon('vm-1', 8192)).rejects.toMatchObject({ code: LifecycleErrorCode.INVALID_CONFIG })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ status: 'off' }))
      await expect(lifecycle.setMemoryBalloon('vm-1', 2048)).rejects.toMatchObject({ code: LifecycleErrorCode.INVALID_STATE })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ configuration: { qmpSocketPath: null } }))
      await expect(lifecycle.setMemoryBalloon('vm-1', 2048)).rejects.toMatchObject({ code: LifecycleErrorCode.QMP_ERROR })

      const res = await lifecycle.setMemoryBalloon('vm-1', 2048)
      expect(res).toEqual({ actualMB: 2048, targetMB: 2048 })
      expect(client.balloon).toHaveBeenCalledWith(2048 * 1024 * 1024)

      client.balloon.mockRejectedValueOnce(new Error('no balloon device'))
      await expect(lifecycle.setMemoryBalloon('vm-1', 2048)).rejects.toMatchObject({ code: LifecycleErrorCode.QMP_ERROR })
    })

    it('getMemoryBalloon returns actual/allocated MB or null when not running, no socket, or QMP fails', async () => {
      expect(await lifecycle.getMemoryBalloon('vm-1')).toEqual({ actualMB: 2048, allocatedMB: 8192 })

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ status: 'off' }))
      expect(await lifecycle.getMemoryBalloon('vm-1')).toBeNull()

      prisma.findMachineWithConfig.mockResolvedValueOnce(makeVmRow({ configuration: { qmpSocketPath: null } }))
      expect(await lifecycle.getMemoryBalloon('vm-1')).toBeNull()

      client.queryBalloon.mockRejectedValueOnce(new Error('unsupported'))
      expect(await lifecycle.getMemoryBalloon('vm-1')).toBeNull()
    })
  })

  describe('Helios SHM size helpers', () => {
    it('validates power-of-two SHM sizes and resolves override > env > RAM-scaled default', () => {
      expect(isValidHeliosShmSizeMB(64)).toBe(true)
      expect(isValidHeliosShmSizeMB(4096)).toBe(true)
      expect(isValidHeliosShmSizeMB(32)).toBe(false)
      expect(isValidHeliosShmSizeMB(300)).toBe(false)
      expect(isValidHeliosShmSizeMB(8192)).toBe(false)

      expect(computeDefaultHeliosShmSizeMB(32)).toBe(2048)
      expect(computeDefaultHeliosShmSizeMB(8)).toBe(1024)
      expect(computeDefaultHeliosShmSizeMB(4)).toBe(512)
      expect(computeDefaultHeliosShmSizeMB(2)).toBe(256)
      expect(computeDefaultHeliosShmSizeMB(undefined)).toBe(256)

      expect(resolveHeliosShmSizeMB(8, 512, '2048')).toBe(512)
      expect(resolveHeliosShmSizeMB(8, undefined, '2048')).toBe(2048)
      expect(resolveHeliosShmSizeMB(8, undefined, 'auto')).toBe(1024)
      expect(resolveHeliosShmSizeMB(4, undefined, 'invalid')).toBe(512)
    })
  })
})
