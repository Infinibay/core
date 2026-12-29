/**
 * TapDeviceManager — full lifecycle, carrier/listing JSON parsing, orphan detection & grace window.
 */
const execMock = jest.fn()
jest.mock('@utils/commandExecutor', () => ({
  CommandExecutor: jest.fn().mockImplementation(() => ({ execute: execMock }))
}))

jest.mock('../src/utils/retry', () => {
  const actual = jest.requireActual('../src/utils/retry')
  return {
    ...actual,
    sleep: jest.fn().mockResolvedValue(undefined),
    retryOnBusy: (fn: () => Promise<unknown>, opts?: Record<string, unknown>) =>
      actual.retryOnBusy(fn, { ...opts, initialDelayMs: 1, maxDelayMs: 2 })
  }
})

import { TapDeviceManager } from '../src/network/TapDeviceManager'

describe('TapDeviceManager', () => {
  let tap: TapDeviceManager

  beforeEach(() => {
    execMock.mockReset()
    tap = new TapDeviceManager()
  })

  describe('validation', () => {
    it('rejects invalid interface and bridge names before calling ip/ethtool', async () => {
      await expect(tap.create('vm-1', 'bad bridge!')).rejects.toThrow(/Invalid bridge name/)
      await expect(tap.configure('bad tap!')).rejects.toThrow(/Invalid TAP device name/)
      await expect(tap.destroy('toolonginterfacename')).rejects.toThrow(/Invalid TAP device name/)
      await expect(tap.attachToBridge('vnet-1', 'bad;br')).rejects.toThrow(/Invalid bridge name/)
      expect(execMock).not.toHaveBeenCalled()
    })
  })

  describe('create & configure', () => {
    it('cleans up an existing stale TAP for the same VM and retries on busy errors', async () => {
      let existsCalls = 0
      let addCalls = 0
      execMock.mockImplementation((cmd: string, args: string[]) => {
        if (cmd === 'ip' && args[0] === 'link' && args[1] === 'show') {
          existsCalls++
          // First exists (in create) & second exists (in destroy) -> true
          return Promise.resolve('exists')
        }
        if (cmd === 'ip' && args[0] === 'tuntap' && args[1] === 'add') {
          addCalls++
          if (addCalls === 1) return Promise.reject(new Error('Device or resource busy'))
          return Promise.resolve('')
        }
        return Promise.resolve('')
      })

      const name = await tap.create('vm-stale-retry', 'virbr0')
      expect(name).toMatch(/^vnet-[0-9a-f]{10}$/)
      expect(existsCalls).toBe(2)
      expect(addCalls).toBe(2)
    })

    it('throws immediately on non-busy creation error', async () => {
      execMock.mockImplementation((_cmd: string, args: string[]) => {
        if (args[0] === 'link' && args[1] === 'show') return Promise.reject(new Error('nope'))
        return Promise.reject(new Error('Operation not permitted'))
      })

      await expect(tap.create('vm-eperm')).rejects.toThrow(/Failed to create TAP device/)
    })

    it('configures TAP up, disables checksum offloading, and attaches to bridge', async () => {
      execMock.mockResolvedValue('')
      await tap.configure('vnet-1', 'virbr0')
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'set', 'vnet-1', 'up'])
      expect(execMock).toHaveBeenCalledWith('ethtool', ['-K', 'vnet-1', 'tx', 'off', 'rx', 'off'])
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'set', 'vnet-1', 'master', 'virbr0'])

      execMock.mockRejectedValueOnce(new Error('ethtool fail'))
      await expect(tap.configure('vnet-1')).rejects.toThrow(/Failed to configure TAP device/)
    })
  })

  describe('destroy, bringDown, detachFromBridge, attachToBridge', () => {
    it('no-ops destroy when TAP does not exist and handles Cannot find device on del gracefully', async () => {
      execMock.mockRejectedValueOnce(new Error('not found'))
      await expect(tap.destroy('vnet-missing')).resolves.toBeUndefined()

      execMock
        .mockResolvedValueOnce('exists') // exists
        .mockResolvedValueOnce('') // bringDown
        .mockRejectedValueOnce(new Error('Cannot find device "vnet-race"')) // del
      await expect(tap.destroy('vnet-race')).resolves.toBeUndefined()

      execMock
        .mockResolvedValueOnce('exists')
        .mockResolvedValueOnce('')
        .mockRejectedValueOnce(new Error('Operation not permitted'))
      await expect(tap.destroy('vnet-err')).rejects.toThrow(/Failed to destroy TAP device/)
    })

    it('bringDown tolerates missing device and warns on other errors without throwing', async () => {
      execMock.mockRejectedValueOnce(new Error('No such device'))
      await expect(tap.bringDown('vnet-1')).resolves.toBeUndefined()

      execMock.mockRejectedValueOnce(new Error('EPERM'))
      await expect(tap.bringDown('vnet-1')).resolves.toBeUndefined()
    })

    it('detachFromBridge handles non-existent, success, missing mid-op, and unexpected errors', async () => {
      execMock.mockRejectedValueOnce(new Error('not found'))
      await expect(tap.detachFromBridge('vnet-1')).resolves.toBeUndefined()

      execMock.mockResolvedValue('')
      await tap.detachFromBridge('vnet-1')
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'set', 'vnet-1', 'nomaster'])
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'set', 'vnet-1', 'down'])

      execMock.mockResolvedValueOnce('exists').mockRejectedValueOnce(new Error('Cannot find device'))
      await expect(tap.detachFromBridge('vnet-1')).resolves.toBeUndefined()

      execMock.mockResolvedValueOnce('exists').mockRejectedValueOnce(new Error('EPERM'))
      await expect(tap.detachFromBridge('vnet-1')).resolves.toBeUndefined()
    })

    it('attachToBridge throws when missing, succeeds when present, and wraps ip errors', async () => {
      execMock.mockRejectedValueOnce(new Error('not found'))
      await expect(tap.attachToBridge('vnet-1', 'virbr0')).rejects.toThrow(/does not exist/)

      execMock.mockResolvedValue('')
      await tap.attachToBridge('vnet-1', 'virbr0')
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'set', 'vnet-1', 'up'])
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'set', 'vnet-1', 'master', 'virbr0'])

      execMock.mockResolvedValueOnce('exists').mockRejectedValueOnce(new Error('EBUSY'))
      await expect(tap.attachToBridge('vnet-1', 'virbr0')).rejects.toThrow(/Failed to attach TAP device/)
    })
  })

  describe('hasCarrier & listAllTapDevices (parses `ip -j` JSON, I22)', () => {
    it('returns true when UP + LOWER_UP and no NO-CARRIER', async () => {
      execMock.mockResolvedValue(JSON.stringify([{ ifname: 'vnet-1', flags: ['BROADCAST', 'MULTICAST', 'UP', 'LOWER_UP'], operstate: 'UP' }]))
      expect(await tap.hasCarrier('vnet-1')).toBe(true)
    })

    it('returns false when NO-CARRIER, empty array, unparseable JSON, or command error', async () => {
      execMock.mockResolvedValueOnce(JSON.stringify([{ ifname: 'vnet-1', flags: ['NO-CARRIER', 'BROADCAST', 'UP'], operstate: 'DOWN' }]))
      expect(await tap.hasCarrier('vnet-1')).toBe(false)

      execMock.mockResolvedValueOnce('[]')
      expect(await tap.hasCarrier('vnet-1')).toBe(false)

      execMock.mockResolvedValueOnce('not json')
      expect(await tap.hasCarrier('vnet-1')).toBe(false)

      execMock.mockRejectedValueOnce(new Error('ip failed'))
      expect(await tap.hasCarrier('vnet-1')).toBe(false)
    })

    it('returns only interfaces with the TAP prefix, or [] on bad JSON / command error', async () => {
      execMock.mockResolvedValueOnce(JSON.stringify([{ ifname: 'vnet-aaa' }, { ifname: 'eth0' }, { ifname: 'vnet-bbb' }]))
      expect(await tap.listAllTapDevices()).toEqual(['vnet-aaa', 'vnet-bbb'])

      execMock.mockResolvedValueOnce('bad-json')
      expect(await tap.listAllTapDevices()).toEqual([])

      execMock.mockRejectedValueOnce(new Error('fail'))
      expect(await tap.listAllTapDevices()).toEqual([])
    })
  })

  describe('isOrphaned, cleanupOrphanedTapDevices & getDeviceState', () => {
    it('classifies missing, active, non-persistent, detached stopped VM, and true orphan TAPs', async () => {
      // Missing
      execMock.mockRejectedValueOnce(new Error('not found'))
      expect(await tap.isOrphaned('vnet-1')).toBe(false)

      // Has carrier -> active
      execMock
        .mockResolvedValueOnce('exists')
        .mockResolvedValueOnce(JSON.stringify([{ flags: ['UP', 'LOWER_UP'], operstate: 'UP' }]))
      expect(await tap.isOrphaned('vnet-1')).toBe(false)

      // No carrier, not persistent
      execMock
        .mockResolvedValueOnce('exists')
        .mockResolvedValueOnce(JSON.stringify([{ flags: ['NO-CARRIER', 'UP'] }]))
        .mockResolvedValueOnce('5: vnet-1: <NO-CARRIER,UP> tun type tap persist off')
      expect(await tap.isOrphaned('vnet-1')).toBe(false)

      // Persistent, detached + admin DOWN (cleanly stopped VM) -> NOT orphaned
      execMock
        .mockResolvedValueOnce('exists')
        .mockResolvedValueOnce(JSON.stringify([{ flags: ['NO-CARRIER'] }]))
        .mockResolvedValueOnce('5: vnet-1: <BROADCAST,MULTICAST> state DOWN tun type tap persist on')
      expect(await tap.isOrphaned('vnet-1')).toBe(false)

      // Persistent + NO-CARRIER + still attached to bridge -> ORPHANED
      execMock
        .mockResolvedValueOnce('exists')
        .mockResolvedValueOnce(JSON.stringify([{ flags: ['NO-CARRIER', 'UP'] }]))
        .mockResolvedValueOnce('5: vnet-1: <NO-CARRIER,BROADCAST,UP> master virbr0 tun type tap persist on')
      expect(await tap.isOrphaned('vnet-1')).toBe(true)

      // Error reading -d link show -> false
      execMock
        .mockResolvedValueOnce('exists')
        .mockResolvedValueOnce(JSON.stringify([{ flags: ['NO-CARRIER'] }]))
        .mockRejectedValueOnce(new Error('EIO'))
      expect(await tap.isOrphaned('vnet-1')).toBe(false)
    })

    it('cleans up orphaned devices, counts failures, and protects freshly created TAPs (grace window B7)', async () => {
      // Empty list
      execMock.mockResolvedValueOnce('[]')
      expect(await tap.cleanupOrphanedTapDevices()).toEqual({ total: 0, cleaned: 0, failed: 0 })

      // Create a TAP to enter grace window
      execMock.mockImplementation((_cmd: string, args: string[]) => {
        if (args[0] === 'link' && args[1] === 'show') return Promise.reject(new Error('does not exist'))
        return Promise.resolve('')
      })
      const gracedTap = await tap.create('vm-grace')

      // Now scan: gracedTap (skipped), vnet-orphan1 (cleaned), vnet-orphan2 (del fails)
      execMock.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes('-j') && args.includes('tuntap')) {
          return Promise.resolve(JSON.stringify([
            { ifname: gracedTap },
            { ifname: 'vnet-orphan1' },
            { ifname: 'vnet-orphan2' }
          ]))
        }
        if (args[0] === '-j' && args[1] === 'link') {
          return Promise.resolve(JSON.stringify([{ flags: ['NO-CARRIER', 'UP'] }]))
        }
        if (args[0] === '-d' && args[1] === 'link') {
          return Promise.resolve('5: tap: <NO-CARRIER,UP> master virbr0 persist on')
        }
        if (args[0] === 'link' && args[1] === 'del' && args[2] === 'vnet-orphan2') {
          return Promise.reject(new Error('EPERM'))
        }
        return Promise.resolve('ok')
      })

      const stats = await tap.cleanupOrphanedTapDevices()
      expect(stats).toEqual({ total: 3, cleaned: 1, failed: 1 })
    })

    it('getDeviceState returns trimmed output or Error string', async () => {
      execMock.mockResolvedValueOnce('  5: vnet-1: <UP>  \n')
      expect(await tap.getDeviceState('vnet-1')).toBe('5: vnet-1: <UP>')

      execMock.mockRejectedValueOnce(new Error('not found'))
      expect(await tap.getDeviceState('vnet-1')).toBe('Error: not found')
    })
  })
})
