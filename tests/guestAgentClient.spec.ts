/**
 * GuestAgentClient tests:
 *  - Binary-safe guestExecRaw & UTF-8 guestExec
 *  - execute() write failure cleanup, command timeout, QGA errors, buffer DoS guard
 *  - Real AF_UNIX connect / concurrent connect / disconnect / fsFreeze / fsThaw
 *  - guestExec polling & timeout reap in finally
 */
import * as net from 'net'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { GuestAgentClient } from '../src/core/GuestAgentClient'

/** A fake net.Socket the client can write to and we can feed responses into. */
class FakeSocket {
  public written: string[] = []
  public throwOnWrite: Error | null = null
  public destroyed = false
  private dataCb: ((b: Buffer) => void) | null = null
  private closeCb: (() => void) | null = null
  public onWrite: ((msg: { execute: string, id: string, arguments?: any }) => void) | null = null
  on (event: string, cb: any): this {
    if (event === 'data') this.dataCb = cb
    if (event === 'close') this.closeCb = cb
    return this
  }
  once (event: string, cb: any): this {
    if (event === 'close') this.closeCb = cb
    return this
  }
  removeAllListeners (): this { return this }
  destroy (): void { this.destroyed = true }
  end (): void { this.closeCb?.() }
  write (json: string): void {
    if (this.throwOnWrite) throw this.throwOnWrite
    this.written.push(json)
    if (this.onWrite) {
      const msg = JSON.parse(json.trim())
      Promise.resolve().then(() => this.onWrite && this.onWrite(msg))
    }
  }
  feed (obj: unknown): void {
    if (this.dataCb) this.dataCb(Buffer.from(JSON.stringify(obj) + '\n', 'utf-8'))
  }
  feedRaw (buf: Buffer): void {
    if (this.dataCb) this.dataCb(buf)
  }
}

function connectedClient (commandTimeout = 30000): { client: GuestAgentClient, sock: FakeSocket } {
  const client = new GuestAgentClient('/tmp/does-not-matter.sock', { commandTimeout })
  const sock = new FakeSocket()
  ;(client as any).socket = sock
  ;(client as any).connected = true
  sock.on('data', (b: Buffer) => (client as any).handleData(b))
  return { client, sock }
}

describe('GuestAgentClient — binary-safe guest output & polling', () => {
  it('guestExecRaw returns exact bytes (no UTF-8 mangling)', async () => {
    const { client, sock } = connectedClient()
    const raw = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x41])
    const b64 = raw.toString('base64')

    sock.onWrite = (msg) => {
      if (msg.execute === 'guest-exec') {
        sock.feed({ id: msg.id, return: { pid: 7, executed: true } })
      } else if (msg.execute === 'guest-exec-status') {
        sock.feed({ id: msg.id, return: { exited: true, exitcode: 0, 'out-data': b64, 'err-data': null } })
      }
    }
    const res = await client.guestExecRaw('/bin/cat', ['x'])

    expect(Buffer.compare(res.stdout, raw)).toBe(0)
    expect(res.exitCode).toBe(0)
  })

  it('guestExec decodes UTF-8 text output cleanly including multi-byte Unicode', async () => {
    const { client, sock } = connectedClient()
    const text = 'héllo 世界 🚀\n'
    const b64 = Buffer.from(text, 'utf-8').toString('base64')

    sock.onWrite = (msg) => {
      if (msg.execute === 'guest-exec') {
        sock.feed({ id: msg.id, return: { pid: 9, executed: true } })
      } else if (msg.execute === 'guest-exec-status') {
        sock.feed({ id: msg.id, return: { exited: true, exitcode: 0, 'out-data': b64, 'err-data': null } })
      }
    }
    const res = await client.guestExec('/bin/cat', ['x'])

    expect(res.stdout).toBe(text)
    expect(res.stderr).toBe('')
    expect(res.exitCode).toBe(0)
  })

  it('throws if guest-exec returns no pid and reaps pid on polling timeout', async () => {
    const { client, sock } = connectedClient()
    sock.onWrite = (msg) => {
      sock.feed({ id: msg.id, return: { pid: -1 } })
    }
    await expect(client.guestExec('/bin/true')).rejects.toThrow(/returned no pid/)

    let statusCalls = 0
    sock.onWrite = (msg) => {
      if (msg.execute === 'guest-exec') {
        sock.feed({ id: msg.id, return: { pid: 42 } })
      } else if (msg.execute === 'guest-exec-status') {
        statusCalls++
        sock.feed({ id: msg.id, return: { exited: false } })
      }
    }
    await expect(client.guestExec('/bin/sleep', ['10'], { timeout: 50 })).rejects.toThrow(/timed out/)
    expect(statusCalls).toBeGreaterThanOrEqual(2) // poll + final reap in finally
  })

  it('supports fsFreeze and fsThaw including non-numeric return fallback', async () => {
    const { client, sock } = connectedClient()
    sock.onWrite = (msg) => {
      if (msg.execute === 'guest-fsfreeze-freeze') sock.feed({ id: msg.id, return: 2 })
      if (msg.execute === 'guest-fsfreeze-thaw') sock.feed({ id: msg.id, return: null })
    }
    expect(await client.fsFreeze()).toBe(2)
    expect(await client.fsThaw()).toBe(0)
  })
})

describe('GuestAgentClient — error handling, timeouts, and buffer DoS guard', () => {
  it('rejects execute() when not connected and on write failure', async () => {
    const disconnected = new GuestAgentClient('/tmp/nope.sock')
    await expect(disconnected.execute('guest-ping')).rejects.toThrow(/Not connected/)

    const { client, sock } = connectedClient()
    sock.throwOnWrite = new Error('EPIPE: broken pipe')
    await expect(client.execute('guest-ping')).rejects.toThrow(/EPIPE/)
    expect((client as any).pendingCommands.size).toBe(0)
  })

  it('handles QGA error response, malformed JSON, missing/unknown ids, and command timeout', async () => {
    const { client, sock } = connectedClient(40)
    sock.onWrite = (msg) => {
      // Feed noise lines first
      sock.feedRaw(Buffer.from('\nnot-json\n{"return":1}\n{"id":"999","return":1}\n'))
      if (msg.execute === 'bad-cmd') {
        sock.feed({ id: msg.id, error: { class: 'CommandNotFound', desc: 'unknown' } })
      }
      // For 'hang-cmd', don't reply so commandTimeout triggers
    }

    await expect(client.execute('bad-cmd')).rejects.toThrow(/QGA error: unknown \(CommandNotFound\)/)
    await expect(client.execute('hang-cmd')).rejects.toThrow(/timed out/)
  })

  it('aborts connection and rejects pending commands when receive buffer exceeds MAX_BUFFER_BYTES', async () => {
    const { client, sock } = connectedClient()
    const pending = client.execute('guest-ping')
    // Inject oversized buffer directly
    ;(client as any).buffer = 'x'.repeat(16 * 1024 * 1024)
    sock.feedRaw(Buffer.from('overflow'))

    await expect(pending).rejects.toThrow(/receive buffer exceeded maximum size/)
    expect(sock.destroyed).toBe(true)
  })

  it('rejects pending commands on disconnect() and handleDisconnect()', async () => {
    const { client } = connectedClient()
    const p = client.execute('guest-ping')
    await client.disconnect()
    await expect(p).rejects.toThrow(/QGA client disconnected/)
    // Second disconnect is a no-op
    await expect(client.disconnect()).resolves.toBeUndefined()
  })
})

describe('GuestAgentClient — real AF_UNIX connect/disconnect', () => {
  let tmpDir: string
  let sockPath: string
  let server: net.Server

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qga-real-'))
    sockPath = path.join(tmpDir, 'qga.sock')
    server = net.createServer((conn) => {
      conn.on('data', (chunk) => {
        const lines = chunk.toString('utf-8').split('\n').filter(Boolean)
        for (const line of lines) {
          const req = JSON.parse(line)
          if (req.execute === 'guest-ping') {
            conn.write(JSON.stringify({ id: req.id, return: {} }) + '\n')
          }
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(sockPath, resolve))
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('connects (deduping concurrent calls), runs guest-ping, and disconnects cleanly', async () => {
    const client = new GuestAgentClient(sockPath)
    expect(client.isConnected()).toBe(false)

    await Promise.all([client.connect(), client.connect()])
    expect(client.isConnected()).toBe(true)
    // Already connected no-op
    await client.connect()

    const pong = await client.execute('guest-ping')
    expect(pong).toEqual({})

    await client.disconnect()
    expect(client.isConnected()).toBe(false)
  })

  it('rejects connect() when socket path does not exist', async () => {
    const client = new GuestAgentClient(path.join(tmpDir, 'missing.sock'), { connectTimeout: 500 })
    await expect(client.connect()).rejects.toThrow(/QGA socket error/)
    expect(client.isConnected()).toBe(false)
  })
})
