import { afterEach, describe, expect, it, vi } from 'vitest';
import { clampFloatingRect } from '../js/core/floating-position.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty('--toast-room');
});

describe('clampFloatingRect', () => {
  it('clamps inside visualViewport with offsets, safe-area insets, and toast room', () => {
    vi.stubGlobal('window', {
      innerWidth: 1200,
      innerHeight: 900,
      visualViewport: { offsetLeft: 10, offsetTop: 20, width: 400, height: 300 },
    });
    vi.stubGlobal('getComputedStyle', () => ({
      getPropertyValue: (prop: string) => {
        if (prop === '--safe-left') return '16px';
        if (prop === '--safe-top') return '24px';
        if (prop === '--safe-right') return '12px';
        if (prop === '--safe-bottom') return '20px';
        return '';
      },
    }));
    document.documentElement.style.setProperty('--toast-room', '40px');

    expect(clampFloatingRect({ left: -50, top: -50, width: 100, height: 80, margin: 8 })).toEqual({
      left: 26,
      top: 44,
    });
    expect(clampFloatingRect({ left: 999, top: 999, width: 100, height: 80, margin: 8 })).toEqual({
      left: 298,
      top: 180,
    });
  });

  it('falls back to layout viewport when visualViewport is absent and handles non-finite margin', () => {
    vi.stubGlobal('window', {
      innerWidth: 500,
      innerHeight: 400,
      visualViewport: null,
    });
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));

    expect(clampFloatingRect({ left: 0, top: 0, width: 100, height: 50, margin: Number.NaN })).toEqual({
      left: 8,
      top: 8,
    });
    expect(clampFloatingRect({ left: 600, top: 600, width: 100, height: 50 })).toEqual({
      left: 392,
      top: 342,
    });
  });

  it('handles non-DOM environments safely when window and document are undefined', () => {
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('document', undefined);

    expect(clampFloatingRect({ left: 0, top: 0, width: 120, height: 60, margin: 10 })).toEqual({
      left: 10,
      top: 10,
    });
  });
});
