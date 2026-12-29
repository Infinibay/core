const execMock = jest.fn()
const execStdinMock = jest.fn()
jest.mock('@utils/commandExecutor', () => {
  const actual = jest.requireActual('@utils/commandExecutor')
  return {
    ...actual,
    CommandExecutor: jest.fn().mockImplementation(() => ({
      execute: execMock,
      executeWithStdin: execStdinMock
    }))
  }
})

jest.mock('../src/utils/retry', () => {
  const actual = jest.requireActual('../src/utils/retry')
  return {
    ...actual,
    sleep: jest.fn().mockResolvedValue(undefined),
    retryOnBusy: (fn: () => Promise<unknown>, opts?: Record<string, unknown>) =>
      actual.retryOnBusy(fn, { ...opts, initialDelayMs: 1, maxDelayMs: 2 })
  }
})

import { NftablesService } from '../src/network/NftablesService'
import { generateVMChainName } from '../src/types/firewall.types'

describe('NftablesService — flush, listChains, detach, cache, persistence & busy cleanup', () => {
  beforeEach(() => {
    execMock.mockReset()
    execStdinMock.mockReset()
    execMock.mockResolvedValue('')
    execStdinMock.mockResolvedValue('')
    ;(NftablesService as any).conntrackProbe = Promise.resolve()
    ;(NftablesService as any).bridgeConntrackSupported = true
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('flushVMRules flushes chain, clears cache, tolerates missing chain, and swallows unexpected errors', async () => {
    const svc = new NftablesService({ enablePersistence: false })
    await svc.flushVMRules('vm-flush-1')
    expect(execMock).toHaveBeenCalledWith('nft', [
      'flush', 'chain', 'bridge', 'infinization', generateVMChainName('vm-flush-1')
    ])

    execMock.mockRejectedValueOnce(new Error('No such chain'))
    await expect(svc.flushVMRules('vm-flush-2')).resolves.toBeUndefined()

    execMock.mockRejectedValueOnce(new Error('unexpected flush error'))
    await expect(svc.flushVMRules('vm-flush-3')).resolves.toBeUndefined()
  })

  it('listChains parses chain names, returns [] when table absent, and throws on real error', async () => {
    const svc = new NftablesService({ enablePersistence: false })
    execMock.mockResolvedValueOnce(
      'table bridge infinization {\n\tchain forward {\n\t}\n\tchain vm_abc123 {\n\t}\n}\n'
    )
    expect(await svc.listChains()).toEqual(['forward', 'vm_abc123'])

    execMock.mockRejectedValueOnce(new Error('No such table'))
    expect(await svc.listChains()).toEqual([])

    execMock.mockRejectedValueOnce(new Error('Operation not permitted'))
    await expect(svc.listChains()).rejects.toThrow(/Operation not permitted/)
  })

  it('detachJumpRules removes jumps and swallows errors (best-effort on stop)', async () => {
    const svc = new NftablesService({ enablePersistence: false })
    const chain = generateVMChainName('vm-detach')
    execMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === '-a' && args[1] === 'list') {
        return `oifname "vnet-1" jump ${chain} # handle 42\n`
      }
      return ''
    })
    await svc.detachJumpRules('vm-detach')
    expect(execMock).toHaveBeenCalledWith('nft', [
      'delete', 'rule', 'bridge', 'infinization', 'forward', 'handle', '42'
    ])

    jest.spyOn(svc as any, 'removeJumpRules').mockRejectedValueOnce(new Error('nft failed'))
    await expect(svc.detachJumpRules('vm-detach')).resolves.toBeUndefined()
  })

  it('clearRulesCache forces applyRulesIfChanged to re-apply identical rules', async () => {
    const svc = new NftablesService({ enablePersistence: false })
    execMock.mockResolvedValue('chain exists')

    const first = await svc.applyRulesIfChanged('vm-cache-1', 'vnet-1', [], [])
    expect(first.changed).toBe(true)

    const second = await svc.applyRulesIfChanged('vm-cache-1', 'vnet-1', [], [])
    expect(second.changed).toBe(false)

    svc.clearRulesCache('vm-cache-1')
    const third = await svc.applyRulesIfChanged('vm-cache-1', 'vnet-1', [], [])
    expect(third.changed).toBe(true)
  })

  it('exposes getPersistence(), forcePersist() success & throw, and persistToDiskIfEnabled()', async () => {
    const svc = new NftablesService({ enablePersistence: true })
    const persistence = svc.getPersistence()
    expect(persistence).toBeDefined()

    const exportSpy = jest.spyOn(persistence, 'exportToDisk')
      .mockResolvedValueOnce({ success: true, filePath: '/etc/nft', timestamp: new Date() })
      .mockResolvedValueOnce({ success: false, filePath: '/etc/nft', timestamp: new Date(), error: 'disk full' })
      .mockRejectedValueOnce(new Error('boom'))

    expect(await svc.forcePersist()).toEqual({ success: true, error: undefined })
    expect(await svc.forcePersist()).toEqual({ success: false, error: 'disk full' })
    expect(await svc.forcePersist()).toEqual({ success: false, error: 'boom' })

    // Trigger persistToDiskIfEnabled through applyRules (success, fail, throw — none should break applyRules)
    exportSpy
      .mockResolvedValueOnce({ success: true, filePath: '/etc/nft', timestamp: new Date() })
      .mockResolvedValueOnce({ success: false, filePath: '/etc/nft', timestamp: new Date(), error: 'e' })
      .mockRejectedValueOnce(new Error('e2'))

    await svc.applyRules('vm-p1', 'vnet-1', [], [])
    await svc.applyRules('vm-p2', 'vnet-1', [], [])
    await svc.applyRules('vm-p3', 'vnet-1', [], [])
    expect(exportSpy).toHaveBeenCalledTimes(6)
  })

  it('ensureUnderlayIngressFilter handles empty ports, empty peer IPs, and invalid IP filtering', async () => {
    const svc = new NftablesService({ enablePersistence: false })

    // Empty ports -> early no-op
    await svc.ensureUnderlayIngressFilter(['10.0.0.1'], [])
    expect(execMock).not.toHaveBeenCalled()

    // Empty / invalid IPs -> ensures table absent
    await svc.ensureUnderlayIngressFilter(['999.999.999.999', 'not-an-ip'], [4789])
    expect(execMock).toHaveBeenCalledWith('nft', ['-f', '-'], { stdin: 'add table inet infinibay_overlay\ndelete table inet infinibay_overlay' })

    // Valid IPs + ports
    await svc.ensureUnderlayIngressFilter(['10.0.0.2', '10.0.0.3'], [4789, 51820])
    const stdinCall = execMock.mock.calls.find(c => c[1]?.[0] === '-f' && String(c[2]?.stdin).includes('10.0.0.2'))
    expect(stdinCall).toBeDefined()
    expect(stdinCall![2].stdin).toContain('10.0.0.3')
  })

  it('removeVMChain handles non-existent chain gracefully and runs manual busy-chain fallback', async () => {
    const svc = new NftablesService({ enablePersistence: false })
    const chain = generateVMChainName('vm-rm-1')

    // Non-existent chain -> returns without error
    execMock.mockRejectedValueOnce(new Error('No such file or directory'))
    await expect(svc.removeVMChain('vm-rm-missing')).resolves.toBeUndefined()

    // Busy chain triggers manual orphan jump cleanup & retry delete after maxRetries=5
    let deleteAttempts = 0
    execMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === 'list' && args[1] === 'chain' && args[4] === chain) return `chain ${chain} {}`
      if (args[0] === '-a' && args[1] === 'list') {
        return deleteAttempts >= 5 ? `iifname "vnet-1" jump ${chain} # handle 77\n` : ''
      }
      if (args[0] === 'delete' && args[1] === 'chain') {
        deleteAttempts++
        if (deleteAttempts <= 5) throw new Error('Device or resource busy')
        return ''
      }
      return ''
    })

    await svc.removeVMChain('vm-rm-1')
    expect(execMock).toHaveBeenCalledWith('nft', [
      'delete', 'rule', 'bridge', 'infinization', 'forward', 'handle', '77'
    ])
  })
})
