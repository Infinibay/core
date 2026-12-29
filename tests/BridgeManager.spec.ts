/**
 * BridgeManager — input validation + full bridge lifecycle & IP management tests.
 */
const execMock = jest.fn()
jest.mock('@utils/commandExecutor', () => ({
  CommandExecutor: jest.fn().mockImplementation(() => ({ execute: execMock }))
}))

import { BridgeManager } from '../src/network/BridgeManager'

describe('BridgeManager', () => {
  let bridge: BridgeManager

  beforeEach(() => {
    execMock.mockReset()
    execMock.mockResolvedValue('')
    bridge = new BridgeManager()
  })

  describe('input validation', () => {
    it('rejects a bridge name with unsafe characters before issuing any command', async () => {
      await expect(bridge.create('bad name!')).rejects.toThrow(/Invalid bridge name/)
      expect(execMock).not.toHaveBeenCalled()
    })

    it('rejects a bridge name longer than the 15-char interface limit', async () => {
      await expect(bridge.create('infinibr-toolongxx')).rejects.toThrow(/Invalid bridge name/)
    })

    it('rejects a malformed CIDR in assignIP and removeIP', async () => {
      await expect(bridge.assignIP('infinibr-x', 'not-cidr')).rejects.toThrow(/Invalid IPv4/)
      await expect(bridge.assignIP('infinibr-x', '999.1.1.1/24')).rejects.toThrow(/Invalid IPv4/)
      await expect(bridge.assignIP('infinibr-x', '10.0.0.1/40')).rejects.toThrow(/Invalid IPv4/)
      await expect(bridge.removeIP('infinibr-x', 'bad')).rejects.toThrow(/Invalid IPv4/)
    })

    it('accepts a valid bridge name + CIDR', async () => {
      await expect(bridge.assignIP('infinibr-abc', '10.10.100.1/24')).resolves.toBeUndefined()
    })
  })

  describe('exists, create, destroy, disableChecksumOffloading', () => {
    it('checks bridge existence', async () => {
      execMock.mockResolvedValueOnce('10: virbr0: <BROADCAST>')
      expect(await bridge.exists('virbr0')).toBe(true)

      execMock.mockRejectedValueOnce(new Error('Device "virbr0" does not exist.'))
      expect(await bridge.exists('virbr0')).toBe(false)
    })

    it('creates a bridge, brings it up, and disables tx checksum offloading', async () => {
      // exists -> false
      execMock.mockRejectedValueOnce(new Error('not found'))
      execMock.mockResolvedValue('')

      await bridge.create('br-dept1')

      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'add', 'name', 'br-dept1', 'type', 'bridge'])
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'set', 'br-dept1', 'up'])
      expect(execMock).toHaveBeenCalledWith('ethtool', ['-K', 'br-dept1', 'tx', 'off'])
    })

    it('throws if bridge already exists', async () => {
      execMock.mockResolvedValueOnce('br-dept1 exists')
      await expect(bridge.create('br-dept1')).rejects.toThrow(/already exists/)
    })

    it('rolls back partially created bridge if bringing it up fails', async () => {
      execMock
        .mockRejectedValueOnce(new Error('not found')) // exists()
        .mockResolvedValueOnce('') // ip link add
        .mockRejectedValueOnce(new Error('RTNETLINK failed')) // ip link set up
        .mockResolvedValueOnce('') // rollback ip link delete

      await expect(bridge.create('br-fail')).rejects.toThrow(/Failed to create bridge br-fail/)
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'delete', 'br-fail'])
    })

    it('still throws original creation error even if rollback fails', async () => {
      execMock
        .mockRejectedValueOnce(new Error('not found'))
        .mockResolvedValueOnce('')
        .mockRejectedValueOnce(new Error('up failed'))
        .mockRejectedValueOnce(new Error('rollback failed'))

      await expect(bridge.create('br-fail2')).rejects.toThrow(/up failed/)
    })

    it('tolerates ethtool failure in disableChecksumOffloading', async () => {
      execMock.mockRejectedValueOnce(new Error('ethtool not found'))
      await expect(bridge.disableChecksumOffloading('br-dept1')).resolves.toBeUndefined()
    })

    it('destroys a bridge, tolerates missing bridge, and throws on real errors', async () => {
      await bridge.destroy('br-dept1')
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'set', 'br-dept1', 'down'])
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'del', 'br-dept1'])

      execMock.mockRejectedValueOnce(new Error('Cannot find device "br-missing"'))
      await expect(bridge.destroy('br-missing')).resolves.toBeUndefined()

      execMock.mockRejectedValueOnce(new Error('Operation not permitted'))
      await expect(bridge.destroy('br-perm')).rejects.toThrow(/Failed to destroy bridge/)
    })
  })

  describe('interfaces & IPs', () => {
    it('attaches and detaches interfaces with validation and error handling', async () => {
      // addInterface success
      execMock.mockResolvedValueOnce('exists').mockResolvedValueOnce('')
      await bridge.addInterface('virbr0', 'vnet-1')
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'set', 'vnet-1', 'master', 'virbr0'])

      // addInterface missing bridge
      execMock.mockRejectedValueOnce(new Error('not found'))
      await expect(bridge.addInterface('virbr0', 'vnet-1')).rejects.toThrow(/does not exist/)

      // addInterface exec error
      execMock.mockResolvedValueOnce('exists').mockRejectedValueOnce(new Error('EBUSY'))
      await expect(bridge.addInterface('virbr0', 'vnet-1')).rejects.toThrow(/Failed to add interface/)

      // removeInterface success, missing device graceful, real error
      execMock.mockResolvedValueOnce('')
      await bridge.removeInterface('virbr0', 'vnet-1')
      expect(execMock).toHaveBeenCalledWith('ip', ['link', 'set', 'vnet-1', 'nomaster'])

      execMock.mockRejectedValueOnce(new Error('No such device'))
      await expect(bridge.removeInterface('virbr0', 'vnet-gone')).resolves.toBeUndefined()

      execMock.mockRejectedValueOnce(new Error('EPERM'))
      await expect(bridge.removeInterface('virbr0', 'vnet-err')).rejects.toThrow(/Failed to remove interface/)
    })

    it('parses listInterfaces output and returns [] on error', async () => {
      execMock.mockResolvedValueOnce(
        '5: vnet-abc123@if2: <BROADCAST,UP> mtu 1500\n    link/ether aa:bb:cc:dd:ee:ff\n6: tap0: <BROADCAST,UP> mtu 1500\n'
      )
      expect(await bridge.listInterfaces('virbr0')).toEqual(['vnet-abc123', 'tap0'])

      execMock.mockRejectedValueOnce(new Error('no bridge'))
      expect(await bridge.listInterfaces('virbr0')).toEqual([])
    })

    it('handles assignIP already-exists, removeIP not-found, and real errors', async () => {
      execMock.mockRejectedValueOnce(new Error('RTNETLINK answers: File exists'))
      await expect(bridge.assignIP('virbr0', '10.0.0.1/24')).resolves.toBeUndefined()

      execMock.mockRejectedValueOnce(new Error('Operation not permitted'))
      await expect(bridge.assignIP('virbr0', '10.0.0.1/24')).rejects.toThrow(/Failed to assign IP/)

      execMock.mockResolvedValueOnce('')
      await bridge.removeIP('virbr0', '10.0.0.1/24')
      expect(execMock).toHaveBeenCalledWith('ip', ['addr', 'del', '10.0.0.1/24', 'dev', 'virbr0'])

      execMock.mockRejectedValueOnce(new Error('RTNETLINK answers: Cannot assign requested address'))
      await expect(bridge.removeIP('virbr0', '10.0.0.1/24')).resolves.toBeUndefined()

      execMock.mockRejectedValueOnce(new Error('EPERM'))
      await expect(bridge.removeIP('virbr0', '10.0.0.1/24')).rejects.toThrow(/Failed to remove IP/)
    })

    it('parses getIPs output and returns [] on error', async () => {
      execMock.mockResolvedValueOnce(
        '3: virbr0: <BROADCAST>\n    inet 10.10.100.1/24 brd 10.10.100.255 scope global virbr0\n    inet 192.168.122.1/24 scope global virbr0\n    inet6 fe80::1/64 scope link\n'
      )
      expect(await bridge.getIPs('virbr0')).toEqual(['10.10.100.1/24', '192.168.122.1/24'])

      execMock.mockRejectedValueOnce(new Error('not found'))
      expect(await bridge.getIPs('virbr0')).toEqual([])
    })
  })
})
