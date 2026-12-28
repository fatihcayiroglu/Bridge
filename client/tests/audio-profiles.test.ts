// client/tests/audio-profiles.test.ts — sound profiles for speaking, gaming and music (D15-04-11): what each sets,
// that "own settings" sends exactly as before profiles, and that choosing one in Settings > Devices sets the switches.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { setLocale } from '../js/core/i18n/index.ts';
import {
  AUDIO_PROFILES, PROFILE_KEY, captureOf, isProfile, mergeFmtp, p2pOpus, processingOf, readProfile, saveProfile,
  sendingOf, sfuCodecOptions,
} from '../js/core/voice/audio-profiles.ts';

const registryCall = vi.hoisted(() => vi.fn());
vi.mock('../js/core/bridge-registry.js', () => ({
  BridgeRegistry: { call: registryCall, get: vi.fn(), has: vi.fn(() => false), register: vi.fn(), unregister: vi.fn() },
}));
vi.mock('../js/core/bridge-registry.ts', () => ({
  BridgeRegistry: { call: registryCall, get: vi.fn(), has: vi.fn(() => false), register: vi.fn(), unregister: vi.fn() },
}));

import DevicesTab from '../js/core/settings/tabs/DevicesTab.svelte';

beforeAll(async () => { await setLocale('en'); });
beforeEach(() => { localStorage.clear(); registryCall.mockReset(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('profiles', () => {
  it('own settings send as before: stereo, pauses not sent, repair, 20 ms, no bitrate of its own', () => {
    expect(sfuCodecOptions('custom')).toEqual({ opusStereo: true, opusDtx: true, opusFec: true, opusPtime: 20, opusMaxPlaybackRate: 48_000 });
    expect(p2pOpus('custom', 128_000)).toEqual({ bitrate: 128_000, fmtp: ['useinbandfec=1', 'usedtx=1', 'stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=128000'] });
    expect(processingOf('custom')).toBeNull();
    expect(captureOf('custom')).toEqual({});
  });

  it('speaking keeps every filter and a small mono stream; gaming sends every packet sooner; music has no filter and stereo', () => {
    expect(processingOf('speech')).toEqual({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
    expect(sfuCodecOptions('speech')).toMatchObject({ opusStereo: false, opusDtx: true, opusPtime: 20, opusMaxAverageBitrate: 32_000 });
    expect(sfuCodecOptions('gaming')).toMatchObject({ opusStereo: false, opusDtx: false, opusFec: true, opusPtime: 10, opusMaxAverageBitrate: 48_000 });
    expect(processingOf('music')).toEqual({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
    expect(sfuCodecOptions('music')).toMatchObject({ opusStereo: true, opusDtx: false, opusMaxAverageBitrate: 128_000 });
    expect(captureOf('music')).toEqual({ channelCount: { ideal: 2 } });
    expect(captureOf('gaming')).toEqual({});
    expect(p2pOpus('gaming', 128_000)).toEqual({ bitrate: 48_000, fmtp: ['useinbandfec=1', 'usedtx=0', 'stereo=0', 'sprop-stereo=0', 'ptime=10', 'maxaveragebitrate=48000'] });
    // A copy each time: nothing outside can change a profile.
    const s = sendingOf('speech');
    s.bitrate = 1;
    expect(sendingOf('speech').bitrate).toBe(32_000);
  });

  it('is kept on this device, and anything else reads as own settings', () => {
    expect(AUDIO_PROFILES).toEqual(['custom', 'speech', 'gaming', 'music']);
    expect(readProfile()).toBe('custom');
    saveProfile('music');
    expect(localStorage.getItem(PROFILE_KEY)).toBe('music');
    expect(readProfile()).toBe('music');
    localStorage.setItem(PROFILE_KEY, 'loud');
    expect(readProfile()).toBe('custom');
    expect(isProfile('gaming')).toBe(true);
    expect(isProfile(3)).toBe(false);
    const broken = { getItem: () => { throw new Error('no storage'); }, setItem: () => { throw new Error('no storage'); } };
    expect(readProfile(broken)).toBe('custom');
    expect(() => saveProfile('speech', broken)).not.toThrow();
    expect(readProfile(null)).toBe('custom');
  });

  it('an fmtp line keeps what it had and takes the profile value for each name the profile sets', () => {
    expect(mergeFmtp('minptime=10;useinbandfec=1;usedtx=1', ['usedtx=0', 'stereo=1'])).toBe('minptime=10;useinbandfec=1;usedtx=0;stereo=1');
    expect(mergeFmtp(undefined, ['usedtx=0'])).toBe('usedtx=0');
    expect(mergeFmtp(' ; ', [])).toBe('');
  });
});

describe('Settings > Devices', () => {
  beforeEach(() => {
    const track = { kind: 'audio', stop: vi.fn() };
    vi.stubGlobal('navigator', {
      ...navigator,
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [track], getAudioTracks: () => [track] })),
        enumerateDevices: vi.fn(async () => []),
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
      },
    });
  });
  const store = () => ({ save: vi.fn(), setDevicePreference: vi.fn(), error: null }) as never;
  const save = () => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.classList.contains('btn--primary'))!;
  const switches = () => [...document.querySelectorAll<HTMLButtonElement>('.toggle-btn')].map((b) => b.getAttribute('aria-checked'));

  it('a profile sets the three switches and is saved with them', async () => {
    const view = render(DevicesTab, { props: { store: store() } });
    const select = await waitFor(() => view.getByTestId('audio-profile') as HTMLSelectElement);
    expect(select.value).toBe('custom');
    await fireEvent.change(select, { target: { value: 'music' } });
    expect(switches()).toEqual(['false', 'false', 'false']);
    expect(view.getByTestId('audio-profile-desc').textContent).toContain('next call');
    await fireEvent.click(save());
    await waitFor(() => expect(registryCall).toHaveBeenCalledWith('voice:applyDeviceSettings',
      expect.objectContaining({ noiseSuppression: false, echoCancellation: false, autoGainControl: false })));
    expect(localStorage.getItem(PROFILE_KEY)).toBe('music');
    expect(localStorage.getItem('bridge:device:gain')).toBe('false');
    await fireEvent.change(select, { target: { value: 'speech' } });
    expect(switches()).toEqual(['true', 'true', 'true']);
    await fireEvent.change(select, { target: { value: 'nonsense' } });
    expect(switches()).toEqual(['true', 'true', 'true']);
  });

  it('a switch changed by hand makes the settings the person\'s own again', async () => {
    localStorage.setItem(PROFILE_KEY, 'gaming');
    const view = render(DevicesTab, { props: { store: store() } });
    const select = await waitFor(() => view.getByTestId('audio-profile') as HTMLSelectElement);
    expect(select.value).toBe('gaming');
    await fireEvent.click(view.getByTestId('audio-gain'));
    expect((view.getByTestId('audio-profile') as HTMLSelectElement).value).toBe('custom');
    expect(view.getByTestId('audio-profile-desc').textContent).not.toContain('next call');
  });
});
