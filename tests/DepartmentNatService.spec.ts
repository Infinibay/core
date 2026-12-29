/**
 * DepartmentNatService — idempotent masquerade, exact comment matching, init & removal tests.
 */
const execMock = jest.fn()
jest.mock('@utils/commandExecutor', () => ({
  CommandExecutor: jest.fn().mockImplementation(() => ({ execute: execMock }))
}))

import { DepartmentNatService } from '../src/network/DepartmentNatService'

describe('DepartmentNatService', () => {
  let svc: DepartmentNatService

  beforeEach(() => {
    execMock.mockReset()
    execMock.mockResolvedValue('')
    svc = new DepartmentNatService()
  })

  const addRuleCalls = () =>
    execMock.mock.calls.filter((c) => c[1]?.[0] === 'add' && c[1]?.[1] === 'rule')

  describe('initialize', () => {
    it('creates table/chain, enables ip_forward when 0, and is idempotent on repeat calls', async () => {
      execMock.mockImplementation((cmd: string, args: string[]) => {
        if (cmd === 'sysctl' && args[0] === 'net.ipv4.ip_forward') return Promise.resolve('net.ipv4.ip_forward = 0')
        return Promise.resolve('')
      })

      await svc.initialize()
      expect(execMock).toHaveBeenCalledWith('sysctl', ['-w', 'net.ipv4.ip_forward=1'])

      const callsAfterFirst = execMock.mock.calls.length
      await svc.initialize()
      expect(execMock.mock.calls.length).toBe(callsAfterFirst)
    })

    it('tolerates File exists for table/chain, skips sysctl -w when already 1, and tolerates sysctl errors', async () => {
      execMock.mockImplementation((cmd: string, args: string[]) => {
        if (cmd === 'nft' && args[0] === 'add' && args[1] === 'table') return Promise.reject(new Error('File exists'))
        if (cmd === 'nft' && args[0] === 'add' && args[1] === 'chain') return Promise.reject(new Error('File exists'))
        if (cmd === 'sysctl') return Promise.resolve('net.ipv4.ip_forward = 1')
        return Promise.resolve('')
      })

      await svc.initialize()
      expect(execMock).not.toHaveBeenCalledWith('sysctl', ['-w', 'net.ipv4.ip_forward=1'])

      const svc2 = new DepartmentNatService()
      execMock.mockImplementation((cmd: string) => {
        if (cmd === 'sysctl') return Promise.reject(new Error('sysctl unavailable'))
        return Promise.resolve('')
      })
      await expect(svc2.initialize()).resolves.toBeUndefined()
    })

    it('propagates non-File-exists errors during table/chain creation', async () => {
      execMock.mockRejectedValueOnce(new Error('Operation not permitted'))
      await expect(svc.initialize()).rejects.toThrow(/Operation not permitted/)

      const svc2 = new DepartmentNatService()
      execMock
        .mockResolvedValueOnce('') // add table ok
        .mockRejectedValueOnce(new Error('chain error'))
      await expect(svc2.initialize()).rejects.toThrow(/chain error/)
    })
  })

  describe('addMasquerade', () => {
    it('does NOT add a second masquerade rule when one already exists (idempotent)', async () => {
      execMock.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes('list') && args.includes('chain')) {
          return Promise.resolve('chain postrouting { ip saddr 10.0.0.0/24 masquerade comment "dept-infinibr-abc" }')
        }
        return Promise.resolve('')
      })

      await svc.addMasquerade('10.0.0.0/24', 'infinibr-abc')
      expect(addRuleCalls().length).toBe(0)
    })

    it('adds the masquerade rule exactly once when none exists', async () => {
      execMock.mockResolvedValue('')
      await svc.addMasquerade('10.0.0.0/24', 'infinibr-xyz')
      expect(addRuleCalls().length).toBe(1)
    })

    it('does NOT treat a prefix-sharing bridge as already present (exact comment match)', async () => {
      execMock.mockImplementation((_cmd: string, args: string[]) => {
        if (args.includes('list') && args.includes('chain')) {
          return Promise.resolve('chain postrouting { masquerade comment "dept-infinibr-abc123" }')
        }
        return Promise.resolve('')
      })
      await svc.addMasquerade('10.0.0.0/24', 'infinibr-abc')
      expect(addRuleCalls().length).toBe(1)
    })

    it('rejects invalid subnet or bridge name before issuing any nft command', async () => {
      await expect(svc.addMasquerade('not-a-subnet', 'infinibr-x')).rejects.toThrow(/Invalid IPv4 subnet/)
      await expect(svc.addMasquerade('10.0.0.0/24', 'bad bridge!')).rejects.toThrow(/Invalid bridge name/)
      expect(execMock).not.toHaveBeenCalled()
    })

    it('wraps nft add rule failures', async () => {
      execMock.mockImplementation((_cmd: string, args: string[]) => {
        if (args[0] === 'add' && args[1] === 'rule') return Promise.reject(new Error('nft add fail'))
        return Promise.resolve('')
      })
      await expect(svc.addMasquerade('10.0.0.0/24', 'infinibr-err')).rejects.toThrow(/Failed to add masquerade/)
    })
  })

  describe('removeMasquerade, hasMasquerade, listMasqueradeRules', () => {
    it('deletes only the exact matching comment handle and ignores prefix collisions', async () => {
      execMock.mockImplementation((_cmd: string, args: string[]) => {
        if (args[0] === '-a' && args[1] === 'list') {
          return Promise.resolve([
            'ip saddr 10.0.1.0/24 oifname != "br-a1" masquerade comment "dept-br-a1" # handle 10',
            'ip saddr 10.0.2.0/24 oifname != "br-a" masquerade comment "dept-br-a" # handle 22'
          ].join('\n'))
        }
        return Promise.resolve('')
      })

      await svc.removeMasquerade('br-a')
      expect(execMock).toHaveBeenCalledWith('nft', [
        'delete', 'rule', 'ip', 'infinibay_nat', 'postrouting', 'handle', '22'
      ])
      expect(execMock).not.toHaveBeenCalledWith('nft', [
        'delete', 'rule', 'ip', 'infinibay_nat', 'postrouting', 'handle', '10'
      ])
    })

    it('tolerates missing chain during removeMasquerade and throws on real nft errors', async () => {
      execMock.mockImplementation((_cmd: string, args: string[]) => {
        if (args[0] === '-a' && args[1] === 'list') return Promise.reject(new Error('No such file or directory'))
        return Promise.resolve('')
      })
      await expect(svc.removeMasquerade('br-a')).resolves.toBeUndefined()

      execMock.mockImplementation((_cmd: string, args: string[]) => {
        if (args[0] === '-a' && args[1] === 'list') return Promise.reject(new Error('EPERM'))
        return Promise.resolve('')
      })
      await expect(svc.removeMasquerade('br-a')).rejects.toThrow(/Failed to remove masquerade/)
    })

    it('hasMasquerade returns false on nft error and listMasqueradeRules parses all department bridges', async () => {
      execMock.mockRejectedValueOnce(new Error('no chain'))
      expect(await svc.hasMasquerade('br-a')).toBe(false)

      execMock.mockResolvedValueOnce(
        'rule 1 comment "dept-br-1" # handle 1\nrule 2 comment "dept-br-2" # handle 2\n'
      )
      expect(await svc.listMasqueradeRules()).toEqual(['br-1', 'br-2'])

      execMock.mockRejectedValueOnce(new Error('no chain'))
      expect(await svc.listMasqueradeRules()).toEqual([])
    })
  })
})
