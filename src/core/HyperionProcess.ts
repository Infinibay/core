/**
 * HyperionProcess - Manages the lifecycle of a Hyperion KVM VMM process
 *
 * Mirrors QemuProcess's hardened daemonize/pidfile/identity-verification contract:
 * - Writes the VM JSON spec file atomically before spawn
 * - Optionally wraps launch with `numactl` when NUMA CPU pinning is enabled
 * - Adopts the real daemon PID from `--pidfile` after identity verification
 * - Resets inherited SCHED_IDLE scheduling to SCHED_OTHER (best-effort)
 * - Gates all destructive signals on fail-closed `/proc/<pid>/cmdline` identity checks
 */

import { ChildProcess, execFile, spawn } from 'child_process'
import * as fs from 'fs'
import { promises as fsPromises } from 'fs'
import { Debugger } from '../utils/debug'
import {
  isProcessAlive as sharedIsProcessAlive,
  waitForProcessExit as sharedWaitForProcessExit,
  pidBelongsToVM,
  forceKillProcess
} from '../utils/processIdentity'
import { redactSecrets } from '../utils/qemuArgSafety'
import type { QemuCommandWithPinning } from './QemuCommandBuilder'
import type { VMProcessHandle } from './HypervisorBackend'
import { HyperionSpecBuilder } from './HyperionSpecBuilder'

export class HyperionProcess implements VMProcessHandle {
  private process: ChildProcess | null = null
  private pid: number | null = null
  private ctlSocketPath: string | null = null
  private pidFilePath: string | null = null
  private debug: Debugger
  private stopping: boolean = false
  private stopPromise: Promise<void> | null = null
  private identityToken: string | null = null

  private cpuPinningApplied: boolean = false
  private pinnedCores: number[] = []
  private numaNodes: number[] = []

  constructor (
    private vmId: string,
    private specBuilder: HyperionSpecBuilder
  ) {
    this.debug = new Debugger('hyperion-process')
    this.ctlSocketPath = specBuilder.getCtlSocketPath()
    this.pidFilePath = specBuilder.getPidfilePath()
  }

  /** Compatible with VMProcessHandle / QemuProcess naming. */
  setQmpSocketPath (socketPath: string): void {
    this.ctlSocketPath = socketPath
  }

  setPidFilePath (pidPath: string): void {
    this.pidFilePath = pidPath
  }

  setIdentityToken (token: string): void {
    this.identityToken = token
  }

  private getIdentityToken (): string | null {
    return (
      this.identityToken ||
      this.pidFilePath ||
      this.specBuilder.getPidfilePath() ||
      this.ctlSocketPath ||
      this.specBuilder.getSpecFilePath() ||
      null
    )
  }

  async start (): Promise<void> {
    // Write the validated JSON spec file before spawning Hyperion
    const writtenSpecPath = this.specBuilder.writeSpecFile()
    this.debug.log(`Wrote Hyperion spec for VM ${this.vmId}: ${writtenSpecPath}`)

    let commandResult: QemuCommandWithPinning
    if (this.specBuilder.isCpuPinningEnabled()) {
      commandResult = await this.specBuilder.buildCommandWithPinning()
    } else {
      const baseCommand = this.specBuilder.buildCommand()
      commandResult = {
        ...baseCommand,
        wrapperCommand: null,
        wrapperArgs: [],
        pinningApplied: false,
        pinnedCores: [],
        numaNodes: []
      }
    }

    this.cpuPinningApplied = commandResult.pinningApplied
    this.pinnedCores = commandResult.pinnedCores
    this.numaNodes = commandResult.numaNodes

    let actualCommand: string
    let actualArgs: string[]
    if (commandResult.wrapperCommand) {
      actualCommand = commandResult.wrapperCommand
      actualArgs = [...commandResult.wrapperArgs, commandResult.command, ...commandResult.args]
    } else {
      actualCommand = commandResult.command
      actualArgs = commandResult.args
    }

    const isDaemonized = this.specBuilder.isDaemonizeEnabled()
    const pidfilePath = this.pidFilePath || this.specBuilder.getPidfilePath()
    const ctlSockPath = this.ctlSocketPath || this.specBuilder.getCtlSocketPath()

    let pidfileHasLiveProcess = false
    if (pidfilePath) {
      pidfileHasLiveProcess = !(await this.removeStalePidFile(pidfilePath))
    }
    if (ctlSockPath && !pidfileHasLiveProcess) {
      this.removeStaleSocket(ctlSockPath)
    }

    this.debug.log(`Starting Hyperion VM ${this.vmId}: ${redactSecrets(`${actualCommand} ${actualArgs.join(' ')}`)}`)

    return new Promise((resolve, reject) => {
      const MAX_STDERR_CHARS = 4096
      let stderrBuffer = ''
      let startCompleted = false
      let processExited = false
      let exitCode: number | null = null
      let exitSignal: NodeJS.Signals | null = null

      const getTrimmedStderr = (): string => stderrBuffer.trim()

      const handleEarlyExit = () => {
        if (!startCompleted && processExited) {
          if (isDaemonized && exitCode === 0) {
            return
          }
          startCompleted = true
          const trimmedStderr = getTrimmedStderr()
          const errorMsg = trimmedStderr
            ? `Hyperion VM ${this.vmId} exited during startup with code ${exitCode}, signal ${exitSignal}: ${trimmedStderr}`
            : `Hyperion VM ${this.vmId} exited during startup with code ${exitCode}, signal ${exitSignal}`
          this.debug.log('error', errorMsg)
          reject(new Error(errorMsg))
        }
      }

      this.process = spawn(actualCommand, actualArgs, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })

      this.pid = this.process.pid ?? null

      this.process.stdout?.on('data', (data) => {
        this.debug.log('stdout', data.toString())
      })

      this.process.stderr?.on('data', (data) => {
        const str = data.toString()
        stderrBuffer += str
        if (stderrBuffer.length > MAX_STDERR_CHARS) {
          stderrBuffer = stderrBuffer.slice(-MAX_STDERR_CHARS)
        }
        this.debug.log('stderr', str)
      })

      this.process.on('error', (error) => {
        if (!startCompleted) {
          startCompleted = true
          reject(error)
        }
      })

      this.process.on('exit', (code, signal) => {
        processExited = true
        exitCode = code
        exitSignal = signal
        if (!isDaemonized) {
          this.process = null
          this.pid = null
        }
      })

      this.process.on('close', (code, signal) => {
        processExited = true
        exitCode = code
        exitSignal = signal
        const trimmedStderr = getTrimmedStderr()
        const isExpectedDaemonFork = code === 0 && isDaemonized
        if (trimmedStderr && (!isExpectedDaemonFork || !this.stopping)) {
          this.debug.log('error', `Hyperion VM ${this.vmId} stderr:\n${trimmedStderr}`)
        }
        handleEarlyExit()
      })

      const completeStart = async () => {
        if (startCompleted) return

        if (isDaemonized && pidfilePath) {
          let daemonPid = NaN
          try {
            await this.waitForPidFile(pidfilePath)
            const pidContent = await fsPromises.readFile(pidfilePath, 'utf-8')
            daemonPid = parseInt(pidContent.trim(), 10)
          } catch (error) {
            if (startCompleted) return
            startCompleted = true
            this.killSpawnedChild()
            reject(new Error(`Failed to read Hyperion daemon PID for VM ${this.vmId} from ${pidfilePath}: ${(error as Error).message}`))
            return
          }
          if (isNaN(daemonPid) || daemonPid <= 0) {
            if (startCompleted) return
            startCompleted = true
            this.killSpawnedChild()
            reject(new Error(`Hyperion pidfile for VM ${this.vmId} did not contain a valid PID`))
            return
          }
          const token = this.getIdentityToken()
          if (token && !pidBelongsToVM(daemonPid, token)) {
            if (startCompleted) return
            startCompleted = true
            this.killSpawnedChild()
            reject(new Error(`Hyperion pidfile for VM ${this.vmId} holds PID ${daemonPid} which is not this VM's Hyperion process — refusing to adopt`))
            return
          }
          this.pid = daemonPid
          if (this.process) {
            this.process.removeAllListeners()
            this.process.unref()
            this.process = null
          }
          this.debug.log(`Hyperion VM ${this.vmId} daemonized with PID ${this.pid}`)
        }

        if (startCompleted) return
        startCompleted = true
        if (this.pid) {
          this.ensureNormalScheduling(this.pid)
        }
        resolve()
      }

      const handleStartupError = async (error: Error): Promise<void> => {
        if (startCompleted) return
        startCompleted = true
        this.killSpawnedChild()
        if (isDaemonized && pidfilePath) {
          await this.killDaemonizedOnStartupFailure(pidfilePath).catch(() => { /* best effort */ })
        }
        reject(error)
      }

      if (ctlSockPath) {
        const shouldCheckEarlyExit = () => {
          if (!processExited) return false
          if (isDaemonized && exitCode === 0) return false
          return true
        }
        this.waitForCtlSocketWithEarlyExit(ctlSockPath, shouldCheckEarlyExit, getTrimmedStderr)
          .then(completeStart)
          .catch(handleStartupError)
      } else if (isDaemonized && pidfilePath) {
        this.waitForPidFile(pidfilePath)
          .then(completeStart)
          .catch(handleStartupError)
      } else {
        this.waitForProcessAliveWithEarlyExit(() => processExited, getTrimmedStderr)
          .then(completeStart)
          .catch(handleStartupError)
      }
    })
  }

  private ensureNormalScheduling (pid: number): void {
    if (process.platform !== 'linux' || typeof execFile !== 'function' || pid <= 0) {
      return
    }
    try {
      execFile('chrt', ['-o', '-a', '-p', '0', String(pid)], { timeout: 1000 }, () => { /* best effort */ })
    } catch {
      /* best effort */
    }
  }

  async stop (timeoutMs: number = 30000): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise
    }
    if (!this.pid) {
      return
    }

    this.stopping = true
    const runStop = async (): Promise<void> => {
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false
          const finish = (err?: Error): void => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            if (err) reject(err)
            else resolve()
          }

          const timeout = setTimeout(async () => {
            try {
              await this.forceKill()
              finish()
            } catch (error) {
              finish(error instanceof Error ? error : new Error(String(error)))
            }
          }, timeoutMs)

          if (this.process) {
            this.process.once('exit', async () => {
              await this.cleanupFiles()
              finish()
            })
            this.process.kill('SIGTERM')
          } else {
            const token = this.getIdentityToken()
            if (token && pidBelongsToVM(this.pid!, token)) {
              try {
                process.kill(this.pid!, 'SIGTERM')
              } catch (error) {
                const err = error as NodeJS.ErrnoException
                if (err.code === 'ESRCH') {
                  this.pid = null
                  void this.cleanupFiles().finally(() => finish())
                  return
                }
              }
            }

            sharedWaitForProcessExit(this.pid!, timeoutMs)
              .then(async (exited) => {
                if (!exited) return
                this.pid = null
                await this.cleanupFiles()
                finish()
              })
              .catch(() => { /* timeout will forceKill */ })
          }
        })
      } finally {
        this.stopping = false
        this.stopPromise = null
      }
    }

    this.stopPromise = runStop()
    return this.stopPromise
  }

  async forceKill (): Promise<void> {
    if (!this.pid) {
      return
    }

    const token = this.getIdentityToken()
    if (!token) {
      throw new Error(`Hyperion VM ${this.vmId} cannot be force killed: identity token unknown (fail-closed, PID ${this.pid} left intact)`)
    }

    const result = await forceKillProcess(this.pid, token)
    await this.cleanupFiles()

    if (result.skipped) {
      throw new Error(`Hyperion VM ${this.vmId} not force killed: PID ${this.pid} failed identity verification (fail-closed)`)
    }
    if (!result.confirmedGone) {
      throw new Error(`Hyperion VM ${this.vmId} process ${this.pid} is still alive after SIGKILL`)
    }

    this.process = null
    this.pid = null
  }

  isAlive (): boolean {
    if (!this.pid) return false
    return sharedIsProcessAlive(this.pid)
  }

  getPid (): number | null {
    return this.pid
  }

  isCpuPinningApplied (): boolean {
    return this.cpuPinningApplied
  }

  getPinnedCores (): number[] {
    return [...this.pinnedCores]
  }

  getNumaNodes (): number[] {
    return [...this.numaNodes]
  }

  private async killDaemonizedOnStartupFailure (pidfilePath: string): Promise<void> {
    const token = this.getIdentityToken()
    if (!token) return
    try {
      const content = await fsPromises.readFile(pidfilePath, 'utf-8')
      const daemonPid = parseInt(content.trim(), 10)
      if (!isNaN(daemonPid) && daemonPid > 0 && pidBelongsToVM(daemonPid, token)) {
        await forceKillProcess(daemonPid, token)
        await this.cleanupFiles()
      }
    } catch {
      /* best effort */
    }
  }

  private killSpawnedChild (): void {
    if (this.process) {
      try {
        this.process.removeAllListeners()
        if (this.process.pid && !this.process.killed) {
          this.process.kill('SIGKILL')
        }
        this.process.unref()
      } catch {
        /* best effort */
      }
      this.process = null
    }
  }

  private async waitForPidFile (pidfilePath: string, timeoutMs: number = 5000): Promise<void> {
    const startTime = Date.now()
    while (Date.now() - startTime < timeoutMs) {
      try {
        const content = await fsPromises.readFile(pidfilePath, 'utf-8')
        const pid = parseInt(content.trim(), 10)
        if (!isNaN(pid) && pid > 0) return
      } catch {
        // Not created yet
      }
      await this.sleep(100)
    }
    throw new Error(`Hyperion PID file ${pidfilePath} not available after ${timeoutMs}ms`)
  }

  private async waitForCtlSocketWithEarlyExit (
    socketPath: string,
    hasExited: () => boolean,
    getStderr: () => string,
    timeoutMs: number = 5000
  ): Promise<void> {
    const startTime = Date.now()
    while (Date.now() - startTime < timeoutMs) {
      if (hasExited()) {
        throw new Error(`Hyperion exited before control socket became available: ${getStderr()}`)
      }
      try {
        await fsPromises.access(socketPath)
        return
      } catch {
        await this.sleep(100)
      }
    }
    const stderr = getStderr()
    throw new Error(
      stderr
        ? `Hyperion control socket ${socketPath} not available after ${timeoutMs}ms: ${stderr}`
        : `Hyperion control socket ${socketPath} not available after ${timeoutMs}ms`
    )
  }

  private async waitForProcessAliveWithEarlyExit (
    hasExited: () => boolean,
    getStderr: () => string,
    timeoutMs: number = 1000
  ): Promise<void> {
    const startTime = Date.now()
    while (Date.now() - startTime < timeoutMs) {
      if (hasExited()) {
        throw new Error(`Hyperion exited during startup: ${getStderr()}`)
      }
      if (this.pid && this.isAlive()) return
      await this.sleep(100)
    }
    if (!this.pid || !this.isAlive()) {
      const stderr = getStderr()
      throw new Error(
        stderr
          ? `Failed to start Hyperion VM ${this.vmId}: process not alive after ${timeoutMs}ms: ${stderr}`
          : `Failed to start Hyperion VM ${this.vmId}: process not alive after ${timeoutMs}ms`
      )
    }
  }

  private async removeStalePidFile (pidfilePath: string): Promise<boolean> {
    let content: string
    try {
      content = await fsPromises.readFile(pidfilePath, 'utf-8')
    } catch {
      return true
    }
    const existingPid = parseInt(content.trim(), 10)
    const token = this.getIdentityToken() ?? pidfilePath
    if (!isNaN(existingPid) && existingPid > 0 && sharedIsProcessAlive(existingPid) && pidBelongsToVM(existingPid, token)) {
      return false
    }
    try {
      await fsPromises.unlink(pidfilePath)
    } catch {
      /* ignore */
    }
    return true
  }

  private removeStaleSocket (socketPath: string): void {
    try {
      const stats = fs.lstatSync(socketPath)
      if (stats.isSocket()) {
        fs.unlinkSync(socketPath)
      }
    } catch {
      /* ignore */
    }
  }

  private async cleanupFiles (): Promise<void> {
    const pidfilePath = this.pidFilePath || this.specBuilder.getPidfilePath()
    if (pidfilePath) {
      await fsPromises.unlink(pidfilePath).catch(() => {})
    }
    const specPath = this.specBuilder.getSpecFilePath()
    if (specPath) {
      await fsPromises.unlink(specPath).catch(() => {})
    }
  }

  private sleep (ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}
