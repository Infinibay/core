import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { UnattendedInstaller } from '../src/unattended/UnattendedInstaller'

describe('UnattendedInstaller.getManagerForOS()', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unattended-installer-test-'))

    // Create stub modules matching the exact backend service exports & constructor signatures
    fs.writeFileSync(
      path.join(tmpDir, 'unattendedWindowsManager.js'),
      `
        class UnattendedWindowsManager {
          constructor(...args) {
            this.ctorArgs = args;
            this.initCalled = false;
          }
          async init() { this.initCalled = true; }
          async generateNewImage() { return '/tmp/win.iso'; }
        }
        module.exports = { UnattendedWindowsManager };
      `
    )
    fs.writeFileSync(
      path.join(tmpDir, 'kickstartInstaller.js'),
      `
        class KickstartInstaller {
          constructor(...args) { this.ctorArgs = args; }
          async generateNewImage() { return '/tmp/ks.iso'; }
        }
        module.exports = { KickstartInstaller };
      `
    )
    fs.writeFileSync(
      path.join(tmpDir, 'cloudInitInstaller.js'),
      `
        class CloudInitInstaller {
          constructor(...args) { this.ctorArgs = args; }
          async generateNewImage() { return '/tmp/ci.iso'; }
        }
        module.exports = { CloudInitInstaller };
      `
    )
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('instantiates UnattendedWindowsManager with OS-specific args (version, user, pass, productKey, apps, vmId, scripts) and awaits init()', async () => {
    const apps = [{ id: 'a1', name: 'App1' }] as any
    const scripts = [{ id: 's1', name: 'S1', content: 'echo 1', phase: 'first_boot' }] as any
    const installer = new UnattendedInstaller(
      {
        vmId: 'vm-win11',
        os: 'windows11',
        username: 'admin',
        password: 'secret',
        productKey: 'XXXXX-YYYYY',
        applications: apps,
        scripts
      },
      { backendServicesPath: tmpDir }
    )

    const manager: any = await (installer as any).getManagerForOS('windows11')
    expect(manager.initCalled).toBe(true)
    expect(manager.ctorArgs).toEqual([
      11,
      'admin',
      'secret',
      'XXXXX-YYYYY',
      [expect.objectContaining({ id: 'a1', name: 'App1' })],
      'vm-win11',
      scripts,
      true,
      'UTC'
    ])
  })

  it('instantiates KickstartInstaller with OS-specific args (os, user, pass, apps, vmId, scripts, locale, timezone, keyboard)', async () => {
    const apps = [{ id: 'a1', name: 'Vim' }] as any
    const scripts = [{ id: 's1', name: 'S1', content: 'echo 1', phase: 'post_install' }] as any
    const installer = new UnattendedInstaller(
      {
        vmId: 'vm-fed',
        os: 'fedora',
        username: 'ops',
        password: 'pw',
        applications: apps,
        scripts,
        locale: 'en_US.UTF-8',
        timezone: 'UTC',
        keyboard: 'us'
      },
      { backendServicesPath: tmpDir }
    )

    const manager: any = await (installer as any).getManagerForOS('fedora')
    expect(manager.ctorArgs).toEqual([
      'ops',
      'pw',
      [expect.objectContaining({ id: 'a1', name: 'Vim' })],
      'vm-fed',
      'en_US.UTF-8',
      'us',
      'UTC',
      { scripts }
    ])
  })

  it('instantiates CloudInitInstaller with OS-specific args (user, pass, apps, vmId, scripts, locale, timezone, keyboard)', async () => {
    const apps = [{ id: 'a1', name: 'Git' }] as any
    const scripts = [] as any
    const installer = new UnattendedInstaller(
      {
        vmId: 'vm-ubu',
        os: 'ubuntu',
        username: 'ubuntu',
        password: 'pw',
        applications: apps,
        scripts,
        locale: 'en_US.UTF-8',
        timezone: 'America/New_York',
        keyboard: 'us'
      },
      { backendServicesPath: tmpDir }
    )

    const manager: any = await (installer as any).getManagerForOS('ubuntu')
    expect(manager.ctorArgs).toEqual([
      'ubuntu',
      'pw',
      [expect.objectContaining({ id: 'a1', name: 'Git' })],
      'vm-ubu',
      scripts,
      { locale: 'en_US.UTF-8', keyboard: 'us', timezone: 'America/New_York' }
    ])
  })
})

import { EventEmitter } from 'events'
import type { VMControlClient } from '../src/core/HypervisorBackend'
import { UnattendedError, UnattendedErrorCode } from '../src/types/unattended.types'

describe('UnattendedInstaller — full workflow, validation, mount, monitor & cleanup', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unattended-flow-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('validates config fields (empty vmId, os, username, bad username, empty password, bad hostname) and returns defensive copy from getConfig()', () => {
    expect(() => new UnattendedInstaller({
      vmId: '',
      os: '' as any,
      username: 'bad user!',
      password: '',
      hostname: 'bad_host!'
    })).toThrow(UnattendedError)

    const installer = new UnattendedInstaller({
      vmId: 'vm-ok',
      os: 'ubuntu',
      username: 'ops_1',
      password: 'SafePassword123!',
      hostname: 'my-vm-01'
    })
    const cfg = installer.getConfig()
    expect(cfg.vmId).toBe('vm-ok')
    cfg.username = 'mutated'
    expect(installer.getConfig().username).toBe('ops_1')
  })

  it('uses injected managerFactories for generateInstallationISO() and wraps manager errors', async () => {
    const installer = new UnattendedInstaller(
      { vmId: 'vm-1', os: 'ubuntu', username: 'u', password: 'pw' },
      {
        managerFactories: {
          ubuntu: () => ({ generateNewImage: async () => '/tmp/injected.iso' })
        }
      }
    )
    expect(await installer.generateInstallationISO()).toBe('/tmp/injected.iso')

    const failing = new UnattendedInstaller(
      { vmId: 'vm-2', os: 'ubuntu', username: 'u', password: 'pw' },
      {
        managerFactories: {
          ubuntu: () => ({ generateNewImage: async () => { throw new Error('genisoimage missing') } })
        }
      }
    )
    await expect(failing.generateInstallationISO()).rejects.toMatchObject({
      code: UnattendedErrorCode.ISO_GENERATION_FAILED
    })

    // Missing backend module -> wrapped as ISO_GENERATION_FAILED
    const missingMod = new UnattendedInstaller(
      { vmId: 'vm-3', os: 'ubuntu', username: 'u', password: 'pw' },
      { backendServicesPath: path.join(tmpDir, 'nonexistent') }
    )
    await expect(missingMod.generateInstallationISO()).rejects.toMatchObject({
      code: UnattendedErrorCode.ISO_GENERATION_FAILED
    })
  })

  it('mounts installation media with boot-once CD-ROM and wraps builder errors as MOUNT_FAILED', () => {
    const installer = new UnattendedInstaller({
      vmId: 'vm-1', os: 'ubuntu', username: 'u', password: 'pw'
    })

    const builder = {
      addCdrom: jest.fn(),
      setBootOrder: jest.fn()
    }
    installer.mountInstallationMedia(builder as any, '/tmp/install.iso')
    expect(builder.addCdrom).toHaveBeenCalledWith('/tmp/install.iso')
    expect(builder.setBootOrder).toHaveBeenCalledWith(['c'], { once: 'd' })

    builder.addCdrom.mockImplementationOnce(() => { throw new Error('invalid iso') })
    expect(() => installer.mountInstallationMedia(builder as any, '/tmp/bad.iso'))
      .toThrow(UnattendedError)
  })

  it('monitors installation to completion, ejects CD-ROM, deletes temp ISO, and tolerates cleanup errors', async () => {
    const isoPath = path.join(tmpDir, 'temp-install.iso')
    fs.writeFileSync(isoPath, 'iso-bytes')

    const qmp = new EventEmitter() as any
    qmp.isConnected = jest.fn().mockReturnValue(true)
    qmp.eject = jest.fn().mockResolvedValue(undefined)

    const installer = new UnattendedInstaller(
      { vmId: 'vm-1', os: 'ubuntu', username: 'u', password: 'pw' },
      { monitorConfig: { timeout: 10_000, checkInterval: 5_000, minInstallTimeBeforeComplete: 0 } }
    )

    const promise = installer.monitorInstallation(qmp as VMControlClient, isoPath)
    setTimeout(() => {
      qmp.emit('RESET', {}, {})
      qmp.emit('SHUTDOWN', {}, {})
    }, 10)

    const result = await promise
    expect(result.success).toBe(true)
    expect(result.isoPath).toBe(isoPath)
    expect(qmp.eject).toHaveBeenCalledWith('ide1-cd0', true)
    expect(fs.existsSync(isoPath)).toBe(false)

    // Cleanup on failure path (disconnected QMP throws QMP_ERROR, finally still deletes temp ISO)
    const isoPath2 = path.join(tmpDir, 'temp-fail.iso')
    fs.writeFileSync(isoPath2, 'iso-bytes')
    qmp.isConnected.mockReturnValue(false)
    await expect(installer.monitorInstallation(qmp as VMControlClient, isoPath2))
      .rejects.toMatchObject({ code: UnattendedErrorCode.QMP_ERROR })
    expect(fs.existsSync(isoPath2)).toBe(false)

    // cleanupInstallationMedia tolerates eject error & missing file
    qmp.isConnected.mockReturnValue(true)
    qmp.eject.mockRejectedValueOnce(new Error('device busy'))
    await expect(installer.cleanupInstallationMedia(qmp as VMControlClient, path.join(tmpDir, 'gone.iso')))
      .resolves.toBeUndefined()
  })
})
