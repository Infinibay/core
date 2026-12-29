import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { HyperionCtlClient } from '../src/core/HyperionCtlClient'

describe('HyperionCtlClient (real AF_UNIX NDJSON)', () => {
  let tmpDir: string
  let sockPath: string
  let server: net.Server
  let serverSockets: net.Socket[]
  let receivedRequests: Array<Record<string, unknown>>

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyperion-ctl-test-'))
    sockPath = path.join(tmpDir, 'vm-test.sock')
    serverSockets = []
    receivedRequests = []

    server = net.createServer((socket) => {
      serverSockets.push(socket)
      // Send HELLO greeting matching hyperionctl/1.0 contract
      socket.write(JSON.stringify({
        protocol: 'hyperionctl/1.0',
        event: 'HELLO',
        data: { version: '0.2.0', vm_id: 'vm-test', capabilities: ['events', 'multi_client'] },
        ts: Date.now()
      }) + '\n')

      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl: number
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          const req = JSON.parse(line) as Record<string, unknown>
          receivedRequests.push(req)
          const id = String(req.id ?? '0')
          const op = String(req.op ?? '')

          const reply = (result: unknown) => {
            socket.write(JSON.stringify({
              protocol: 'hyperionctl/1.0',
              id,
              ok: true,
              result
            }) + '\n')
          }

          switch (op) {
            case 'vm.status':
              reply({ vm_id: 'vm-test', state: 'running', running: true, vcpus: 4, ram_mib: 8192 })
              break
            case 'vm.vcpus':
              reply({
                count: 2,
                vcpus: [
                  { vcpu_id: 0, thread_id: 1001, open: true, pinned_host_cpu: 0 },
                  { vcpu_id: 1, thread_id: 1002, open: true, pinned_host_cpu: 1 }
                ]
              })
              break
            case 'vm.block_list':
              reply({
                blocks: [
                  { device: 'disk0', type: 'disk', removable: false, locked: false, inserted: { file: '/disks/vm.raw', ro: false, drv: 'raw' } },
                  { device: 'cdrom0', type: 'cdrom', removable: true, locked: false, inserted: { file: '/iso/install.iso', ro: true, drv: 'raw' } }
                ]
              })
              break
            case 'vm.balloon_info':
              reply({ actual_bytes: 4 * 1024 * 1024 * 1024, target_bytes: 4 * 1024 * 1024 * 1024 })
              break
            case 'vm.framebuffer_info':
              reply({
                shm_path: '/dev/shm/hyperion/vm-test.fb',
                magic: 'HFB0',
                version: 1,
                width: 1920,
                height: 1080,
                stride: 7680,
                pixel_format: 'bgra',
                dirty_seq: 7,
                enabled: true
              })
              break
            case 'vm.shm_info':
              reply({
                shm_devices: [
                  {
                    id: 'shm0',
                    path: '/dev/shm/helios/vm-test.shm',
                    ctrl_gpa: 0xfe000000,
                    shm_gpa: 0x100000000,
                    size_bytes: 1073741824,
                    mapped: true
                  }
                ],
                vsock_cid: 420,
                vsock_present: true
              })
              break
            case 'vm.fail_op':
              socket.write(JSON.stringify({
                protocol: 'hyperionctl/1.0',
                id,
                ok: false,
                error: 'device locked'
              }) + '\n')
              break
            default:
              reply({ action: op })
              break
          }
        }
      })
    })

    await new Promise<void>((resolve) => server.listen(sockPath, resolve))
  })

  afterEach(async () => {
    for (const s of serverSockets) {
      s.destroy()
    }
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('uses canonical "op" field and maps lifecycle commands to VMControlClient types', async () => {
    const client = new HyperionCtlClient(sockPath, { connectTimeout: 2000, commandTimeout: 2000 })
    const helloPromise = new Promise<unknown>((resolve) => client.once('hello', resolve))

    await client.connect()
    expect(client.isConnected()).toBe(true)
    await expect(helloPromise).resolves.toMatchObject({ version: '0.2.0', vm_id: 'vm-test' })

    const status = await client.queryStatus()
    expect(status).toEqual({ running: true, singlestep: false, status: 'running' })

    const cpus = await client.queryCpus()
    expect(cpus).toHaveLength(2)
    expect(cpus[0]['thread-id']).toBe(1001)

    const blocks = await client.queryBlock()
    expect(blocks).toHaveLength(2)
    expect(blocks[1]).toMatchObject({
      device: 'cdrom0',
      removable: true,
      inserted: { file: '/iso/install.iso', ro: true, drv: 'raw' }
    })

    await client.powerdown()
    await client.reset()
    await client.stop()
    await client.cont()
    await client.eject('cdrom0', true)
    await client.balloon(4 * 1024 * 1024 * 1024)
    const balloon = await client.queryBalloon()
    expect(balloon).toEqual({ actual: 4 * 1024 * 1024 * 1024 })

    const fb = await client.framebufferInfo()
    expect(fb.magic).toBe('HFB0')
    expect(fb.pixel_format).toBe('bgra')

    const shm = await client.shmInfo()
    expect(shm.vsock_cid).toBe(420)
    expect(shm.vsock_present).toBe(true)
    expect(shm.shm_devices).toEqual([
      {
        id: 'shm0',
        path: '/dev/shm/helios/vm-test.shm',
        ctrl_gpa: 0xfe000000,
        shm_gpa: 0x100000000,
        size_bytes: 1073741824,
        mapped: true
      }
    ])

    await client.setDisplaySize(1280, 720)
    await client.injectInput({ kind: 'key', scancode: 0x1c, pressed: true })

    // Verify every wire request used canonical "op" (never "cmd")
    expect(receivedRequests.every((r) => typeof r.op === 'string' && !('cmd' in r))).toBe(true)
    expect(receivedRequests.map((r) => r.op)).toEqual([
      'vm.status',
      'vm.vcpus',
      'vm.block_list',
      'vm.powerdown',
      'vm.reset',
      'vm.pause',
      'vm.resume',
      'vm.media_eject',
      'vm.balloon',
      'vm.balloon_info',
      'vm.framebuffer_info',
      'vm.shm_info',
      'vm.set_display_size',
      'vm.inject_input'
    ])

    await client.disconnect()
    expect(client.isConnected()).toBe(false)
  })

  it('forwards async HyperionCtl events (SHUTDOWN, RESET, STOP, RESUME) with QMP-compatible timestamps', async () => {
    const client = new HyperionCtlClient(sockPath)
    await client.connect()

    const resetEvt = new Promise<{ data: unknown; ts: { seconds: number; microseconds: number } }>((resolve) => {
      client.once('RESET', (data, ts) => resolve({ data, ts }))
    })
    const shutdownEvt = new Promise<{ data: unknown; ts: { seconds: number; microseconds: number } }>((resolve) => {
      client.once('SHUTDOWN', (data, ts) => resolve({ data, ts }))
    })

    serverSockets[0].write(JSON.stringify({
      protocol: 'hyperionctl/1.0',
      event: 'RESET',
      data: { guest: true },
      ts: 1700000000123
    }) + '\n')
    serverSockets[0].write(JSON.stringify({
      protocol: 'hyperionctl/1.0',
      event: 'SHUTDOWN',
      data: { guest: true, reason: 'guest-shutdown' },
      ts: 1700000001456
    }) + '\n')

    const r = await resetEvt
    expect(r.data).toEqual({ guest: true })
    expect(r.ts).toEqual({ seconds: 1700000000, microseconds: 123000 })

    const s = await shutdownEvt
    expect(s.data).toEqual({ guest: true, reason: 'guest-shutdown' })
    expect(s.ts).toEqual({ seconds: 1700000001, microseconds: 456000 })

    await client.disconnect()
  })

  it('rejects when HyperionCtl returns ok:false', async () => {
    const client = new HyperionCtlClient(sockPath)
    await client.connect()

    await expect(client.call('vm.fail_op')).rejects.toThrow(/device locked/)

    await client.disconnect()
  })

  it('disconnect() resolves immediately when the remote socket has already closed', async () => {
    const client = new HyperionCtlClient(sockPath)
    await client.connect()

    const disconnected = new Promise<void>((resolve) => client.once('disconnect', resolve))
    serverSockets[0].destroy()
    await disconnected

    const start = Date.now()
    await client.disconnect()
    expect(Date.now() - start).toBeLessThan(1000)
    expect(client.isConnected()).toBe(false)
  })

  it('maps legacy QEMU CD-ROM device names (ide1-cd0, ide0-cd0) to cdrom0 on eject()', async () => {
    const client = new HyperionCtlClient(sockPath, { connectTimeout: 2000, commandTimeout: 2000 })
    await client.connect()

    await client.eject('ide1-cd0', true)
    await client.eject('ide0-cd0', false)
    await client.eject('cdrom1', true)

    const ejectReqs = receivedRequests.filter((r) => r.op === 'vm.media_eject')
    expect(ejectReqs).toHaveLength(3)
    expect(ejectReqs[0]).toMatchObject({ device: 'cdrom0', force: true })
    expect(ejectReqs[1]).toMatchObject({ device: 'cdrom0', force: false })
    expect(ejectReqs[2]).toMatchObject({ device: 'cdrom1', force: true })

    await client.disconnect()
  })
})

describe('HyperionCtlClient — QMP dispatch, network controls, errors & reconnect', () => {
  let tmpDir: string
  let sockPath: string
  let server: net.Server
  let serverSockets: net.Socket[]
  let nextStatusPayload: Record<string, unknown>
  let nextBalloonPayload: Record<string, unknown>

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyperion-ctl-ext-'))
    sockPath = path.join(tmpDir, 'vm-ext.sock')
    serverSockets = []
    nextStatusPayload = { state: 'stopped' }
    nextBalloonPayload = { actual_mib: 512 }

    server = net.createServer((socket) => {
      serverSockets.push(socket)
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl: number
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          const req = JSON.parse(line) as Record<string, unknown>
          const id = String(req.id ?? '0')
          const op = String(req.op ?? '')
          const reply = (result: unknown) =>
            socket.write(JSON.stringify({ protocol: 'hyperionctl/1.0', id, ok: true, result }) + '\n')

          if (op === 'vm.status') reply(nextStatusPayload)
          else if (op === 'vm.balloon_info') reply(nextBalloonPayload)
          else if (op === 'vm.stop' && req.fail) {
            socket.write(JSON.stringify({ protocol: 'hyperionctl/1.0', id, ok: false, error: 'stop failed' }) + '\n')
          } else {
            reply({ op, echoed: req })
          }
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(sockPath, resolve))
  })

  afterEach(async () => {
    for (const s of serverSockets) s.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('dispatches all QMP command names through execute() and supports native network/media/stats helpers', async () => {
    const client = new HyperionCtlClient(sockPath, { connectTimeout: 2000, commandTimeout: 2000 })
    await Promise.all([client.connect(), client.connect()])
    await client.connect() // already connected no-op

    expect(client.getHelloInfo()).toBeNull()
    expect(client.isReconnecting()).toBe(false)

    // State normalization variants via queryStatus / execute('query-status')
    nextStatusPayload = { state: 'stopped' }
    expect((await client.execute<any>('query-status')).status).toBe('shutdown')
    nextStatusPayload = { state: 'booting' }
    expect((await client.queryStatus()).status).toBe('prelaunch')
    nextStatusPayload = { state: 'panicked' }
    expect((await client.queryStatus()).status).toBe('guest-panicked')
    nextStatusPayload = { state: 'unknown', running: false }
    expect((await client.queryStatus()).status).toBe('paused')

    // All remaining execute() switch branches
    await client.execute('system_powerdown')
    await client.execute('system_reset')
    await client.execute('stop')
    await client.execute('cont')
    await client.execute('quit')
    await client.execute('query-cpus-fast')
    await client.execute('query-block')
    await client.execute('balloon', { value: 1024 * 1024 * 128 })
    await client.execute('eject', { device: 'cdrom0', force: true })
    await client.execute('vm.custom_op', { x: 1 })

    // Balloon info unit variants
    nextBalloonPayload = { actual: 1000 }
    expect((await client.execute<any>('query-balloon')).actual).toBe(1000)
    nextBalloonPayload = { actual_mib: 2 }
    expect((await client.queryBalloon()).actual).toBe(2 * 1024 * 1024)
    nextBalloonPayload = { actual_pages: 10 }
    expect((await client.queryBalloon()).actual).toBe(10 * 4096)

    // Native helpers
    await client.insertMedia('cdrom0', '/iso/os.iso')
    await client.stats()
    await client.netFirewallStats()
    await client.netFirewallAuditTail(32)
    await client.setNetFirewallPolicy({ defaultDeny: true, blockQuic443: true })
    await client.updateNetQuota({ txLimitBytes: 100, rxLimitBytes: 200, alertOnly: true })
    await client.updateNetRateLimits({ txBytesPerSec: 1000, maxSynPps: 50 })

    // Noise messages (malformed JSON, unknown object, response without id, unknown id) do not crash
    serverSockets[0].write('not-json\n{"foo":"bar"}\n{"ok":true}\n{"id":"9999","ok":true}\n')
    await new Promise((r) => setTimeout(r, 15))

    await client.disconnect()
    // Reconnecting after intentional disconnect throws
    await expect(client.connect()).rejects.toThrow(/has been disconnected/)
  })

  it('handles quit() expected socket errors and ignoreErrors option, plus call() when disconnected', async () => {
    const client = new HyperionCtlClient(sockPath)
    await expect(client.call('vm.status')).rejects.toThrow(/Not connected/)

    const epipe = Object.assign(new Error('broken pipe'), { code: 'EPIPE' })
    jest.spyOn(client, 'call').mockRejectedValueOnce(epipe)
    await expect(client.quit()).resolves.toBeUndefined()

    jest.spyOn(client, 'call').mockRejectedValueOnce(new Error('other fail'))
    await expect(client.quit({ ignoreErrors: true })).resolves.toBeUndefined()

    jest.spyOn(client, 'call').mockRejectedValueOnce(new Error('fatal fail'))
    await expect(client.quit()).rejects.toThrow(/fatal fail/)
  })

  it('reports ENOENT on missing socket and emits reconnect_failed when reconnect exhausts attempts', async () => {
    const missing = new HyperionCtlClient(path.join(tmpDir, 'nope.sock'), { connectTimeout: 300 })
    await expect(missing.connect()).rejects.toThrow(/socket not found/)

    const client = new HyperionCtlClient(sockPath, {
      connectTimeout: 200,
      reconnect: true,
      reconnectDelay: 20,
      maxReconnectAttempts: 1
    })
    await client.connect()
    expect(client.isReconnecting()).toBe(true)

    const failed = new Promise<void>((resolve) => client.once('reconnect_failed', resolve))
    // Close server and destroy socket so reconnect fails
    await new Promise<void>((resolve) => {
      serverSockets.forEach(s => s.destroy())
      server.close(() => resolve())
    })
    fs.rmSync(sockPath, { force: true })

    await failed
    await client.disconnect()
  })
})
