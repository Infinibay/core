import { EventEmitter } from 'events'
import { InstallationMonitor } from '../src/unattended/InstallationMonitor'
import type { VMControlClient } from '../src/core/HypervisorBackend'
import { UnattendedErrorCode } from '../src/types/unattended.types'

class MockControlClient extends EventEmitter {
  connected = true
  isConnected () { return this.connected }
  isReconnecting () { return false }
}

describe('InstallationMonitor', () => {
  let client: MockControlClient

  beforeEach(() => {
    jest.useFakeTimers()
    client = new MockControlClient()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('rejects start() when QMP client is disconnected or monitor is already running', async () => {
    client.connected = false
    const monitor = new InstallationMonitor(client as unknown as VMControlClient)
    await expect(monitor.start()).rejects.toMatchObject({ code: UnattendedErrorCode.QMP_ERROR })

    client.connected = true
    const runPromise = monitor.start()
    expect(monitor.isRunning()).toBe(true)
    expect(monitor.getCurrentPhase()).toBe('installing')
    await expect(monitor.start()).rejects.toMatchObject({ code: UnattendedErrorCode.INVALID_CONFIG })

    monitor.stop()
    const res = await runPromise
    expect(res.success).toBe(false)
    expect(res.error).toMatchObject({ code: UnattendedErrorCode.MONITORING_ERROR })
    expect(monitor.isRunning()).toBe(false)

    // Calling stop() again is a no-op
    monitor.stop()
  })

  it('returns 0 elapsed time before start() and positive elapsed time after start()', async () => {
    const monitor = new InstallationMonitor(client as unknown as VMControlClient, {
      timeout: 60_000,
      checkInterval: 10_000
    })
    expect(monitor.getElapsedTime()).toBe(0)

    const p = monitor.start()
    jest.advanceTimersByTime(1500)
    expect(monitor.getElapsedTime()).toBeGreaterThanOrEqual(1500)

    monitor.stop()
    await p
  })

  it('ignores premature SHUTDOWN/POWERDOWN before minInstallTimeBeforeComplete when no reboot happened, then completes after reset + SHUTDOWN', async () => {
    const monitor = new InstallationMonitor(client as unknown as VMControlClient, {
      timeout: 300_000,
      checkInterval: 60_000,
      maxResets: 3,
      minInstallTimeBeforeComplete: 90_000
    })

    const progressMessages: string[] = []
    monitor.on('progress', (p) => progressMessages.push(p.message))

    const runPromise = monitor.start()

    // Premature SHUTDOWN at t=5s with 0 resets -> ignored
    jest.advanceTimersByTime(5_000)
    client.emit('SHUTDOWN', {}, {})
    expect(monitor.isRunning()).toBe(true)

    // Premature POWERDOWN at t=10s with 0 resets -> ignored
    jest.advanceTimersByTime(5_000)
    client.emit('POWERDOWN', {}, {})
    expect(monitor.isRunning()).toBe(true)

    // Guest reboots once, then shuts down -> counts as completion
    client.emit('RESET', {}, {})
    expect(monitor.isRunning()).toBe(true)
    client.emit('SHUTDOWN', {}, {})

    const result = await runPromise
    expect(result.success).toBe(true)
    expect(monitor.isRunning()).toBe(false)
    expect(monitor.getCurrentPhase()).toBe('completed')
    expect(monitor.getPhases().length).toBeGreaterThanOrEqual(5)
    expect(progressMessages.some(m => /Early shutdown ignored/.test(m))).toBe(true)
    expect(progressMessages.some(m => /Early powerdown ignored/.test(m))).toBe(true)
    // Listeners must be detached
    expect(client.listenerCount('SHUTDOWN')).toBe(0)
    expect(client.listenerCount('RESET')).toBe(0)
    expect(client.listenerCount('POWERDOWN')).toBe(0)
    expect(client.listenerCount('disconnect')).toBe(0)
  })

  it('completes on POWERDOWN with 0 resets once minInstallTimeBeforeComplete has elapsed', async () => {
    const monitor = new InstallationMonitor(client as unknown as VMControlClient, {
      timeout: 300_000,
      checkInterval: 30_000,
      minInstallTimeBeforeComplete: 60_000
    })

    const checkEvents: Array<{ elapsed: number; remaining: number; percentComplete: number }> = []
    monitor.on('timeout-check', (e) => checkEvents.push(e))

    const runPromise = monitor.start()
    jest.advanceTimersByTime(65_000)
    expect(checkEvents.length).toBeGreaterThanOrEqual(2)
    expect(checkEvents[0].percentComplete).toBeGreaterThanOrEqual(0)

    client.emit('POWERDOWN', {}, {})
    const result = await runPromise
    expect(result.success).toBe(true)
    expect(monitor.getCurrentPhase()).toBe('completed')
  })

  it('fails with INSTALLATION_RESET_LIMIT_EXCEEDED when RESET count exceeds maxResets', async () => {
    const monitor = new InstallationMonitor(client as unknown as VMControlClient, {
      timeout: 300_000,
      checkInterval: 60_000,
      maxResets: 2
    })

    const runPromise = monitor.start()
    client.emit('RESET', {}, {})
    client.emit('RESET', {}, {})
    expect(monitor.isRunning()).toBe(true)
    client.emit('RESET', {}, {})

    const result = await runPromise
    expect(result.success).toBe(false)
    expect(result.error).toMatchObject({ code: UnattendedErrorCode.INSTALLATION_RESET_LIMIT_EXCEEDED })
    expect(monitor.getCurrentPhase()).toBe('failed')
  })

  it('fails with QMP_ERROR when QMP disconnects during monitoring', async () => {
    const monitor = new InstallationMonitor(client as unknown as VMControlClient, {
      timeout: 300_000,
      checkInterval: 60_000
    })

    const runPromise = monitor.start()
    client.emit('disconnect')

    const result = await runPromise
    expect(result.success).toBe(false)
    expect(result.error).toMatchObject({ code: UnattendedErrorCode.QMP_ERROR })
    expect(monitor.getCurrentPhase()).toBe('failed')
  })

  it('fails with INSTALLATION_TIMEOUT when timeout elapses', async () => {
    const monitor = new InstallationMonitor(client as unknown as VMControlClient, {
      timeout: 10_000,
      checkInterval: 4_000
    })

    const runPromise = monitor.start()
    jest.advanceTimersByTime(10_500)

    const result = await runPromise
    expect(result.success).toBe(false)
    expect(result.error).toMatchObject({ code: UnattendedErrorCode.INSTALLATION_TIMEOUT })
    expect(monitor.isRunning()).toBe(false)
  })
})
