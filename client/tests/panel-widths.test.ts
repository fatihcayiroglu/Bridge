// Adjustable widths of the channel panel and the member list (D11-09-13, D11-05-08): bounds, snapping to the usual
// width, kept on this device, by pointer and by keyboard, and only above the drawer width.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { BOUNDS, PANEL_FOLDED_KEY, PANEL_WIDTHS_KEY, SNAP_PX, applyFolded, applyWidths, clampWidth, isFolded, loadFolded, loadWidths, setFolded, setWidth, widthForKey } from '../js/core/layout/panel-widths.ts';
import { attachResizer, initPanelResize, toggleChannelSidebar } from '../js/core/layout/panel-resize.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { setLocale } from '../js/core/i18n/index.ts';

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = () => document.documentElement;

beforeAll(async () => { await setLocale('en'); });
beforeEach(() => { localStorage.clear(); applyWidths({}); document.body.innerHTML = ''; document.documentElement.dir = ''; });
afterEach(() => { localStorage.clear(); applyWidths({}); applyFolded({ sidebar: false, members: false }); });

describe('the widths', () => {
  it('stay within bounds, and snap to the usual width when near it', () => {
    expect(clampWidth('sidebar', 10)).toBe(BOUNDS.sidebar.min);
    expect(clampWidth('sidebar', 9999)).toBe(BOUNDS.sidebar.max);
    expect(clampWidth('members', 300.4)).toBe(300);
    expect(clampWidth('sidebar', BOUNDS.sidebar.usual + SNAP_PX)).toBe(BOUNDS.sidebar.usual);
    expect(clampWidth('sidebar', BOUNDS.sidebar.usual + SNAP_PX + 1)).toBe(BOUNDS.sidebar.usual + SNAP_PX + 1);
    expect(clampWidth('sidebar', Number.NaN)).toBeNull();
  });

  it('are kept on this device, shown on the page, and a usual width keeps nothing', () => {
    expect(setWidth('sidebar', 320)).toBe(320);
    expect(JSON.parse(localStorage.getItem(PANEL_WIDTHS_KEY)!)).toEqual({ sidebar: 320 });
    expect(root().style.getPropertyValue('--user-sidebar-width')).toBe('320px');
    expect(root().dataset.panelWidths).toBe('');
    setWidth('members', 200);
    expect(loadWidths()).toEqual({ sidebar: 320, members: 200 });
    setWidth('sidebar', null);
    setWidth('members', BOUNDS.members.usual + 3);
    expect(localStorage.getItem(PANEL_WIDTHS_KEY)).toBeNull();
    expect(root().style.getPropertyValue('--user-sidebar-width')).toBe('');
    expect(root().dataset.panelWidths).toBeUndefined();
  });

  it('read back from storage only what is a width', () => {
    localStorage.setItem(PANEL_WIDTHS_KEY, JSON.stringify({ sidebar: 5000, members: 'wide', other: 9 }));
    expect(loadWidths()).toEqual({ sidebar: BOUNDS.sidebar.max });
    localStorage.setItem(PANEL_WIDTHS_KEY, '{not json');
    expect(loadWidths()).toEqual({});
  });

  it('move with the keys, towards the conversation to widen, and the other way in a right-to-left page', () => {
    expect(widthForKey('sidebar', 256, 'ArrowRight', false)).toBe(264);
    expect(widthForKey('sidebar', 256, 'ArrowLeft', true)).toBe(224);
    expect(widthForKey('members', 244, 'ArrowLeft', false)).toBe(252);
    expect(widthForKey('sidebar', 256, 'ArrowLeft', false, true)).toBe(264);
    expect(widthForKey('sidebar', 256, 'Home', false)).toBe(BOUNDS.sidebar.min);
    expect(widthForKey('sidebar', 256, 'End', false)).toBe(BOUNDS.sidebar.max);
    expect(widthForKey('members', 300, 'Escape', false)).toBe(BOUNDS.members.usual);
    expect(widthForKey('members', 300, 'a', false)).toBeNull();
  });
});

describe('the edges', () => {
  function shell() {
    document.body.innerHTML = '<div class="channel-sidebar"></div><div class="member-list" id="member-list"></div>';
    return { sidebar: document.querySelector<HTMLElement>('.channel-sidebar')!, members: document.querySelector<HTMLElement>('#member-list')! };
  }

  it('are separators that a keyboard reaches, named and with their values', () => {
    const { sidebar, members } = shell();
    initPanelResize();
    const edge = sidebar.querySelector<HTMLElement>('.panel-resizer')!;
    expect(edge.getAttribute('role')).toBe('separator');
    expect(edge.getAttribute('aria-orientation')).toBe('vertical');
    expect(edge.getAttribute('aria-label')).toBe('Width of the channel panel');
    expect(edge.tabIndex).toBe(0);
    expect([edge.getAttribute('aria-valuemin'), edge.getAttribute('aria-valuemax'), edge.getAttribute('aria-valuenow')]).toEqual(['180', '420', '256']);
    expect(members.querySelector('.panel-resizer')!.getAttribute('aria-label')).toBe('Width of the member list');
    // Once each.
    initPanelResize();
    expect(sidebar.querySelectorAll('.panel-resizer')).toHaveLength(1);
  });

  it('change the width with the keys and go back with a double click', () => {
    const { sidebar } = shell();
    const edge = attachResizer(sidebar, 'sidebar', 'end')!;
    edge.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(edge.getAttribute('aria-valuenow')).toBe('420');
    expect(edge.getAttribute('aria-valuetext')).toBe('420 pixels');
    expect(root().style.getPropertyValue('--user-sidebar-width')).toBe('420px');
    edge.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }));
    expect(loadWidths().sidebar).toBe(388);
    edge.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(loadWidths()).toEqual({});
    expect(edge.getAttribute('aria-valuenow')).toBe('256');
  });

  it('follow a drag, the member list widening as it is dragged towards the conversation', () => {
    const { members } = shell();
    members.getBoundingClientRect = () => ({ width: 244 }) as DOMRect;
    const edge = attachResizer(members, 'members', 'start')!;
    const pointer = (type: string, clientX: number) => {
      const e = new MouseEvent(type, { clientX, button: 0, bubbles: true });
      Object.defineProperty(e, 'pointerId', { value: 1 });
      edge.dispatchEvent(e);
    };
    pointer('pointerdown', 1000);
    expect(root().classList.contains('is-resizing-panel')).toBe(true);
    pointer('pointermove', 940);
    expect(loadWidths().members).toBe(304);
    pointer('pointermove', 2000);
    expect(loadWidths().members).toBe(BOUNDS.members.min);
    pointer('pointerup', 2000);
    expect(root().classList.contains('is-resizing-panel')).toBe(false);
    pointer('pointermove', 900);
    expect(loadWidths().members).toBe(BOUNDS.members.min);
  });
});

describe('the edges, besides', () => {
  it('ignore other keys and other buttons, drag the other way in a right-to-left page, and measure a hidden panel by its width', () => {
    document.body.innerHTML = '<div class="channel-sidebar"></div>';
    const sidebar = document.querySelector<HTMLElement>('.channel-sidebar')!;
    sidebar.getBoundingClientRect = () => ({ width: 0 }) as DOMRect;
    const edge = attachResizer(sidebar, 'sidebar', 'end')!;
    expect(attachResizer(sidebar, 'sidebar', 'end')).toBeNull();
    const key = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    edge.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
    expect(loadWidths()).toEqual({});
    const pointer = (type: string, clientX: number, button = 0) => {
      const e = new MouseEvent(type, { clientX, button, bubbles: true });
      Object.defineProperty(e, 'pointerId', { value: 1 });
      edge.dispatchEvent(e);
    };
    pointer('pointerdown', 500, 2);
    expect(root().classList.contains('is-resizing-panel')).toBe(false);
    document.documentElement.setAttribute('dir', 'rtl');
    try {
      pointer('pointerdown', 500);
      pointer('pointermove', 460);
      // Leftwards in a right-to-left page widens the channel panel, from its kept width since it shows none.
      expect(loadWidths().sidebar).toBe(296);
      pointer('pointercancel', 460);
      expect(root().classList.contains('is-resizing-panel')).toBe(false);
    } finally {
      document.documentElement.removeAttribute('dir');
    }
  });
});

describe('folding a panel (D11-05-09)', () => {
  it('folds each panel by itself, keeps it on this device, and reads back only a yes', () => {
    expect(loadFolded()).toEqual({ sidebar: false, members: false });
    setFolded('members', true);
    expect(isFolded('members')).toBe(true);
    expect(isFolded('sidebar')).toBe(false);
    // The member list is folded by its owner; only the channel panel by the root.
    expect(root().hasAttribute('data-sidebar-folded')).toBe(false);
    setFolded('sidebar', true);
    expect(root().hasAttribute('data-sidebar-folded')).toBe(true);
    expect(JSON.parse(localStorage.getItem(PANEL_FOLDED_KEY)!)).toEqual({ sidebar: true, members: true });
    setFolded('sidebar', false); setFolded('members', false);
    expect(localStorage.getItem(PANEL_FOLDED_KEY)).toBeNull();
    localStorage.setItem(PANEL_FOLDED_KEY, JSON.stringify({ sidebar: 'yes', members: 1 }));
    expect(loadFolded()).toEqual({ sidebar: false, members: false });
    localStorage.setItem(PANEL_FOLDED_KEY, '{not json');
    expect(loadFolded()).toEqual({ sidebar: false, members: false });
  });

  it('the header button folds the channel panel and says whether it is open, after a reload too', () => {
    document.body.innerHTML = '<div class="channel-sidebar"></div><button id="btn-sidebar" data-bridge-action="toggleChannelSidebar"></button>';
    initPanelResize();
    const button = document.getElementById('btn-sidebar')!;
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-label')).toBe('Hide the channel panel');
    expect(BridgeRegistry.call('toggleChannelSidebar')).toBe(false);
    expect(root().hasAttribute('data-sidebar-folded')).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('aria-label')).toBe('Show the channel panel');
    expect(button.dataset.tip).toBe('Show the channel panel');
    // A new page comes back folded.
    applyFolded({ sidebar: false, members: false });
    initPanelResize();
    expect(root().hasAttribute('data-sidebar-folded')).toBe(true);
    expect(toggleChannelSidebar()).toBe(true);
    expect(root().hasAttribute('data-sidebar-folded')).toBe(false);
  });

  it('hides the folded channel panel only beside the conversation, and the button with it below that', () => {
    const css = fs.readFileSync(path.join(CLIENT, 'css/modules/panel-widths.css'), 'utf8');
    const wide = css.slice(css.indexOf('@media (min-width: 769px)'), css.indexOf('@media (max-width: 768px)'));
    expect(wide).toContain(':root[data-sidebar-folded] .channel-sidebar { display: none; }');
    expect(css).toMatch(/@media \(max-width: 768px\) \{\s*#btn-sidebar \{ display: none; \}/);
    const html = fs.readFileSync(path.join(CLIENT, 'index.html'), 'utf8');
    expect(html).toMatch(/id="btn-sidebar"[^>]*data-bridge-action="toggleChannelSidebar"[^>]*aria-expanded="true"/);
  });
});

describe('the stylesheet', () => {
  const css = fs.readFileSync(path.join(CLIENT, 'css/modules/panel-widths.css'), 'utf8');
  it('uses a chosen width only beside the conversation, after the layouts and the responsive rules', () => {
    expect(css).toMatch(/@media \(min-width: 769px\) \{\s*:root\[data-panel-widths\] \{\s*--shell-sidebar-width: var\(--user-sidebar-width, 256px\);\s*--shell-members-width: var\(--user-members-width, 244px\);/);
    expect(css).toMatch(/@media \(max-width: 768px\) \{\s*\.panel-resizer \{ display: none; \}/);
    const style = fs.readFileSync(path.join(CLIENT, 'css/style.css'), 'utf8');
    expect(style.indexOf('panel-widths.css')).toBeGreaterThan(style.indexOf('responsive-fixes.css'));
    expect(style.indexOf('panel-widths.css')).toBeGreaterThan(style.indexOf('layout-modes.css'));
    // The usual widths here are the tokens' own.
    const tokens = fs.readFileSync(path.join(CLIENT, 'css/tokens.css'), 'utf8');
    expect(tokens).toContain(`--shell-sidebar-width: ${BOUNDS.sidebar.usual}px;`);
    expect(tokens).toContain(`--shell-members-width: ${BOUNDS.members.usual}px;`);
  });
});
