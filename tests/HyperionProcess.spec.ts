const spawnMock = jest.fn()
const execFileMock = jest.fn()
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: (...args: unknown[]) => spawnMock(...args),
  execFile: (...args: unknown[]) => execFileMock(...args)
}))

import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { HyperionProcess } from '../src/core/HyperionProcess'
import * as processIdentity from '../src/utils/processIdentity'

function makeFakeChild (pid: number = 4242) {
  const child = new EventEmitter() as any
  child.pid = pid
  child.killed = false
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = jest.fn((sig?: string) => {
    child.killed = true
    if (sig === 'SIGTERM') {
      setTimeout(() => child.emit('exit', 0, 'SIGTERM'), 5)
    }
    return true
  })
  child.unref = jest.fn()
  return child
}

describe('HyperionProcess', () => {
  let tmpDir: string
  let pidPath: string
  let ctlPath: string
  let specPath: string
  let specBuilder: any

  beforeEach(() => {
    spawnMock.mockReset()
    execFileMock.mockReset()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyperion-proc-test-'))
    pidPath = path.join(tmpDir, 'vm-1.pid')
    ctlPath = path.join(tmpDir, 'vm-1.ctl')
    specPath = path.join(tmpDir, 'vm-1.json')
    specBuilder = {
      writeSpecFile: jest.fn().mockReturnValue(specPath),
      isCpuPinningEnabled: jest.fn().mockReturnValue(false),
      isDaemonizeEnabled: jest.fn().mockReturnValue(false),
      buildCommand: jest.fn().mockReturnValue({
        command: '/usr/bin/hyperion',
        args: ['--spec', specPath]
      }),
      buildCommandWithPinning: jest.fn().mockResolvedValue({
        command: '/usr/bin/hyperion',
        args: ['--spec', specPath],
        wrapperCommand: 'numactl',
        wrapperArgs: ['--physcpubind=0,1', '--membind=0'],
        pinningApplied: true,
        pinnedCores: [0, 1],
        numaNodes: [0]
      }),
      getCtlSocketPath: jest.fn().mockReturnValue(ctlPath),
      getPidfilePath: jest.fn().mockReturnValue(pidPath),
      getSpecFilePath: jest.fn().mockReturnValue(specPath)
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('removeStalePidFile', () => {
    it('removes a stale pidfile when the PID is alive in the OS but belongs to an unrelated process (recycled PID)', async () => {
      fs.writeFileSync(pidPath, `${process.pid}\n`)
      jest.spyOn(processIdentity, 'isProcessAlive').mockReturnValue(true)
      jest.spyOn(processIdentity, 'pidBelongsToVM').mockReturnValue(false)

      const proc = new HyperionProcess('vm-1', specBuilder)
      const removed = await (proc as any).removeStalePidFile(pidPath)

      expect(removed).toBe(true)
      expect(processIdentity.pidBelongsToVM).toHaveBeenCalledWith(process.pid, pidPath)
      expect(fs.existsSync(pidPath)).toBe(false)
    })

    it('preserves the pidfile when the PID is alive AND pidBelongsToVM confirms identity', async () => {
      fs.writeFileSync(pidPath, `${process.pid}\n`)
      jest.spyOn(processIdentity, 'isProcessAlive').mockReturnValue(true)
      jest.spyOn(processIdentity, 'pidBelongsToVM').mockReturnValue(true)

      const proc = new HyperionProcess('vm-1', specBuilder)
      const removed = await (proc as any).removeStalePidFile(pidPath)

      expect(removed).toBe(false)
      expect(processIdentity.pidBelongsToVM).toHaveBeenCalledWith(process.pid, pidPath)
      expect(fs.existsSync(pidPath)).toBe(true)
    })
  })

  describe('start() & lifecycle getters', () => {
    it('starts foreground process with ctl socket, CPU pinning, and reports getters', async () => {
      specBuilder.isCpuPinningEnabled.mockReturnValue(true)
      const child = makeFakeChild(5150)
      spawnMock.mockImplementation(() => {
        setTimeout(() => fs.writeFileSync(ctlPath, ''), 15)
        return child
      })
      execFileMock.mockImplementation((_c: any, _a: any, _o: any, cb: any) => {
        if (typeof cb === 'function') cb(null, '', '')
        return {}
      })

      const proc = new HyperionProcess('vm-1', specBuilder)
      proc.setQmpSocketPath(ctlPath)
      proc.setPidFilePath(pidPath)
      proc.setIdentityToken('vm-1-token')

      await proc.start()

      expect(spawnMock).toHaveBeenCalledWith(
        'numactl',
        ['--physcpubind=0,1', '--membind=0', '/usr/bin/hyperion', '--spec', specPath],
        expect.objectContaining({ detached: true })
      )
      expect(proc.getPid()).toBe(5150)
      expect(proc.isCpuPinningApplied()).toBe(true)
      expect(proc.getPinnedCores()).toEqual([0, 1])
      expect(proc.getNumaNodes()).toEqual([0])

      jest.spyOn(processIdentity, 'isProcessAlive').mockReturnValue(true)
      expect(proc.isAlive()).toBe(true)

      // Stop foreground process via child SIGTERM
      fs.writeFileSync(specPath, '{}')
      fs.writeFileSync(pidPath, '5150')
      const stop1 = proc.stop(1000)
      const stop2 = proc.stop(1000) // deduped
      await Promise.all([stop1, stop2])
      expect(child.kill).toHaveBeenCalledWith('SIGTERM')
      expect(fs.existsSync(specPath)).toBe(false)
      expect(fs.existsSync(pidPath)).toBe(false)
    })

    it('starts daemonized process, adopts verified PID from pidfile, and stops via daemon SIGTERM', async () => {
      specBuilder.isDaemonizeEnabled.mockReturnValue(true)
      const child = makeFakeChild(6000)
      spawnMock.mockImplementation(() => {
        setTimeout(() => {
          fs.writeFileSync(ctlPath, '')
          fs.writeFileSync(pidPath, '7777\n')
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        }, 15)
        return child
      })
      jest.spyOn(processIdentity, 'pidBelongsToVM').mockReturnValue(true)
      jest.spyOn(processIdentity, 'waitForProcessExit').mockResolvedValue(true)
      const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true)

      const proc = new HyperionProcess('vm-1', specBuilder)
      await proc.start()

      expect(proc.getPid()).toBe(7777)
      expect(child.unref).toHaveBeenCalled()

      await proc.stop(1000)
      expect(killSpy).toHaveBeenCalledWith(7777, 'SIGTERM')
      expect(proc.getPid()).toBeNull()
      expect(proc.isAlive()).toBe(false)
    })

    it('refuses to adopt daemon PID if identity verification fails', async () => {
      specBuilder.isDaemonizeEnabled.mockReturnValue(true)
      const child = makeFakeChild(6001)
      spawnMock.mockImplementation(() => {
        setTimeout(() => {
          fs.writeFileSync(ctlPath, '')
          fs.writeFileSync(pidPath, '8888\n')
        }, 10)
        return child
      })
      jest.spyOn(processIdentity, 'pidBelongsToVM').mockReturnValue(false)

      const proc = new HyperionProcess('vm-1', specBuilder)
      await expect(proc.start()).rejects.toThrow(/refusing to adopt/)
    })

    it('rejects daemonized start when pidfile contains non-numeric content', async () => {
      specBuilder.isDaemonizeEnabled.mockReturnValue(true)
      specBuilder.getCtlSocketPath.mockReturnValue(null)
      const child = makeFakeChild(6002)
      spawnMock.mockImplementation(() => {
        fs.writeFileSync(pidPath, 'not-a-pid\n')
        return child
      })

      const proc = new HyperionProcess('vm-1', specBuilder)
      proc.setQmpSocketPath('')
      jest.spyOn(proc as any, 'waitForPidFile').mockResolvedValue(undefined)

      await expect(proc.start()).rejects.toThrow(/did not contain a valid PID/)
    })

    it('rejects on early process exit with stderr and on spawn error', async () => {
      const child = makeFakeChild(6003)
      spawnMock.mockImplementation(() => {
        setTimeout(() => {
          child.stderr.emit('data', Buffer.from('kvm open failed\n'))
          child.stdout.emit('data', Buffer.from('booting...\n'))
          child.emit('exit', 1, null)
          child.emit('close', 1, null)
        }, 10)
        return child
      })

      const proc = new HyperionProcess('vm-1', specBuilder)
      await expect(proc.start()).rejects.toThrow(/kvm open failed/)

      const child2 = makeFakeChild(6004)
      spawnMock.mockImplementation(() => {
        setTimeout(() => child2.emit('error', new Error('ENOENT hyperion')), 10)
        return child2
      })
      const proc2 = new HyperionProcess('vm-1', specBuilder)
      await expect(proc2.start()).rejects.toThrow(/ENOENT hyperion/)
    })

    it('starts foreground process without ctl socket or pidfile using waitForProcessAliveWithEarlyExit', async () => {
      specBuilder.getCtlSocketPath.mockReturnValue(null)
      specBuilder.getPidfilePath.mockReturnValue(null)
      const child = makeFakeChild(6010)
      spawnMock.mockReturnValue(child)
      jest.spyOn(processIdentity, 'isProcessAlive').mockReturnValue(true)

      const proc = new HyperionProcess('vm-1', specBuilder)
      await proc.start()
      expect(proc.getPid()).toBe(6010)
    })
  })

  describe('stop() ESRCH & forceKill() fail-closed guards', () => {
    it('handles ESRCH on daemon SIGTERM gracefully', async () => {
      const proc = new HyperionProcess('vm-1', specBuilder)
      ;(proc as any).pid = 9001
      jest.spyOn(processIdentity, 'pidBelongsToVM').mockReturnValue(true)
      const err: NodeJS.ErrnoException = new Error('ESRCH')
      err.code = 'ESRCH'
      jest.spyOn(process, 'kill').mockImplementation(() => { throw err })

      await proc.stop(500)
      expect(proc.getPid()).toBeNull()
    })

    it('escalates stop() to forceKill when graceful timeout expires', async () => {
      const proc = new HyperionProcess('vm-1', specBuilder)
      ;(proc as any).pid = 9002
      jest.spyOn(processIdentity, 'pidBelongsToVM').mockReturnValue(true)
      jest.spyOn(process, 'kill').mockImplementation(() => true)
      jest.spyOn(processIdentity, 'waitForProcessExit').mockResolvedValue(false)
      const fkSpy = jest.spyOn(processIdentity, 'forceKillProcess').mockResolvedValue({
        skipped: false,
        confirmedGone: true
      } as any)

      await proc.stop(30)
      expect(fkSpy).toHaveBeenCalledWith(9002, pidPath)
      expect(proc.getPid()).toBeNull()
    })

    it('no-ops stop() and forceKill() when no PID is set', async () => {
      const proc = new HyperionProcess('vm-1', specBuilder)
      await expect(proc.stop()).resolves.toBeUndefined()
      await expect(proc.forceKill()).resolves.toBeUndefined()
    })

    it('fails closed in forceKill() when identity token is missing, verification fails, or process survives SIGKILL', async () => {
      specBuilder.getCtlSocketPath.mockReturnValue(null)
      specBuilder.getPidfilePath.mockReturnValue(null)
      specBuilder.getSpecFilePath.mockReturnValue(null)
      const proc = new HyperionProcess('vm-1', specBuilder)
      ;(proc as any).pid = 9003

      await expect(proc.forceKill()).rejects.toThrow(/identity token unknown/)
      expect(proc.getPid()).toBe(9003)

      proc.setIdentityToken('tok')
      jest.spyOn(processIdentity, 'forceKillProcess').mockResolvedValueOnce({
        skipped: true,
        confirmedGone: false
      } as any)
      await expect(proc.forceKill()).rejects.toThrow(/failed identity verification/)

      jest.spyOn(processIdentity, 'forceKillProcess').mockResolvedValueOnce({
        skipped: false,
        confirmedGone: false
      } as any)
      await expect(proc.forceKill()).rejects.toThrow(/still alive after SIGKILL/)

      jest.spyOn(processIdentity, 'forceKillProcess').mockResolvedValueOnce({
        skipped: false,
        confirmedGone: true
      } as any)
      await proc.forceKill()
      expect(proc.getPid()).toBeNull()
    })
  })
})
