// client/tests/foot-room.test.ts — where messages stand and what dialogs leave free. jsdom draws nothing, so the boxes are given;
// the real page is measured in e2e/tests/cross-browser-narrow.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { placeToasts } from '../js/core/toast-place.ts';
import { fitDialog, frontCover, seenDownTo } from '../js/core/dialog-room.ts';
import { clampFloatingRect } from '../js/core/floating-position.ts';

const root = document.documentElement;
const view = { offsetTop: 0, offsetLeft: 0, width: 390, height: 844 };
let toasts: HTMLElement;

function put(html: string, top: number, bottom: number, left = 0, right = 390): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  const part = host.firstElementChild as HTMLElement;
  document.body.append(part);
  part.getBoundingClientRect = () => ({ top, bottom, left, right, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => null });
  return part;
}
const foot = () => toasts.style.getPropertyValue('--toast-foot');

beforeEach(() => {
  vi.stubGlobal('innerWidth', 390); vi.stubGlobal('innerHeight', 844);
  view.height = 844;
  vi.stubGlobal('visualViewport', view);
  toasts = put('<div id="toast-container"></div>', 0, 0);
  // Its box follows the foot it is given, as in the page: 12 px above it, 62 px tall.
  toasts.getBoundingClientRect = () => { const bottom = 844 - (Number.parseFloat(foot()) || 0) - 12; return { top: bottom - 62, bottom, left: 12, right: 378, width: 366, height: 62, x: 12, y: bottom - 62, toJSON: () => null }; };
});
afterEach(() => {
  placeToasts(toasts, false);
  fitDialog(0);
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('messages', () => {
  it('stand above the message box, and the conversation leaves room for one that waits', () => {
    put('<div id="messages-area"></div>', 46, 720);
    put('<div id="msg-input-wrap"></div>', 720, 784);
    placeToasts(toasts, true, false);
    expect(foot()).toBe('124px');
    expect(root.style.getPropertyValue('--toast-hold')).toBe('');
    placeToasts(toasts, true, true);
    expect(root.style.getPropertyValue('--toast-hold')).toBe('74px');
    placeToasts(toasts, false);
    expect(foot()).toBe('');
    expect(root.style.getPropertyValue('--toast-hold')).toBe('');
    expect(root.style.getPropertyValue('--toast-room')).toBe('');
  });

  it('go up with the keyboard, also when nothing else does', () => {
    view.height = 490;
    placeToasts(toasts, true);
    expect(foot()).toBe('354px');
  });

  it('do not mind what lies beside them, or far above', () => {
    put('<div class="user-panel"></div>', 700, 844, -300, 0);
    put('<div role="dialog"></div>', 60, 300);
    placeToasts(toasts, true);
    expect(foot()).toBe('0px');
  });

  it('are rather over something than out of sight', () => {
    put('<div class="emoji-picker" role="dialog" aria-modal="true"></div>', 10, 784);
    placeToasts(toasts, true);
    expect(844 - Number.parseFloat(foot())).toBeGreaterThanOrEqual(62);
  });

  it('are left free by floating menus', () => {
    placeToasts(toasts, true);
    expect(clampFloatingRect({ left: 0, top: 800, width: 100, height: 200 }).top).toBeLessThanOrEqual(844 - 74 - 200);
  });
});

describe('dialogs', () => {
  it('end above the keyboard and above the messages, and get everything back', () => {
    const cover = put('<div style="position: fixed"><div role="dialog" aria-modal="true"></div></div>', 0, 844);
    const card = cover.firstElementChild as HTMLElement;
    card.getBoundingClientRect = () => ({ top: 100, bottom: 700, left: 0, right: 390, width: 390, height: 600, x: 0, y: 100, toJSON: () => null });
    expect(frontCover()).toBe(cover);
    view.height = 490;
    expect(seenDownTo()).toBe(490);
    fitDialog();
    expect(cover.style.getPropertyValue('--foot-room')).toBe('354px');
    placeToasts(toasts, true, true);
    expect(cover.style.getPropertyValue('--foot-room')).toBe(`${354 + 74 + 16}px`);
    expect(cover.style.getPropertyValue('--bridge-visual-viewport-height')).toBe(`${844 - 444}px`);
    view.height = 844;
    placeToasts(toasts, false);
    expect(cover.hasAttribute('data-foot-room')).toBe(false);
    expect(cover.style.getPropertyValue('--bridge-visual-viewport-height')).toBe('');
  });

  it('that lie beside their cover are moved up; boxes beside a button are left alone', () => {
    put('<div class="emoji-picker" role="dialog" aria-modal="true" style="position: fixed"></div>', 300, 784);
    expect(frontCover()).toBeNull();
    const sheet = put('<div role="dialog" aria-modal="true" style="position: fixed"></div>', 600, 844);
    view.height = 490;
    fitDialog();
    expect(sheet.dataset.footRoom).toBe('loose');
  });
});

describe('what a phone keeps for its camera and its home indicator', () => {
  afterEach(() => { for (const side of ['top', 'right', 'bottom', 'left']) root.style.removeProperty(`--safe-${side}`); });
  it('is left free by a menu on every side', () => {
    root.style.setProperty('--safe-left', '47px'); root.style.setProperty('--safe-right', '47px');
    root.style.setProperty('--safe-top', '20px'); root.style.setProperty('--safe-bottom', '34px');
    expect(clampFloatingRect({ left: 0, top: 0, width: 200, height: 100, margin: 8 })).toEqual({ left: 47, top: 20 });
    expect(clampFloatingRect({ left: 900, top: 900, width: 200, height: 100, margin: 8 })).toEqual({ left: 390 - 200 - 47, top: 844 - 100 - 34 });
  });
  it('is no more than the usual distance where it keeps less', () => {
    root.style.setProperty('--safe-left', '3px');
    expect(clampFloatingRect({ left: 0, top: 300, width: 200, height: 100, margin: 8 }).left).toBe(8);
  });
});
