import { OverlayManager, UnderlayIngressFilter } from '../src/network/OverlayManager'
import { BridgeManager } from '../src/network/BridgeManager'
import { CommandExecutor } from '../src/utils/commandExecutor'
import type { OverlaySelfIdentity, OverlaySegmentSpec } from '../src/types/overlay.types'

describe('OverlayManager — validation, drift recreation, gateway removal & ingress union', () => {
  const selfIdentity: OverlaySelfIdentity = {
    vtepIp: '10.200.0.1',
    wgPrivateKeyPath: '/etc/infinibay/wg.key',
    wgListenPort: 51820
  }

  let execMock: jest.Mock
  let bridgeMock: jest.Mocked<BridgeManager>
  let ingressMock: jest.Mocked<UnderlayIngressFilter>

  beforeEach(() => {
    execMock = jest.fn().mockResolvedValue('')
    bridgeMock = {
      exists: jest.fn().mockResolvedValue(false),
      create: jest.fn().mockResolvedValue(undefined),
      addInterface: jest.fn().mockResolvedValue(undefined),
      assignIP: jest.fn().mockResolvedValue(undefined)
    } as unknown as jest.Mocked<BridgeManager>
    ingressMock = {
      ensureUnderlayIngressFilter: jest.fn().mockResolvedValue(undefined)
    }
  })

  afterEach(() => {
    delete process.env.INFINIZATION_OVERLAY_INGRESS_FILTER
  })

  const baseSpec = (overrides: Partial<OverlaySegmentSpec> = {}): OverlaySegmentSpec => ({
    deptId: 'dept-1',
    bridgeName: 'infinibr-abc123',
    vni: 1001,
    mtu: 1400,
    gatewayCidr: '10.10.1.1/24',
    isGatewayOwner: true,
    peers: [
      { nodeId: 'n2', vtepIp: '10.200.0.2', wgPubKey: 'PUBKEY2', wgEndpoint: '192.168.1.2:51820' }
    ],
    ...overrides
  })

  it('reports isConfigured=false and throws when self identity is missing', async () => {
    const unconfigured = new OverlayManager(undefined, bridgeMock, { execute: execMock } as unknown as CommandExecutor)
    expect(unconfigured.isConfigured).toBe(false)
    await expect(unconfigured.ensureSegment(baseSpec())).rejects.toThrow(/Overlay is not configured/)
    await expect(unconfigured.setPeers('dept-1', 'infinibr-abc', [])).rejects.toThrow(/Overlay is not configured/)
  })

  it('rejects invalid bridge names, vnet-* prefix, invalid VNI, invalid MTU, invalid CIDR, and invalid peer params', async () => {
    const mgr = new OverlayManager(selfIdentity, bridgeMock, { execute: execMock } as unknown as CommandExecutor)
    expect(mgr.isConfigured).toBe(true)

    await expect(mgr.ensureSegment(baseSpec({ bridgeName: 'bad name!' }))).rejects.toThrow(/Invalid bridge name/)
    await expect(mgr.ensureSegment(baseSpec({ bridgeName: 'vnet-1234' }))).rejects.toThrow(/Refusing overlay bridge named like a TAP/)
    await expect(mgr.ensureSegment(baseSpec({ vni: 0 }))).rejects.toThrow(/Invalid VNI/)
    await expect(mgr.ensureSegment(baseSpec({ mtu: 100 }))).rejects.toThrow(/Invalid overlay MTU/)
    await expect(mgr.ensureSegment(baseSpec({ gatewayCidr: 'bad-cidr' }))).rejects.toThrow(/Invalid gateway CIDR/)

    await expect(mgr.setPeers('d1', 'infinibr-a', [
      { nodeId: 'n2', vtepIp: '999.0.0.1', wgPubKey: 'K', wgEndpoint: '1.2.3.4:51820' }
    ])).rejects.toThrow(/Invalid peer vtepIp/)

    await expect(mgr.setPeers('d1', 'infinibr-a', [
      { nodeId: 'n2', vtepIp: '10.200.0.2', wgPubKey: 'bad key', wgEndpoint: '1.2.3.4:51820' }
    ])).rejects.toThrow(/Invalid peer wgPubKey/)

    await expect(mgr.setPeers('d1', 'infinibr-a', [
      { nodeId: 'n2', vtepIp: '10.200.0.2', wgPubKey: 'KEY', wgEndpoint: 'bad endpoint' }
    ])).rejects.toThrow(/Invalid peer wgEndpoint/)

    const badSelf = new OverlayManager(
      { ...selfIdentity, wgListenPort: 70000 },
      bridgeMock,
      { execute: execMock } as unknown as CommandExecutor
    )
    await expect(badSelf.setPeers('d1', 'infinibr-a', [])).rejects.toThrow(/Invalid WireGuard listen port/)
  })

  it('recreates drifted VXLAN device, removes stale gateway on non-owner, and updates ingress filter union (IPv4 + IPv6)', async () => {
    process.env.INFINIZATION_OVERLAY_INGRESS_FILTER = '1'
    let vxlanExists = true
    let vxlanWasRecreated = false
    execMock.mockImplementation(async (cmd: string, args: string[]) => {
      if (cmd === 'ip' && args[0] === 'link' && args[1] === 'show' && args[2] === 'infivx-abc123') {
        if (!vxlanExists) throw new Error('does not exist')
        return 'infivx-abc123'
      }
      if (cmd === 'ip' && args[0] === '-d' && args[1] === 'link' && args[2] === 'show') {
        return 'vxlan id 9999 local 10.200.0.1 dstport 4789' // drifted VNI!
      }
      if (cmd === 'ip' && args[0] === 'link' && args[1] === 'del' && args[2] === 'infivx-abc123') {
        vxlanExists = false
        vxlanWasRecreated = true
        return ''
      }
      if (cmd === 'ip' && args[0] === 'link' && args[1] === 'add' && args[2] === 'infivx-abc123') {
        vxlanExists = true
        return ''
      }
      if (cmd === 'ip' && args[0] === 'addr' && args[1] === 'add') {
        throw new Error('RTNETLINK answers: File exists')
      }
      if (cmd === 'ip' && args[0] === 'addr' && args[1] === 'del') {
        throw new Error('Cannot assign requested address')
      }
      if (cmd === 'wg' && args[0] === 'show') return 'PUBKEY2\nSTALEKEY\n'
      if (cmd === 'bridge' && args[0] === 'fdb' && args[1] === 'show') {
        return '00:00:00:00:00:00 dst 10.200.0.99 self permanent\n'
      }
      return ''
    })

    const mgr = new OverlayManager(selfIdentity, bridgeMock, { execute: execMock } as unknown as CommandExecutor, ingressMock)
    await mgr.ensureSegment(baseSpec({
      isGatewayOwner: false,
      peers: [
        { nodeId: 'n2', vtepIp: '10.200.0.2', wgPubKey: 'PUBKEY2', wgEndpoint: '[2001:db8::2]:51820' }
      ]
    }))

    expect(vxlanWasRecreated).toBe(true)
    expect(execMock).toHaveBeenCalledWith('wg', ['set', 'infiwg', 'peer', 'STALEKEY', 'remove'], { expectNonZeroExit: true })
    expect(execMock).toHaveBeenCalledWith('bridge', ['fdb', 'del', '00:00:00:00:00:00', 'dev', 'infivx-abc123', 'dst', '10.200.0.99'], { expectNonZeroExit: true })
    expect(ingressMock.ensureUnderlayIngressFilter).toHaveBeenCalledWith(
      expect.arrayContaining(['2001:db8::2', '10.200.0.2']),
      [4789, 51820]
    )

    // destroySegment cleans up existing vxlan & prunes WG peer & drops from ingress union
    vxlanExists = true
    await mgr.destroySegment('dept-1', 'infinibr-abc123')
    expect(execMock).toHaveBeenCalledWith('ip', ['link', 'del', 'infivx-abc123'])
    expect(ingressMock.ensureUnderlayIngressFilter).toHaveBeenLastCalledWith([], [4789, 51820])
  })
})
