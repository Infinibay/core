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
