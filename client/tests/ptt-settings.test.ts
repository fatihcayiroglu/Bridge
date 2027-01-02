import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PTT_CHANGED_EVENT,
  PTT_DEFAULTS,
  PTT_STORAGE_KEY,
  isPttUsable,
  loadPttSettings,
  savePttSettings,
} from '../js/core/voice/ptt-settings.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('ptt-settings persistence and validation', () => {
  it('returns safe defaults when storage is empty or contains malformed JSON', () => {
    expect(loadPttSettings()).toEqual(PTT_DEFAULTS);

    localStorage.setItem(PTT_STORAGE_KEY, '{not-valid-json');
    expect(loadPttSettings()).toEqual(PTT_DEFAULTS);
  });

  it('validates stored fields strictly and rejects invalid keys or releaseDelay', () => {
    localStorage.setItem(PTT_STORAGE_KEY, JSON.stringify({
      enabled: true,
      mode: 'toggle',
      key: { code: 'KeyV', label: 'V' },
      releaseDelay: 350,
    }));
    expect(loadPttSettings()).toEqual({
      enabled: true,
      mode: 'toggle',
      key: { code: 'KeyV', label: 'V' },
      releaseDelay: 350,
    });

    localStorage.setItem(PTT_STORAGE_KEY, JSON.stringify({
      enabled: 'yes',
      mode: 'invalid',
      key: { code: 123, label: 'V' },
      releaseDelay: 'fast',
    }));
    expect(loadPttSettings()).toEqual(PTT_DEFAULTS);

    localStorage.setItem(PTT_STORAGE_KEY, JSON.stringify({
      enabled: true,
      mode: 'hold',
      key: 'KeyV',
      releaseDelay: Number.NaN,
    }));
    expect(loadPttSettings()).toEqual({
      enabled: true,
      mode: 'hold',
      key: null,
      releaseDelay: PTT_DEFAULTS.releaseDelay,
    });
  });

  it('persists settings, dispatches change event, and tolerates quota errors', () => {
    const onChanged = vi.fn();
    document.addEventListener(PTT_CHANGED_EVENT, onChanged);
    try {
      savePttSettings({
        enabled: true,
        mode: 'toggle',
        key: { code: 'Space', label: 'Space' },
        releaseDelay: 150,
      });
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(loadPttSettings()).toEqual({
        enabled: true,
        mode: 'toggle',
        key: { code: 'Space', label: 'Space' },
        releaseDelay: 150,
      });

      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
      expect(() => savePttSettings(PTT_DEFAULTS)).not.toThrow();
      expect(onChanged).toHaveBeenCalledTimes(2);
    } finally {
      document.removeEventListener(PTT_CHANGED_EVENT, onChanged);
    }
  });

  it('reports usability only when enabled and bound to a key', () => {
    expect(isPttUsable(PTT_DEFAULTS)).toBe(false);
    expect(isPttUsable({ ...PTT_DEFAULTS, enabled: true, key: null })).toBe(false);
    expect(isPttUsable({ ...PTT_DEFAULTS, enabled: false, key: { code: 'KeyV', label: 'V' } })).toBe(false);
    expect(isPttUsable({ ...PTT_DEFAULTS, enabled: true, key: { code: 'KeyV', label: 'V' } })).toBe(true);
  });

  it('falls back safely when localStorage or document is unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('document', undefined);
    expect(loadPttSettings()).toEqual(PTT_DEFAULTS);
    expect(() => savePttSettings(PTT_DEFAULTS)).not.toThrow();
  });
});
