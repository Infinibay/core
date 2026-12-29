import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { HyperionProcess } from '../src/core/HyperionProcess'
import * as processIdentity from '../src/utils/processIdentity'

describe('HyperionProcess.removeStalePidFile', () => {
  let tmpDir: string
  let pidPath: string
  let specBuilder: any

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyperion-proc-test-'))
    pidPath = path.join(tmpDir, 'vm-1.pid')
    specBuilder = {
      getCtlSocketPath: jest.fn().mockReturnValue(path.join(tmpDir, 'vm-1.ctl')),
      getPidfilePath: jest.fn().mockReturnValue(pidPath),
      getSpecFilePath: jest.fn().mockReturnValue(path.join(tmpDir, 'vm-1.json'))
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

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
