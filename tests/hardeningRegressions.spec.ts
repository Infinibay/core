/**
 * Regression tests for P0 security & reliability hardening fixes.
 *
 * Covers:
 *  1. HealthMonitor.checkOrphanProcesses() preserves live 'suspended' VMs (never SIGKILLs them).
 *  2. VMLifecycle.start() failing with INVALID_STATE ('backing_up') does NOT delete the VM's
 *     firewall chain and does NOT overwrite DB status to 'off'.
 *  3. SnapshotManager.materializeSnapshot() does NOT misclassify ENOSPC as SNAPSHOT_NOT_FOUND
 *     when the snapshot name is 'snapshot-daily-1'.
 *  4. QemuImgService.createImage() rejects invalid image formats at runtime with INVALID_FORMAT.
 *  5. UnattendedInstaller rejects passwords with shell/YAML breakout characters (', `, $, \)
 *     while accepting safe passwords like 'TestPass2026!'.
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { HealthMonitor } from '../src/sync/HealthMonitor'
import { VMLifecycle } from '../src/core/VMLifecycle'
import { SnapshotManager } from '../src/storage/SnapshotManager'
import { QemuImgService } from '../src/storage/QemuImgService'
import { UnattendedInstaller } from '../src/unattended/UnattendedInstaller'
import { CommandExecutionError } from '../src/utils/commandExecutor'
import { LifecycleError, LifecycleErrorCode } from '../src/types/lifecycle.types'
import { StorageError, StorageErrorCode } from '../src/types/storage.types'
import { UnattendedError, UnattendedErrorCode } from '../src/types/unattended.types'
import { DatabaseAdapter, RunningVMRecord } from '../src/types/sync.types'

describe('P0 Hardening Regressions', () => {
  describe('1. HealthMonitor.checkOrphanProcesses() preserves live suspended VMs', () => {
    let tmpPidDir: string

    beforeEach(() => {
      tmpPidDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infz-hm-suspended-'))
    })

    afterEach(() => {
      fs.rmSync(tmpPidDir, { recursive: true, force: true })
    })

    it('does NOT SIGKILL or clean up a live QEMU process whose DB status is suspended', async () => {
      const internalName = 'vm-suspended-01'
      const livePid = 424242
      const pidfilePath = path.join(tmpPidDir, `${internalName}.pid`)
      fs.writeFileSync(pidfilePath, String(livePid), 'utf8')

      const suspendedRecord: RunningVMRecord = {
        id: 'vm-susp-id-1',
        internalName,
        status: 'suspended',
        MachineConfiguration: {
          qemuPid: livePid,
          qmpSocketPath: `/var/run/qemu/${internalName}.sock`,
          tapDeviceName: 'vnet-susp01',
          guestAgentSocketPath: null,
          infiniServiceSocketPath: null
        }
      }

      const mockDb: DatabaseAdapter = {
        findMachine: jest.fn().mockResolvedValue({ id: 'vm-susp-id-1', status: 'suspended' }),
        findRunningVMs: jest.fn().mockResolvedValue([]),
        findMachinesByStatuses: jest.fn().mockResolvedValue([]),
        findMachineByInternalName: jest.fn().mockResolvedValue(suspendedRecord),
        findMachineWithConfig: jest.fn().mockResolvedValue(null),
        updateMachineStatus: jest.fn().mockResolvedValue(undefined),
        clearMachineConfiguration: jest.fn().mockResolvedValue(undefined),
        clearVolatileMachineConfiguration: jest.fn().mockResolvedValue(undefined)
      }

      const monitor = new HealthMonitor(mockDb, {
        pidfileDir: tmpPidDir,
        enableCleanup: true
      })

      // Stub process-liveness check and spy on orphan reaper + process.kill
      jest.spyOn(monitor as any, 'isProcessAlive').mockReturnValue(true)
      const killOrphanSpy = jest.spyOn(monitor as any, 'killOrphan')
      const processKillSpy = jest.spyOn(process, 'kill').mockImplementation(() => true)

      try {
        const orphans = await monitor.checkOrphanProcesses()

        expect(orphans).toEqual([])
        expect(killOrphanSpy).not.toHaveBeenCalled()
        expect(processKillSpy).not.toHaveBeenCalled()
        expect(mockDb.updateMachineStatus).not.toHaveBeenCalled()
        expect(fs.existsSync(pidfilePath)).toBe(true)
      } finally {
        processKillSpy.mockRestore()
      }
    })
  })

  describe('2. VMLifecycle.start() INVALID_STATE (backing_up) preserves firewall & DB status', () => {
    it('does NOT delete the VM firewall chain and does NOT overwrite DB status to off', async () => {
      const vmId = 'vm-backing-up-1'
      const vmRow = {
        id: vmId,
        status: 'backing_up',
        name: 'Backing Up VM',
        internalName: 'vm-backup01',
        os: 'ubuntu',
        cpuCores: 2,
        ramGB: 4,
        diskSizeGB: 20,
        gpuPciAddress: null,
        version: 3,
        firewallRuleSet: null,
        department: null,
        configuration: {
          qmpSocketPath: '/var/run/qemu/vm-backup01.sock',
          qemuPid: null,
          tapDeviceName: 'vnet-backup01',
          diskPaths: ['/var/lib/infinibay/disks/vm-backup01.qcow2'],
          machineType: 'q35',
          cpuModel: 'host',
          diskBus: 'virtio',
          networkModel: 'virtio-net-pci',
          graphicProtocol: 'spice',
          graphicPort: 5901
        }
      }

      const mockPrisma = {
        findMachineWithConfig: jest.fn().mockResolvedValue(vmRow),
        updateMachineStatus: jest.fn().mockResolvedValue(undefined),
        transitionMachineStatus: jest.fn().mockResolvedValue({ transitioned: true, previousStatus: 'off', newVersion: 4 }),
        clearVolatileMachineConfiguration: jest.fn().mockResolvedValue(undefined),
        saveMachineConfiguration: jest.fn().mockResolvedValue(undefined),
        getMachineFirewallRules: jest.fn().mockResolvedValue({ rules: [], departmentDefaultAction: 'BLOCK_ALL' })
      }

      const mockEventHandler = {
        attachToVM: jest.fn(),
        detachFromVM: jest.fn()
      }

      const lifecycle = new VMLifecycle(mockPrisma as any, mockEventHandler as any)
      const removeVMChainSpy = jest.spyOn((lifecycle as any).nftables, 'removeVMChain').mockResolvedValue(undefined)
      const detachTapSpy = jest.spyOn((lifecycle as any).tapManager, 'detachFromBridge').mockResolvedValue(undefined)
      const destroyTapSpy = jest.spyOn((lifecycle as any).tapManager, 'destroy').mockResolvedValue(undefined)

      const err = await lifecycle.start(vmId).catch(e => e)

      expect(err).toBeInstanceOf(LifecycleError)
      expect((err as LifecycleError).code).toBe(LifecycleErrorCode.INVALID_STATE)
      expect(removeVMChainSpy).not.toHaveBeenCalled()
      expect(detachTapSpy).not.toHaveBeenCalled()
      expect(destroyTapSpy).not.toHaveBeenCalled()
      expect(mockPrisma.updateMachineStatus).not.toHaveBeenCalled()
      expect(mockPrisma.transitionMachineStatus).not.toHaveBeenCalled()
    })
  })

  describe('3. SnapshotManager.materializeSnapshot() ENOSPC classification', () => {
    it('does NOT misclassify ENOSPC as SNAPSHOT_NOT_FOUND when snapshot name is snapshot-daily-1', async () => {
      const mgr = new SnapshotManager()
      const snapshotName = 'snapshot-daily-1'
      const sourcePath = '/var/lib/infinibay/disks/vm1.qcow2'
      const destPath = '/var/lib/infinibay/restore/vm1-out.qcow2'

      const enospcStderr = 'qemu-img: error while writing sector 1024: No space left on device'
      const execErr = new CommandExecutionError(
        `Command failed with exit code 1: qemu-img convert -O qcow2 -l ${snapshotName} -- ${sourcePath} ${destPath}\nstdout: \nstderr: ${enospcStderr}`,
        1,
        null,
        '',
        enospcStderr,
        false
      )

      jest.spyOn((mgr as any).executor, 'execute').mockRejectedValue(execErr)

      const err = await mgr.materializeSnapshot(sourcePath, snapshotName, destPath).catch(e => e)

      expect(err).toBeInstanceOf(StorageError)
      expect((err as StorageError).code).toBe(StorageErrorCode.COMMAND_FAILED)
      expect((err as StorageError).code).not.toBe(StorageErrorCode.SNAPSHOT_NOT_FOUND)
    })
  })

  describe('4. QemuImgService.createImage() runtime format validation', () => {
    it('rejects an invalid image format at runtime with INVALID_FORMAT without invoking qemu-img', async () => {
      const svc = new QemuImgService()
      const executeSpy = jest.spyOn((svc as any).executor, 'execute').mockResolvedValue('')

      for (const badFormat of ['exe', 'qcow2,backing_file=/etc/shadow', '', '../raw']) {
        const err = await svc.createImage({
          path: '/var/lib/infinibay/disks/test.img',
          sizeGB: 10,
          format: badFormat as any
        }).catch(e => e)

        expect(err).toBeInstanceOf(StorageError)
        expect((err as StorageError).code).toBe(StorageErrorCode.INVALID_FORMAT)
      }

      expect(executeSpy).not.toHaveBeenCalled()
    })
  })

  describe('5. UnattendedInstaller password breakout character validation', () => {
    const baseConfig = {
      vmId: 'vm-unattended-1',
      os: 'ubuntu' as const,
      username: 'infinibay'
    }

    it.each([
      ['single quote', "Pass'2026!"],
      ['backtick', 'Pass`id`2026!'],
      ['dollar sign', 'Pass$HOME2026!'],
      ['backslash', 'Pass\\2026!']
    ])('rejects password containing %s (%s)', (_label, badPassword) => {
      let caught: unknown
      try {
        // eslint-disable-next-line no-new
        new UnattendedInstaller({ ...baseConfig, password: badPassword })
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(UnattendedError)
      expect((caught as UnattendedError).code).toBe(UnattendedErrorCode.INVALID_CONFIG)
    })

    it('accepts safe passwords like TestPass2026!', () => {
      const installer = new UnattendedInstaller({ ...baseConfig, password: 'TestPass2026!' })
      expect(installer.getConfig().password).toBe('TestPass2026!')
    })
  })
})
