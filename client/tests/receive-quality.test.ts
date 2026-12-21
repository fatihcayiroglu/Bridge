// P8-03 — per-receiver video quality: persistence/fail-safe rules and the settings control.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup, waitFor } from '@testing-library/svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import {
  RECEIVE_QUALITY_CHANGED_EVENT, RECEIVE_QUALITY_DEFAULT, RECEIVE_QUALITY_STORAGE_KEY,
  isReceiveQuality, layersForQuality, loadReceiveQuality, saveReceiveQuality,
} from '../js/core/voice/receive-quality.ts';
import ReceiveQualityControl from '../js/core/voice/ReceiveQualityControl.svelte';

beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  cleanup();
  BridgeRegistry.unregister('rtc');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('receive-quality', () => {
  it('recognises only the three levels and maps each to a distinct spatial layer', () => {
    expect(RECEIVE_QUALITY_DEFAULT).toBe('high');
    expect(isReceiveQuality('low')).toBe(true);
    expect(isReceiveQuality('medium')).toBe(true);
    expect(isReceiveQuality('high')).toBe(true);
    for (const bad of ['', 'ultra', null, undefined, 1, {}]) expect(isReceiveQuality(bad)).toBe(false);
    expect(layersForQuality('low')).toEqual({ spatialLayer: 0, temporalLayer: 0 });
    expect(layersForQuality('medium')).toEqual({ spatialLayer: 1, temporalLayer: 0 });
    expect(layersForQuality('high')).toEqual({ spatialLayer: 2, temporalLayer: 0 });
    // A caller mutating its copy must not change the table.
    const copy = layersForQuality('low');
    copy.spatialLayer = 9;
    expect(layersForQuality('low').spatialLayer).toBe(0);
  });

  it('stores the choice, notifies listeners, and refuses an invalid value', () => {
    const seen: string[] = [];
    const listener = (event: Event) => seen.push((event as CustomEvent<{ quality: string }>).detail.quality);
    document.addEventListener(RECEIVE_QUALITY_CHANGED_EVENT, listener);
    try {
      expect(loadReceiveQuality()).toBe('high');
      expect(saveReceiveQuality('low')).toBe(true);
      expect(localStorage.getItem(RECEIVE_QUALITY_STORAGE_KEY)).toBe('low');
      expect(loadReceiveQuality()).toBe('low');
      expect(seen).toEqual(['low']);

      expect(saveReceiveQuality('ultra' as never)).toBe(false);
      expect(localStorage.getItem(RECEIVE_QUALITY_STORAGE_KEY)).toBe('low');
      expect(seen).toEqual(['low']);
    } finally {
      document.removeEventListener(RECEIVE_QUALITY_CHANGED_EVENT, listener);
    }
  });

  it('falls back to high for unreadable storage and never throws on write failure', () => {
    localStorage.setItem(RECEIVE_QUALITY_STORAGE_KEY, 'ultra');
    expect(loadReceiveQuality()).toBe('high');

    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => { throw new Error('blocked'); });
    expect(loadReceiveQuality()).toBe('high');

    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
    expect(saveReceiveQuality('medium')).toBe(true);
  });

  it('works when localStorage is absent (SSR/private shell)', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(loadReceiveQuality()).toBe('high');
    expect(saveReceiveQuality('medium')).toBe(true);
  });
});

describe('ReceiveQualityControl', () => {
  it('applies the saved value on mount and on every change', async () => {
    saveReceiveQuality('low');
    const setReceiveQuality = vi.fn(() => true);
    BridgeRegistry.register('rtc', { setReceiveQuality });
    const ui = render(ReceiveQualityControl);

    await waitFor(() => expect(setReceiveQuality).toHaveBeenCalledWith('low'));
    const select = ui.getByTestId('receive-quality-select') as HTMLSelectElement;
    expect(select.value).toBe('low');

    await fireEvent.change(select, { target: { value: 'medium' } });
    expect(setReceiveQuality).toHaveBeenLastCalledWith('medium');
    expect(localStorage.getItem(RECEIVE_QUALITY_STORAGE_KEY)).toBe('medium');

    await fireEvent.change(select, { target: { value: 'high' } });
    expect(setReceiveQuality).toHaveBeenLastCalledWith('high');
    expect(localStorage.getItem(RECEIVE_QUALITY_STORAGE_KEY)).toBe('high');
  });

  it('still renders and saves when no RTC owner exists yet', async () => {
    BridgeRegistry.unregister('rtc');
    const ui = render(ReceiveQualityControl);
    const select = ui.getByTestId('receive-quality-select') as HTMLSelectElement;
    await fireEvent.change(select, { target: { value: 'low' } });
    expect(localStorage.getItem(RECEIVE_QUALITY_STORAGE_KEY)).toBe('low');
    expect(ui.getByTestId('receive-quality')).toBeTruthy();
  });

  it('ignores a value outside the known levels', async () => {
    const setReceiveQuality = vi.fn(() => true);
    BridgeRegistry.register('rtc', { setReceiveQuality });
    const ui = render(ReceiveQualityControl);
    await waitFor(() => expect(setReceiveQuality).toHaveBeenCalled());
    setReceiveQuality.mockClear();
    const select = ui.getByTestId('receive-quality-select') as HTMLSelectElement;
    select.value = 'ultra';
    await fireEvent.change(select);
    expect(setReceiveQuality).not.toHaveBeenCalled();
  });

  it('tolerates an RTC owner that does not implement the method', async () => {
    BridgeRegistry.register('rtc', {});
    expect(() => render(ReceiveQualityControl)).not.toThrow();
  });
});
