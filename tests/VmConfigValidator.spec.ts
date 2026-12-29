import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  assertConfinedPath,
  isSafeVmIdentifier,
  MAX_NETWORK_QUEUES,
  validateCreateConfig,
  VmConfigValidator
} from '../src/core/VmConfigValidator'
import { LifecycleError, LifecycleErrorCode, VMCreateConfig } from '../src/types/lifecycle.types'
import { SPICE_MIN_PORT } from '../src/types/display.types'

function validCreateConfig (overrides: Partial<VMCreateConfig> = {}): VMCreateConfig {
  return {
    vmId: 'vm-1234',
    name: 'Test VM',
    internalName: 'vm-test-1',
    os: 'ubuntu',
    cpuCores: 2,
    ramGB: 4,
    disks: [{ sizeGB: 20 }],
    bridge: 'virbr0',
    displayType: 'spice',
    displayPort: 5901,
    ...overrides
  }
}

describe('VmConfigValidator', () => {
  let tmpDir: string
  let diskDir: string
  let qmpDir: string
  let pidDir: string
  let validator: VmConfigValidator

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-cfg-val-'))
    diskDir = path.join(tmpDir, 'disks')
    qmpDir = path.join(tmpDir, 'qmp')
    pidDir = path.join(tmpDir, 'pid')
    fs.mkdirSync(diskDir, { recursive: true })
    fs.mkdirSync(qmpDir, { recursive: true })
    fs.mkdirSync(pidDir, { recursive: true })
    validator = new VmConfigValidator({
      diskDir,
      qmpSocketDir: qmpDir,
      pidfileDir: pidDir
    })
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('isSafeVmIdentifier & assertConfinedPath', () => {
    it('accepts safe identifiers and rejects traversal or invalid characters', () => {
      expect(isSafeVmIdentifier('vm-123_abc.01')).toBe(true)
      expect(validator.isSafeVmIdentifier('vm-ok')).toBe(true)
      expect(isSafeVmIdentifier('')).toBe(false)
      expect(isSafeVmIdentifier('.')).toBe(false)
      expect(isSafeVmIdentifier('..')).toBe(false)
      expect(isSafeVmIdentifier('a..b')).toBe(false)
      expect(isSafeVmIdentifier('a/b')).toBe(false)
      expect(isSafeVmIdentifier('a\\b')).toBe(false)
      expect(isSafeVmIdentifier('bad name')).toBe(false)
    })

    it('confines paths strictly inside rootDir and throws LifecycleError on escape', () => {
      const ok = validator.assertConfinedPath(diskDir, path.join(diskDir, 'a.hdi'), 'disk')
      expect(ok).toBe(path.join(diskDir, 'a.hdi'))

      expect(() => assertConfinedPath(diskDir, path.join(diskDir, '../escape.hdi'), 'disk'))
        .toThrow(LifecycleError)
      expect(() => assertConfinedPath(diskDir, diskDir, 'disk'))
        .toThrow(/resolves outside allowed directory/)
    })
  })

  describe('validateCreateConfig', () => {
    it('accepts a valid configuration', () => {
      expect(() => validator.validateCreateConfig(validCreateConfig())).not.toThrow()
      expect(() => validateCreateConfig(validCreateConfig({
        displayType: 'infinigpu',
        cpuPinningStrategy: 'hybrid'
      }))).not.toThrow()
    })

    it('aggregates all validation errors for invalid configs', () => {
      expect(() => validateCreateConfig({
        vmId: '',
        name: '',
        internalName: '',
        os: '',
        cpuCores: 0,
        ramGB: 0.25,
        disks: [],
        bridge: '',
        displayType: 'rdp' as any,
        displayPort: -1,
        cpuPinningStrategy: 'random' as any
      })).toThrow(LifecycleError)

      try {
        validateCreateConfig(validCreateConfig({
          vmId: '../evil',
          internalName: 'bad/name',
          disks: [{ sizeGB: 0 }]
        }))
        fail('should throw')
      } catch (err) {
        expect(err).toBeInstanceOf(LifecycleError)
        expect((err as LifecycleError).code).toBe(LifecycleErrorCode.INVALID_CONFIG)
        expect((err as Error).message).toContain('vmId')
        expect((err as Error).message).toContain('internal name')
        expect((err as Error).message).toContain('Disk 0')
      }
    })
  })

  describe('generatePaths', () => {
    it('generates confined paths for single and multiple disks across formats', () => {
      const single = validator.generatePaths('vm-one')
      expect(single.diskPaths).toEqual([path.join(diskDir, 'vm-one.hdi')])
      expect(single.qmpSocketPath).toBe(path.join(qmpDir, 'vm-one.sock'))
      expect(single.pidFilePath).toBe(path.join(pidDir, 'vm-one.pid'))

      const multi = validator.generatePaths('vm-multi', 3, ['qcow2', 'raw'])
      expect(multi.diskPaths).toEqual([
        path.join(diskDir, 'vm-multi.qcow2'),
        path.join(diskDir, 'vm-multi-disk1.raw'),
        path.join(diskDir, 'vm-multi-disk2.hdi')
      ])

      expect(() => validator.generatePaths('../escape')).toThrow(LifecycleError)
    })
  })

  describe('defensive option validators', () => {
    it('validates machineType, diskBus, diskCacheMode, networkModel, cpuPinningStrategy', () => {
      expect(validator.validateMachineType(null)).toBe('q35')
      expect(validator.validateMachineType('pc')).toBe('pc')
      expect(validator.validateMachineType('bogus')).toBe('q35')

      expect(validator.validateDiskBus(undefined)).toBe('virtio')
      expect(validator.validateDiskBus('scsi')).toBe('scsi')
      expect(validator.validateDiskBus('nvme-bogus')).toBe('virtio')

      expect(validator.validateDiskCacheMode(null)).toBe('writeback')
      expect(validator.validateDiskCacheMode('none')).toBe('none')
      expect(validator.validateDiskCacheMode('weird')).toBe('writeback')

      expect(validator.validateNetworkModel(undefined)).toBe('virtio-net-pci')
      expect(validator.validateNetworkModel('e1000')).toBe('e1000')
      expect(validator.validateNetworkModel('rtl8139')).toBe('virtio-net-pci')

      expect(validator.validateCpuPinningStrategy(null)).toBeUndefined()
      expect(validator.validateCpuPinningStrategy('hybrid')).toBe('hybrid')
      expect(validator.validateCpuPinningStrategy('unknown')).toBe('basic')
    })

    it('validates displayPort and clamps calculateNetworkQueues', () => {
      expect(validator.validateDisplayPort(null)).toBe(SPICE_MIN_PORT)
      expect(validator.validateDisplayPort(5905.5)).toBe(SPICE_MIN_PORT)
      expect(validator.validateDisplayPort(100)).toBe(SPICE_MIN_PORT)
      expect(validator.validateDisplayPort(70000)).toBe(SPICE_MIN_PORT)
      expect(validator.validateDisplayPort(5910)).toBe(5910)

      expect(validator.calculateNetworkQueues(2, null)).toBe(2)
      expect(validator.calculateNetworkQueues(16, undefined)).toBe(MAX_NETWORK_QUEUES)
      expect(validator.calculateNetworkQueues(2, 0)).toBe(1)
      expect(validator.calculateNetworkQueues(2, 10)).toBe(MAX_NETWORK_QUEUES)
      expect(validator.calculateNetworkQueues(4, 3)).toBe(3)
    })
  })

  describe('UEFI firmware, hugepages, and UEFI vars', () => {
    it('rejects null, missing, and out-of-allowlist UEFI firmware paths', () => {
      expect(validator.validateUefiFirmware(null)).toBeNull()
      expect(validator.validateUefiFirmware('/nonexistent/OVMF_CODE.fd')).toBeNull()

      const outsideFile = path.join(tmpDir, 'OVMF_CODE.fd')
      fs.writeFileSync(outsideFile, 'fake')
      expect(validator.validateUefiFirmware(outsideFile)).toBeNull()
    })

    it('returns false for validateHugepages when disabled', () => {
      expect(validator.validateHugepages(false)).toBe(false)
      expect(validator.validateHugepages(null)).toBe(false)
      // When enabled=true on host, returns boolean cleanly without throwing
      expect(typeof validator.validateHugepages(true)).toBe('boolean')
    })

    it('setupUefiVars rejects unsafe vmId, copies matching 4M template with 0o600, and reuses existing file', () => {
      expect(() => validator.setupUefiVars('../bad', '/usr/share/OVMF/OVMF_CODE.fd'))
        .toThrow(LifecycleError)

      const fwDir = path.join(tmpDir, 'fw')
      fs.mkdirSync(fwDir, { recursive: true })
      const codePath = path.join(fwDir, 'OVMF_CODE_4M.fd')
      const varsTemplate = path.join(fwDir, 'OVMF_VARS_4M.fd')
      fs.writeFileSync(codePath, 'code')
      fs.writeFileSync(varsTemplate, 'vars-template-data')

      const varsPath = validator.setupUefiVars('vm-uefi-1', codePath)
      expect(varsPath).toBe(path.join(diskDir, 'uefi-vars-vm-uefi-1.fd'))
      expect(fs.readFileSync(varsPath!, 'utf-8')).toBe('vars-template-data')
      expect(fs.statSync(varsPath!).mode & 0o777).toBe(0o600)

      // Calling again does not overwrite existing VM vars
      fs.writeFileSync(varsPath!, 'modified-nvram')
      const second = validator.setupUefiVars('vm-uefi-1', codePath)
      expect(second).toBe(varsPath)
      expect(fs.readFileSync(varsPath!, 'utf-8')).toBe('modified-nvram')
    })
  })
})
