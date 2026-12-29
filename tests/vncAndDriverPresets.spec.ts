import { VncConfig } from '../src/display/VncConfig'
import { DisplayError, DisplayErrorCode, VNC_MAX_PASSWORD_LENGTH } from '../src/types/display.types'
import { detectOSType, DRIVER_PRESETS, getDriverPreset, getDriverPresetForOS } from '../src/config/DriverPresets'

describe('VncConfig', () => {
  it('generates args with and without password and exposes getters & static helpers', () => {
    const cfg = new VncConfig({ display: 5, addr: '127.0.0.1', password: true })
    expect(cfg.getDisplay()).toBe(5)
    expect(cfg.getPort()).toBe(5905)
    expect(cfg.getAddr()).toBe('127.0.0.1')
    expect(cfg.hasPassword()).toBe(true)
    expect(cfg.generateArgs()).toEqual({
      args: ['-vnc', '127.0.0.1:5,password=on', '-vga', 'std'],
      vgaType: 'std'
    })

    const noPass = new VncConfig({ display: 0, addr: '::1' })
    expect(noPass.hasPassword()).toBe(false)
    expect(noPass.generateArgs()).toEqual({
      args: ['-vnc', '::1:0', '-vga', 'std'],
      vgaType: 'std'
    })

    const hostCfg = new VncConfig({ display: 12, addr: 'vm-host.local' })
    expect(hostCfg.getAddr()).toBe('vm-host.local')

    expect(VncConfig.displayToPort(1)).toBe(5901)
    expect(VncConfig.portToDisplay(5901)).toBe(1)
    expect(VncConfig.getMaxPasswordLength()).toBe(VNC_MAX_PASSWORD_LENGTH)
  })

  it('rejects non-integer display, out-of-range display, empty addr, and malformed addr', () => {
    expect(() => new VncConfig({ display: 1.5 })).toThrow(DisplayError)
    expect(() => new VncConfig({ display: -1 })).toThrow(DisplayError)
    expect(() => new VncConfig({ display: 100 })).toThrow(DisplayError)

    try {
      new VncConfig({ display: 0, addr: '   ' })
      fail('expected throw')
    } catch (err) {
      expect(err).toBeInstanceOf(DisplayError)
      expect((err as DisplayError).code).toBe(DisplayErrorCode.INVALID_ADDRESS)
    }

    try {
      new VncConfig({ display: 0, addr: 'bad addr!!' })
      fail('expected throw')
    } catch (err) {
      expect(err).toBeInstanceOf(DisplayError)
      expect((err as DisplayError).code).toBe(DisplayErrorCode.INVALID_ADDRESS)
    }
  })
})

describe('DriverPresets', () => {
  it('detects windows, linux, legacy, and default OS types', () => {
    expect(detectOSType('Windows 11')).toBe('windows')
    expect(detectOSType('win10')).toBe('windows')
    expect(detectOSType('windows')).toBe('windows')
    expect(detectOSType('Ubuntu 24.04')).toBe('linux')
    expect(detectOSType('Fedora 42')).toBe('linux')
    expect(detectOSType('Alpine Linux')).toBe('linux')
    expect(detectOSType('FreeDOS')).toBe('legacy')
    expect(detectOSType('FreeBSD 14')).toBe('legacy')
    expect(detectOSType('macOS Sonoma')).toBe('legacy')
    expect(detectOSType(null)).toBe('default')
    expect(detectOSType('   ')).toBe('default')
    expect(detectOSType('TempleOS')).toBe('default')
  })

  it('returns matching presets via getDriverPreset and getDriverPresetForOS', () => {
    expect(getDriverPreset('windows')).toEqual(DRIVER_PRESETS.windows)
    expect(getDriverPreset('linux')).toEqual(DRIVER_PRESETS.linux)
    expect(getDriverPreset('legacy')).toEqual(DRIVER_PRESETS.legacy)
    expect(getDriverPreset('unknown' as any)).toEqual(DRIVER_PRESETS.default)

    expect(getDriverPresetForOS('Windows 11').diskCacheMode).toBe('none')
    expect(getDriverPresetForOS('Ubuntu').diskCacheMode).toBe('writeback')
    expect(getDriverPresetForOS('FreeDOS').diskBus).toBe('ide')
    expect(getDriverPresetForOS(undefined)).toEqual(DRIVER_PRESETS.default)
  })
})
