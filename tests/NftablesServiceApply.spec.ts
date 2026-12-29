/**
 * NftablesService.applyRules — atomic, fail-closed rule application (audit B1/B2/B9/T3).
 * The CommandExecutor is mocked so we can inspect the exact `nft -f -` transaction.
 */
const execMock = jest.fn()
jest.mock('@utils/commandExecutor', () => ({
  CommandExecutor: jest.fn().mockImplementation(() => ({ execute: execMock }))
}))

import { NftablesService } from '../src/network/NftablesService'

/**
 * The bridge-conntrack probe (audit MF-5) is memoized on PROCESS-WIDE statics and now
 * runs once on the first apply of any instance. Reset that shared state before each test
 * so every test's first applyRules() re-runs the probe deterministically (it succeeds
 * here because the default mock resolves every nft call). Reaches the private statics via
 * an indexed cast (test-only).
 */
function resetConntrackStatics (): void {
  const s = NftablesService as unknown as {
    conntrackProbe?: Promise<void>
    bridgeConntrackSupported: boolean | null
    bridgeConntrackMode: 'fail' | 'degrade'
  }
  s.conntrackProbe = undefined
  s.bridgeConntrackSupported = null
  s.bridgeConntrackMode = 'fail'
}

/** True for the one-time MF-5 conntrack PROBE transaction (throwaway infz_ctprobe chain). */
function isProbeRuleset (stdin?: string): boolean {
  return (stdin ?? '').includes('infz_ctprobe')
}

describe('NftablesService.applyRules', () => {
  let svc: NftablesService

  beforeEach(() => {
    execMock.mockReset()
    // Default: chainExists (`nft list chain`) succeeds and `nft -f -` succeeds.
    execMock.mockResolvedValue('')
    resetConntrackStatics()
    svc = new NftablesService({ enablePersistence: false })
  })

  /**
   * Finds the atomic VM-apply `nft -f -` invocation and returns its stdin ruleset,
   * skipping the one-time conntrack PROBE transaction (MF-5) so assertions target the
   * real per-VM apply rather than the throwaway probe.
   */
  function appliedRuleset (): string | undefined {
    const call = execMock.mock.calls.find(
      (c) => c[1] && c[1][0] === '-f' && c[1][1] === '-' && !isProbeRuleset(c[2]?.stdin))
    return call?.[2]?.stdin
  }

  it('applies the whole ruleset in ONE `nft -f -` transaction (flush + terminal drop)', async () => {
    await svc.applyRules('vm-1', 'vnet-1', [], [], 'drop')
    const ruleset = appliedRuleset()
    expect(ruleset).toBeDefined()
    expect(ruleset).toContain('flush chain')
    expect(ruleset).toMatch(/add rule .* drop comment "infinization-default-drop"/)
    // And the VM apply itself really was a single transaction (one -f - call), excluding
    // the one-time MF-5 conntrack probe transaction.
    const applyTransactions = execMock.mock.calls.filter(
      (c) => c[1]?.[0] === '-f' && !isProbeRuleset(c[2]?.stdin))
    expect(applyTransactions.length).toBe(1)
  })

  it('uses a terminal ACCEPT for an ALLOW_ALL (default-allow) policy', async () => {
    await svc.applyRules('vm-1', 'vnet-1', [], [], 'accept')
    expect(appliedRuleset()).toMatch(/add rule .* accept comment "infinization-default-accept"/)
  })

  it('defaults to fail-closed `drop` when no policy is given', async () => {
    await svc.applyRules('vm-1', 'vnet-1', [], [])
    expect(appliedRuleset()).toMatch(/default-drop/)
  })

  it('is FAIL-CLOSED: if nft rejects the transaction, applyRules throws (chain keeps old rules)', async () => {
    execMock.mockImplementation((_cmd: string, args: string[], opts?: { stdin?: string }) => {
      // Let the one-time MF-5 conntrack probe SUCCEED so this test exercises the actual
      // per-VM apply-transaction rollback (not a probe failure).
      if (args[0] === '-f' && isProbeRuleset(opts?.stdin)) return Promise.resolve('')
      if (args[0] === '-f') return Promise.reject(new Error('nft: syntax error, rolled back'))
      return Promise.resolve('')
    })
    await expect(svc.applyRules('vm-1', 'vnet-1', [], [], 'drop')).rejects.toThrow()
  })

  it('counts an untranslatable rule as failed but still installs the terminal drop', async () => {
    const badRule = { id: 'b', name: 'bad', action: 'ACCEPT', direction: 'IN', protocol: 'igmp', priority: 100 } as any
    const result = await svc.applyRules('vm-1', 'vnet-1', [badRule], [], 'drop')
    expect(result.failedRules).toBeGreaterThan(0)
    expect(appliedRuleset()).toMatch(/drop comment "infinization-default-drop"/)
  })

  it('splits a department INOUT rule when overridden by a single-direction VM rule (keeps opposite direction blocked)', async () => {
    const deptInOut = {
      id: 'dept-1',
      name: 'block-db',
      action: 'DROP',
      direction: 'INOUT',
      protocol: 'tcp',
      dstPortStart: 5432,
      dstPortEnd: 5432,
      priority: 100,
      enabled: true
    } as any
    const vmOutOverride = {
      id: 'vm-1',
      name: 'allow-db-out',
      action: 'ACCEPT',
      direction: 'OUT',
      protocol: 'tcp',
      dstPortStart: 5432,
      dstPortEnd: 5432,
      priority: 100,
      enabled: true,
      overridesDept: true
    } as any

    await svc.applyRules('vm-1', 'vnet-1', [deptInOut], [vmOutOverride], 'drop')
    const ruleset = appliedRuleset()!
    expect(ruleset).toBeDefined()
    // VM OUT override produces an ACCEPT rule for egress (iifname "vnet-1")
    expect(ruleset).toMatch(/iifname "vnet-1".*tcp dport 5432.*accept comment "allow-db-out"/)
    // Opposite IN direction from the split department INOUT rule must remain DROP (oifname "vnet-1")
    expect(ruleset).toMatch(/oifname "vnet-1".*tcp dport 5432.*drop comment "block-db"/)
    // Overridden OUT half of the department INOUT rule must NOT remain emitted
    expect(ruleset).not.toMatch(/iifname "vnet-1".*drop comment "block-db"/)
  })

  it('applyRulesIfChanged acquires chainLock cleanly without deadlocking and skips identical reapply', async () => {
    const first = await svc.applyRulesIfChanged('vm-1', 'vnet-1', [], [], 'drop')
    const second = await svc.applyRulesIfChanged('vm-1', 'vnet-1', [], [], 'drop')
    expect(first.changed).toBe(true)
    expect(second.changed).toBe(false)
  })

  it('ensureUnderlayIngressFilter serializes concurrent calls via chainLock', async () => {
    const events: string[] = []
    execMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === '-f') {
        events.push('start')
        await new Promise((r) => setTimeout(r, 15))
        events.push('end')
      }
      return ''
    })

    await Promise.all([
      svc.ensureUnderlayIngressFilter(['10.0.0.2'], [4789]),
      svc.ensureUnderlayIngressFilter(['10.0.0.2'], [4789])
    ])

    // Serialized: each transaction must finish ('end') before the next begins ('start')
    expect(events).toEqual(['start', 'end', 'start', 'end'])
  })

  it('removeVMChainByNameUnlocked cleans up jump rules across forward, input, and output chains', async () => {
    const listCalls: string[] = []
    const deletedChains: string[] = []
    execMock.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === '-a' && args[1] === 'list' && args[2] === 'chain') {
        const chain = args[5]
        listCalls.push(chain)
        if (chain === 'forward' || chain === 'input' || chain === 'output') {
          return `table bridge infinization {\n  chain ${chain} {\n    iifname "vnet-1" jump vm_test1 # handle 77\n  }\n}`
        }
        return ''
      }
      if (args[0] === 'delete' && args[1] === 'rule') {
        deletedChains.push(args[4])
        return ''
      }
      if (args[0] === '-f') {
        // Force the busy-chain fallback path once so manual multi-chain handle deletion runs
        if (deletedChains.length === 0) throw new Error('Device or resource busy')
        return ''
      }
      return ''
    })

    await (svc as any).removeVMChainByNameUnlocked('vm_test1')

    expect(deletedChains).toEqual(expect.arrayContaining(['forward', 'input', 'output']))
    expect(listCalls).toEqual(expect.arrayContaining(['forward', 'input', 'output']))
  })
})
