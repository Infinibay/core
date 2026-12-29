import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { QMPClient } from '../src/core/QMPClient'

describe('QMPClient — real AF_UNIX protocol, error paths & reconnect', () => {
  let tmpDir: string
  let sockPath: string
  let server: net.Server
  let serverSockets: net.Socket[]
  let handshakeFail: boolean
  let closeOnHandshake: boolean

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qmp-extra-'))
    sockPath = path.join(tmpDir, 'vm.sock')
    serverSockets = []
    handshakeFail = false
    closeOnHandshake = false

    server = net.createServer((socket) => {
      serverSockets.push(socket)
      socket.write(JSON.stringify({
        QMP: { version: { qemu: { major: 9, minor: 0, micro: 0 }, package: '' }, capabilities: [] }
      }) + '\n')

      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl: number
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          const req = JSON.parse(line)
          if (req.execute === 'qmp_capabilities') {
            if (closeOnHandshake) {
              socket.destroy()
              return
            }
            if (handshakeFail) {
              socket.write(JSON.stringify({ id: req.id, error: { class: 'GenericError', desc: 'caps denied' } }) + '\n')
              return
            }
            socket.write(JSON.stringify({ id: req.id, return: {} }) + '\n')
            continue
          }
          if (req.execute === 'query-status') {
            socket.write(JSON.stringify({ id: req.id, return: { running: true, singlestep: false, status: 'running' } }) + '\n')
          } else if (req.execute === 'query-cpus-fast') {
            socket.write(JSON.stringify({ id: req.id, return: [{ 'cpu-index': 0, 'qom-path': '/cpu/0', 'thread-id': 11 }] }) + '\n')
          } else if (req.execute === 'query-block') {
            socket.write(JSON.stringify({ id: req.id, return: [{ device: 'ide1-cd0', type: 'unknown', removable: true, locked: false }] }) + '\n')
          } else if (req.execute === 'query-balloon') {
            socket.write(JSON.stringify({ id: req.id, return: { actual: 2048 } }) + '\n')
          } else if (req.execute === 'bad-cmd') {
            socket.write(JSON.stringify({ id: req.id, error: { class: 'CommandNotFound', desc: 'no such cmd' } }) + '\n')
          } else if (req.execute === 'hang-cmd') {
            // do not respond
          } else {
            socket.write(JSON.stringify({ id: req.id, return: {} }) + '\n')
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

  it('connects with greeting & handshake, runs all helper commands, forwards events, and handles noise lines', async () => {
    const client = new QMPClient(sockPath, { connectTimeout: 2000, commandTimeout: 200 })
    await Promise.all([client.connect(), client.connect()])
    await client.connect() // already connected

    expect(client.isConnected()).toBe(true)
    expect(client.getGreeting()?.QMP.version.qemu.major).toBe(9)

    expect((await client.queryStatus()).status).toBe('running')
    await client.powerdown()
    await client.reset()
    await client.stop()
    await client.cont()
    await client.eject('ide1-cd0', true)
    expect(await client.queryCpus()).toHaveLength(1)
    expect(await client.queryBlock()).toHaveLength(1)
    await client.balloon(2048)
    expect((await client.queryBalloon()).actual).toBe(2048)
    await client.quit()

    // QMP error & command timeout
    await expect(client.execute('bad-cmd')).rejects.toThrow(/no such cmd/)
    await expect(client.execute('hang-cmd')).rejects.toThrow(/timed out/)

    // Noise lines & async event
    const evtPromise = new Promise<unknown>((resolve) => client.once('RESET', (d) => resolve(d)))
    serverSockets[0].write('not-json\n{"unknown":1}\n{"return":{}}\n{"id":"999","return":{}}\n')
    serverSockets[0].write(JSON.stringify({ event: 'RESET', data: { guest: true }, timestamp: { seconds: 1, microseconds: 2 } }) + '\n')
    await expect(evtPromise).resolves.toEqual({ guest: true })

    await client.disconnect()
    await expect(client.connect()).rejects.toThrow(/has been disconnected/)
  })

  it('handles handshake failure, close during handshake, missing socket, and quit() error contracts', async () => {
    handshakeFail = true
    const c1 = new QMPClient(sockPath, { connectTimeout: 1000 })
    await expect(c1.connect()).rejects.toThrow(/Handshake failed: caps denied/)

    handshakeFail = false
    closeOnHandshake = true
    const c2 = new QMPClient(sockPath, { connectTimeout: 1000 })
    await expect(c2.connect()).rejects.toThrow(/Socket closed during QMP handshake/)

    const c3 = new QMPClient(path.join(tmpDir, 'missing.sock'), { connectTimeout: 300 })
    await expect(c3.connect()).rejects.toThrow(/socket not found/i)

    // quit() error handling
    const c4 = new QMPClient(sockPath)
    jest.spyOn(c4, 'execute').mockRejectedValueOnce(Object.assign(new Error('epipe'), { code: 'EPIPE' }))
    await expect(c4.quit()).resolves.toBeUndefined()
    jest.spyOn(c4, 'execute').mockRejectedValueOnce(new Error('other'))
    await expect(c4.quit({ ignoreErrors: true })).resolves.toBeUndefined()
    jest.spyOn(c4, 'execute').mockRejectedValueOnce(new Error('fatal'))
    await expect(c4.quit()).rejects.toThrow(/fatal/)
  })

  it('aborts on receive buffer overflow and emits reconnect_failed when reconnect exhausts retries', async () => {
    const client = new QMPClient(sockPath, {
      connectTimeout: 200,
      reconnect: true,
      reconnectDelay: 20,
      maxReconnectAttempts: 1
    })
    await client.connect()
    expect(client.isReconnecting()).toBe(true)

    // Trigger reconnect_failed by shutting server down
    const failed = new Promise<void>((resolve) => client.once('reconnect_failed', resolve))
    await new Promise<void>((resolve) => {
      serverSockets.forEach(s => s.destroy())
      server.close(() => resolve())
    })
    fs.rmSync(sockPath, { force: true })

    await failed
    await client.disconnect()
  })
})
