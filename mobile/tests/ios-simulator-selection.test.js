'use strict';
const { selectSimulator } = require('../../e2e/ios/select-simulator.cjs');
const runtime = 'com.apple.CoreSimulator.SimRuntime.iOS-18-5';
const other = 'com.apple.CoreSimulator.SimRuntime.iOS-26-2';
const phone = (n, name = 'iPhone SE (3rd generation)', extra = {}) => ({
  name, udid: `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
  state: 'Shutdown', isAvailable: true, ...extra,
});
describe('explicit iOS simulator runtime selection', () => {
  it('uses the requested runtime even when a newer runtime is installed', () => {
    expect(selectSimulator({ devices: { [runtime]: [phone(1)], [other]: [phone(2)] } }, runtime))
      .toMatchObject({ runtime, udid: phone(1).udid });
  });
  it('never falls back to another installed OS when the requested one is missing', () => {
    expect(() => selectSimulator({ devices: { [other]: [phone(2)] } }, runtime)).toThrow('IOS_RUNTIME_NOT_AVAILABLE');
  });
  it.each(['', undefined, 'com.apple.CoreSimulator.SimRuntime.tvOS-18-5', 'latest'])('rejects an unspecified or non-iOS runtime: %s', value => {
    expect(() => selectSimulator({ devices: {} }, value)).toThrow('EXPLICIT_IOS_RUNTIME_REQUIRED');
  });
  it('rejects unavailable or malformed devices and iPads', () => {
    expect(() => selectSimulator({ devices: { [runtime]: [phone(1, 'iPad'), phone(2, undefined, { isAvailable: false }), phone(3, undefined, { udid: 'broken' })] } }, runtime))
      .toThrow('IOS_PHONE_NOT_AVAILABLE');
  });
  it('is stable across inventory order and boot-state changes', () => {
    const a = phone(1), b = phone(2, 'iPhone 16');
    expect(selectSimulator({ devices: { [runtime]: [b, a] } }, runtime).udid)
      .toBe(selectSimulator({ devices: { [runtime]: [{ ...a, state: 'Booted' }, b] } }, runtime).udid);
  });
});
