import {
  ConfigDefaults,
  isValidDisplayConfig,
  isValidGpuPassthroughConfig,
  isValidNetworkConfig,
  isValidStorageConfig,
  isValidVMCompleteConfig
} from '../src/types/config.types'
import {
  DEFAULT_VM_CPU_CORES,
  DEFAULT_VM_DISK_SIZE_GB,
  DEFAULT_VM_RAM_GB,
  isValidVMInfo,
  isValidVMOperation,
  isValidVMStatus,
  MAX_VM_CPU_CORES,
  MAX_VM_DISK_SIZE_GB,
  MAX_VM_RAM_GB,
  MIN_VM_CPU_CORES,
  MIN_VM_DISK_SIZE_GB,
  MIN_VM_RAM_GB,
  VMOperation,
  VMOperationStatus
} from '../src/types/vm.types'
import {
  normalizePciAddress,
  PCI_ADDRESS_REGEX,
  validatePciAddress
} from '../src/types/qemu.types'
import { getHypervisorKind } from '../src/core/HypervisorBackend'
import {
  createUnattendedError,
  DEFAULT_INSTALLATION_TIMEOUT,
  getInstallationTimeout,
  isUnattendedError,
  isValidInstallationPhase,
  isValidInstallConfig,
  isValidOSType,
  OS_INSTALLATION_TIMEOUTS,
  UnattendedError,
  UnattendedErrorCode
} from '../src/types/unattended.types'

describe('types/qemu.types — PCI address validation & normalization', () => {
  it('validates short and long PCI addresses and rejects invalid strings', () => {
    expect(PCI_ADDRESS_REGEX.test('01:00.0')).toBe(true)
    expect(PCI_ADDRESS_REGEX.test('0000:0a:1f.7')).toBe(true)

    expect(validatePciAddress('01:00.0')).toEqual({ valid: true })
    expect(validatePciAddress('0000:01:00.1')).toEqual({ valid: true })
    expect(validatePciAddress('0000:AB:CD.E')).toEqual({ valid: true })

    expect(validatePciAddress('')).toMatchObject({ valid: false })
    expect(validatePciAddress(null as unknown as string)).toMatchObject({ valid: false })
    expect(validatePciAddress('invalid')).toMatchObject({ valid: false })
    expect(validatePciAddress('01:00.0;rm -rf /')).toMatchObject({ valid: false })
    expect(validatePciAddress('000:01:00.0')).toMatchObject({ valid: false })
  })

  it('normalizes short and long PCI addresses to lowercase long form', () => {
    expect(normalizePciAddress('01:00.0')).toBe('0000:01:00.0')
    expect(normalizePciAddress('0A:1B.C')).toBe('0000:0a:1b.c')
    expect(normalizePciAddress('0001:AB:CD.E')).toBe('0001:ab:cd.e')
    expect(() => normalizePciAddress('not-a-pci')).toThrow(/Invalid PCI address/)
  })
})

describe('types/vm.types — VM type guards, enums, and constants', () => {
  it('validates VMStatus values', () => {
    for (const status of [
      'starting', 'running', 'off', 'suspended', 'paused',
      'updating_hardware', 'powering_off_update', 'error'
    ]) {
      expect(isValidVMStatus(status)).toBe(true)
    }
    expect(isValidVMStatus('unknown')).toBe(false)
    expect(isValidVMStatus('')).toBe(false)
  })

  it('validates VMOperation values and exposes VMOperationStatus enum', () => {
    for (const op of Object.values(VMOperation)) {
      expect(isValidVMOperation(op)).toBe(true)
    }
    expect(isValidVMOperation('EXPLODE')).toBe(false)
    expect(VMOperationStatus.PENDING).toBe('PENDING')
    expect(VMOperationStatus.TIMEOUT).toBe('TIMEOUT')
  })

  it('validates VMInfo objects', () => {
    expect(isValidVMInfo(null)).toBe(false)
    expect(isValidVMInfo('str')).toBe(false)
    expect(isValidVMInfo({})).toBe(false)
    expect(isValidVMInfo({
      id: 'vm-1',
      name: 'Web',
      internalName: 'vm-abc',
      os: 'ubuntu',
      status: 'running',
      resources: { cpuCores: 2, ramGB: 4, diskSizeGB: 20 }
    })).toBe(true)
    expect(isValidVMInfo({
      id: 'vm-1',
      name: 'Web',
      internalName: 'vm-abc',
      os: 'ubuntu',
      status: 'bogus',
      resources: { cpuCores: 2, ramGB: 4, diskSizeGB: 20 }
    })).toBe(false)
    expect(isValidVMInfo({
      id: 'vm-1',
      name: 'Web',
      internalName: 'vm-abc',
      os: 'ubuntu',
      status: 'running',
      resources: null
    })).toBe(false)
  })

  it('keeps VM resource limit constants consistent with ConfigDefaults', () => {
    expect(ConfigDefaults.qemu.cpuCores).toBe(DEFAULT_VM_CPU_CORES)
    expect(ConfigDefaults.qemu.ramGB).toBe(DEFAULT_VM_RAM_GB)
    expect(ConfigDefaults.storage.sizeGB).toBe(DEFAULT_VM_DISK_SIZE_GB)
    expect(ConfigDefaults.limits.minCpuCores).toBe(MIN_VM_CPU_CORES)
    expect(ConfigDefaults.limits.maxCpuCores).toBe(MAX_VM_CPU_CORES)
    expect(ConfigDefaults.limits.minRamGB).toBe(MIN_VM_RAM_GB)
    expect(ConfigDefaults.limits.maxRamGB).toBe(MAX_VM_RAM_GB)
    expect(ConfigDefaults.limits.minDiskSizeGB).toBe(MIN_VM_DISK_SIZE_GB)
    expect(ConfigDefaults.limits.maxDiskSizeGB).toBe(MAX_VM_DISK_SIZE_GB)
  })
})

describe('types/config.types — config type guards', () => {
  it('validates DisplayConfig', () => {
    expect(isValidDisplayConfig({ type: 'spice', port: 5901 })).toBe(true)
    expect(isValidDisplayConfig({ type: 'vnc', port: 5900 })).toBe(true)
    expect(isValidDisplayConfig({ type: 'spice', port: 0 })).toBe(false)
    expect(isValidDisplayConfig({ type: 'rdp', port: 3389 })).toBe(false)
    expect(isValidDisplayConfig(null)).toBe(false)
  })

  it('validates NetworkConfig', () => {
    expect(isValidNetworkConfig({ bridge: 'virbr0' })).toBe(true)
    expect(isValidNetworkConfig({ bridge: '' })).toBe(false)
    expect(isValidNetworkConfig({})).toBe(false)
    expect(isValidNetworkConfig(undefined)).toBe(false)
  })

  it('validates StorageConfig', () => {
    expect(isValidStorageConfig({ path: '/disks/vm.hdi', sizeGB: 50 })).toBe(true)
    expect(isValidStorageConfig({ path: '', sizeGB: 50 })).toBe(false)
    expect(isValidStorageConfig({ path: '/disks/vm.hdi', sizeGB: 0 })).toBe(false)
    expect(isValidStorageConfig(null)).toBe(false)
  })

  it('validates VMCompleteConfig', () => {
    expect(isValidVMCompleteConfig({
      vm: { id: '1', name: 'VM', internalName: 'vm-1' }
    })).toBe(true)
    expect(isValidVMCompleteConfig({ vm: null })).toBe(false)
    expect(isValidVMCompleteConfig({ vm: { id: '1', name: 'VM' } })).toBe(false)
    expect(isValidVMCompleteConfig(null)).toBe(false)
  })

  it('validates VMHardwarePassthroughConfig including ROM path traversal and duplicate PCI addresses', () => {
    expect(isValidGpuPassthroughConfig(null)).toBe(false)
    expect(isValidGpuPassthroughConfig({})).toBe(true)
    expect(isValidGpuPassthroughConfig({
      gpuPciAddress: '01:00.0',
      gpuAudioPciAddress: '01:00.1',
      gpuRomfile: '/var/lib/infinization/roms/rtx.rom'
    })).toBe(true)

    // Non-string / malformed PCI addresses
    expect(isValidGpuPassthroughConfig({ gpuPciAddress: 123 })).toBe(false)
    expect(isValidGpuPassthroughConfig({ gpuPciAddress: 'bad' })).toBe(false)
    expect(isValidGpuPassthroughConfig({ gpuAudioPciAddress: 123 })).toBe(false)
    expect(isValidGpuPassthroughConfig({ gpuAudioPciAddress: 'bad' })).toBe(false)

    // Duplicate GPU and audio PCI address
    expect(isValidGpuPassthroughConfig({
      gpuPciAddress: '01:00.0',
      gpuAudioPciAddress: '01:00.0'
    })).toBe(false)

    // ROM file outside allowed directory or path traversal
    expect(isValidGpuPassthroughConfig({ gpuRomfile: 42 })).toBe(false)
    expect(isValidGpuPassthroughConfig({ gpuRomfile: '/etc/passwd' })).toBe(false)
    expect(isValidGpuPassthroughConfig({
      gpuRomfile: '/var/lib/infinization/roms/../../etc/shadow'
    })).toBe(false)
  })
})

describe('core/HypervisorBackend re-export', () => {
  it('re-exports getHypervisorKind returning qemu or hyperion', () => {
    const kind = getHypervisorKind()
    expect(['qemu', 'hyperion']).toContain(kind)
  })
})

describe('types/unattended.types — type guards, timeouts, and error factory', () => {
  it('returns OS-specific installation timeouts and default fallback', () => {
    expect(getInstallationTimeout('ubuntu')).toBe(OS_INSTALLATION_TIMEOUTS.ubuntu)
    expect(getInstallationTimeout('fedora')).toBe(OS_INSTALLATION_TIMEOUTS.fedora)
    expect(getInstallationTimeout('windows10')).toBe(OS_INSTALLATION_TIMEOUTS.windows10)
    expect(getInstallationTimeout('windows11')).toBe(OS_INSTALLATION_TIMEOUTS.windows11)
    expect(getInstallationTimeout('other' as any)).toBe(DEFAULT_INSTALLATION_TIMEOUT)
  })

  it('validates OS types and installation phases', () => {
    expect(isValidOSType('ubuntu')).toBe(true)
    expect(isValidOSType('windows11')).toBe(true)
    expect(isValidOSType('arch')).toBe(false)

    expect(isValidInstallationPhase('generating_iso')).toBe(true)
    expect(isValidInstallationPhase('completed')).toBe(true)
    expect(isValidInstallationPhase('bogus')).toBe(false)
  })

  it('validates UnattendedInstallConfig required and optional fields', () => {
    const valid = {
      vmId: 'vm-1',
      os: 'ubuntu',
      username: 'admin',
      password: 'password',
      productKey: 'KEY',
      applications: [],
      scripts: [],
      locale: 'en_US',
      timezone: 'UTC',
      hostname: 'host1'
    }
    expect(isValidInstallConfig(valid)).toBe(true)
    expect(isValidInstallConfig(null)).toBe(false)
    expect(isValidInstallConfig({ ...valid, vmId: '' })).toBe(false)
    expect(isValidInstallConfig({ ...valid, os: 'dos' })).toBe(false)
    expect(isValidInstallConfig({ ...valid, username: '' })).toBe(false)
    expect(isValidInstallConfig({ ...valid, password: '' })).toBe(false)
    expect(isValidInstallConfig({ ...valid, productKey: 123 })).toBe(false)
    expect(isValidInstallConfig({ ...valid, applications: 'not-arr' })).toBe(false)
    expect(isValidInstallConfig({ ...valid, scripts: {} })).toBe(false)
    expect(isValidInstallConfig({ ...valid, locale: 1 })).toBe(false)
    expect(isValidInstallConfig({ ...valid, timezone: false })).toBe(false)
    expect(isValidInstallConfig({ ...valid, hostname: 99 })).toBe(false)
  })

  it('creates and identifies UnattendedError instances', () => {
    const cause = new Error('root')
    const err = createUnattendedError(UnattendedErrorCode.ISO_GENERATION_FAILED, 'iso failed', cause, 'vm-1', { step: 1 })
    expect(err).toBeInstanceOf(UnattendedError)
    expect(isUnattendedError(err)).toBe(true)
    expect(isUnattendedError(new Error('plain'))).toBe(false)
    expect(err.code).toBe(UnattendedErrorCode.ISO_GENERATION_FAILED)
    expect(err.cause).toBe(cause)
    expect(err.vmId).toBe('vm-1')
    expect(err.context).toEqual({ step: 1 })
  })
})
