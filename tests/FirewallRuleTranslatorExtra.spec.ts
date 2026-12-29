import { FirewallRuleTranslator, FirewallTranslationError } from '../src/network/FirewallRuleTranslator'
import { FirewallRuleInput, NftablesErrorCode } from '../src/types/firewall.types'

function makeRule (overrides: Partial<FirewallRuleInput> = {}): FirewallRuleInput {
  return {
    id: 'r-1',
    name: 'Allow Web',
    action: 'ACCEPT',
    direction: 'IN',
    priority: 100,
    protocol: 'tcp',
    connectionState: { new: true, established: true },
    ...overrides
  }
}

describe('FirewallRuleTranslator — full translation & validation coverage', () => {
  it('translates complete TCP/UDP/ICMP/ALL rules with IPs, masks, port ranges, states & sanitized comments', () => {
    const tcpTokens = FirewallRuleTranslator.translateToTokens(makeRule({
      name: 'Allow "Web" \\ line\nbreak\t' + 'x'.repeat(80),
      direction: 'OUT',
      protocol: 'tcp',
      srcIpAddr: '10.0.0.1',
      srcIpMask: '255.255.255.0',
      dstIpAddr: '192.168.1.0',
      dstIpMask: '24',
      srcPortStart: 1024,
      srcPortEnd: 65535,
      dstPortStart: 443,
      dstPortEnd: 443,
      connectionState: { new: true, established: true, related: true, invalid: true },
      action: 'ACCEPT'
    }), 'vnet-abc1')

    expect(tcpTokens).toEqual([
      'iifname', '"vnet-abc1"',
      'ip', 'protocol', 'tcp',
      'ip', 'saddr', '10.0.0.1/24',
      'ip', 'daddr', '192.168.1.0/24',
      'tcp', 'sport', '1024-65535',
      'tcp', 'dport', '443',
      'ct', 'state', '{ established, new, related, invalid }',
      'accept',
      'comment', expect.stringMatching(/^"Allow 'Web' \/ line break x+"$/)
    ])

    // Single port range end + single connectionState + bare IPs (no mask) + REJECT
    const udpTokens = FirewallRuleTranslator.translateToTokens(makeRule({
      direction: 'IN',
      protocol: 'udp',
      srcIpAddr: '10.0.0.5',
      dstIpAddr: '10.0.0.6',
      srcPortStart: 53,
      dstPortStart: 5000,
      dstPortEnd: 5100,
      connectionState: { established: true },
      action: 'REJECT'
    }), 'vnet-abc1')
    expect(udpTokens).toContain('oifname')
    expect(udpTokens).toContain('53')
    expect(udpTokens).toContain('5000-5100')
    expect(udpTokens).toContain('reject')
    expect(udpTokens).toContain('established')

    // ICMP & ALL protocols
    const icmpTokens = FirewallRuleTranslator.translateToTokens(makeRule({
      protocol: 'icmp',
      connectionState: {} as any,
      action: 'DROP'
    }), 'vnet-abc1')
    expect(icmpTokens).toContain('icmp')
    expect(icmpTokens).toContain('drop')

    const allTokens = FirewallRuleTranslator.translateToTokens(makeRule({
      protocol: 'all',
      connectionState: undefined
    }), 'vnet-abc1')
    expect(allTokens).not.toContain('protocol')
  })

  it('rejects every invalid rule shape with structured FirewallTranslationError codes', () => {
    const expectCode = (fn: () => unknown, code: NftablesErrorCode) => {
      try {
        fn()
        fail(`expected throw with ${code}`)
      } catch (err) {
        expect(err).toBeInstanceOf(FirewallTranslationError)
        expect((err as FirewallTranslationError).code).toBe(code)
      }
    }

    expectCode(() => FirewallRuleTranslator.translateToTokens(makeRule(), 'bad tap!'), NftablesErrorCode.RULE_INVALID)
    expectCode(() => FirewallRuleTranslator.translateDirectionToTokens('INOUT' as any, 'vnet-1'), NftablesErrorCode.RULE_INVALID)
    expectCode(() => FirewallRuleTranslator.translateProtocolToTokens('sctp' as any), NftablesErrorCode.UNSUPPORTED_PROTOCOL)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ name: '' })), NftablesErrorCode.RULE_INVALID)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ action: '' as any })), NftablesErrorCode.RULE_INVALID)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ action: 'JUMP' as any })), NftablesErrorCode.RULE_INVALID)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ direction: '' as any })), NftablesErrorCode.RULE_INVALID)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ protocol: 'gre' })), NftablesErrorCode.UNSUPPORTED_PROTOCOL)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ srcPortEnd: 80 })), NftablesErrorCode.INVALID_PORT_RANGE)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ dstPortEnd: 80 })), NftablesErrorCode.INVALID_PORT_RANGE)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ srcPortStart: 90, srcPortEnd: 80 })), NftablesErrorCode.INVALID_PORT_RANGE)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ dstPortStart: 90, dstPortEnd: 80 })), NftablesErrorCode.INVALID_PORT_RANGE)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ dstPortStart: 70000 })), NftablesErrorCode.INVALID_PORT_RANGE)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ protocol: 'icmp', dstPortStart: 80 })), NftablesErrorCode.RULE_INVALID)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ srcIpAddr: '999.1.1.1' })), NftablesErrorCode.INVALID_IP_ADDRESS)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ dstIpAddr: 'bad-ip' })), NftablesErrorCode.INVALID_IP_ADDRESS)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ srcIpMask: '255.0.255.0' })), NftablesErrorCode.INVALID_SUBNET_MASK)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ dstIpMask: '33' })), NftablesErrorCode.INVALID_SUBNET_MASK)
    expectCode(() => FirewallRuleTranslator.validateRule(makeRule({ connectionState: { bogus: true } as any })), NftablesErrorCode.RULE_INVALID)
  })

  it('validates CIDR and subnet masks (contiguous vs non-contiguous)', () => {
    expect(FirewallRuleTranslator.isValidCidr('10.0.0.0/24')).toBe(true)
    expect(FirewallRuleTranslator.isValidCidr('10.0.0.0')).toBe(false)
    expect(FirewallRuleTranslator.isValidCidr('999.0.0.0/24')).toBe(false)
    expect(FirewallRuleTranslator.isValidCidr('10.0.0.0/33')).toBe(false)

    expect(FirewallRuleTranslator.isValidSubnetMask('24')).toBe(true)
    expect(FirewallRuleTranslator.isValidSubnetMask('255.255.240.0')).toBe(true)
    expect(FirewallRuleTranslator.isValidSubnetMask('255.128.1.0')).toBe(false)
    expect(FirewallRuleTranslator.isValidSubnetMask('255.123.0.0')).toBe(false)
    expect(FirewallRuleTranslator.isValidSubnetMask('255.255.255')).toBe(false)
    expect(FirewallRuleTranslator.isValidSubnetMask('abc')).toBe(false)
  })
})
