// Draw Together page: whiteboards the channel keeps (D10-11-07), and the page's words in the user's language.
//
// The real page script runs here. What it sends to the host is read from postMessage on its parent,
// which in this test is the window itself.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const html = fs.readFileSync(path.join(__dirname, '../activities/draw-together/index.html'), 'utf8');
const body = /<body[^>]*>([\s\S]*?)<script>/i.exec(html)![1]!;
const script = /<script>([\s\S]*?)<\/script>/i.exec(html.slice(html.indexOf(body)))![1]!;

const sent: Array<Record<string, unknown>> = [];
function deliver(message: Record<string, unknown>): void {
  window.dispatchEvent(new MessageEvent('message', { data: message, source: window, origin: window.location.origin }));
}
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const sends = (event: string) => sent.filter((m) => m.type === 'draw-together:send' && m.event === event).map((m) => m.payload);
const BOARD = { id: '0b6f9d2e-4f43-4c51-9d1e-1f0c2a3b4c5d', title: 'Plan', strokeCount: 3, version: 2, mine: true, updatedAt: 1 };

beforeAll(() => {
  document.body.innerHTML = body;
  HTMLCanvasElement.prototype.getContext = function () {
    return new Proxy({}, { get: () => () => {}, set: () => true }) as unknown as CanvasRenderingContext2D;
  } as typeof HTMLCanvasElement.prototype.getContext;
  vi.spyOn(window, 'postMessage').mockImplementation(((message: Record<string, unknown>) => { sent.push(message); }) as typeof window.postMessage);
  new Function(script)();
  deliver({
    type: 'draw-together:init', channelId: 'c1', sessionId: 's1', userId: 'me', displayName: 'Me', avatarColor: '#123456', isHost: true,
    labels: { title: '🎨 Draw Together', pen: '✏️ Pen', undoHint: 'Undo (Ctrl+Z)', boardTitle: 'Board name', save: '💾 Save',
      strokes: '{count} strokes', saved: '{name} saved “{title}”.', errCHANGED: 'The board changed meanwhile.', count: '{count} people' },
  });
});
beforeEach(() => { sent.length = 0; });

describe('Draw Together page, its words', () => {
  it('shows the words the host sent, and keeps its own for those it did not', () => {
    expect(document.querySelector('h2')!.textContent).toBe('🎨 Draw Together');
    expect(document.querySelector('[data-tool="pen"]')!.textContent).toBe('✏️ Pen');
    expect(document.querySelector('[data-tool="line"]')!.textContent).toBe('📏 Çizgi');
    expect(document.querySelector('[data-l="undo"]')!.getAttribute('title')).toBe('Undo (Ctrl+Z)');
    expect($<HTMLInputElement>('board-title').placeholder).toBe('Board name');
    expect($('board-title').getAttribute('aria-label')).toBe('Board name');
  });
});

describe('Draw Together page, saved whiteboards', () => {
  it('asks the host for the list once it knows its session, and shows nothing before the answer', () => {
    // The ask went out during init (before this test's reset); a fresh one carries the session.
    deliver({ type: 'draw-together:board-error', code: 'CHANGED' });
    expect(sent).toContainEqual({ type: 'draw-together:list-boards', channelId: 'c1', sessionId: 's1' });
    expect($('board-status').textContent).toBe('The board changed meanwhile.');
    expect($('board-status').classList.contains('error')).toBe(true);
  });

  it('lists the boards as text, with Open for the host and SVG for everyone; saving shows only to those who may', () => {
    deliver({ type: 'draw-together:boards', boards: [BOARD, { ...BOARD, id: 'x2', title: '<img src=x onerror=alert(1)>', strokeCount: 0 }], may: { save: false, manage: false } });
    expect($('boards').hidden).toBe(false);
    expect($('board-save').hidden).toBe(true);
    const rows = [...document.querySelectorAll('.board-row')];
    expect(rows.map((r) => r.querySelector('.board-name')!.textContent)).toEqual(['Plan', '<img src=x onerror=alert(1)>']);
    expect(document.querySelector('#board-list img')).toBeNull();
    expect(rows[0]!.querySelector('.board-meta')!.textContent).toBe('3 strokes');
    const [open, svg] = [...rows[0]!.querySelectorAll('button')];
    open!.click();
    expect(sends('draw:open-board')).toEqual([{ channelId: 'c1', boardId: BOARD.id }]);
    svg!.click();
    expect(sent).toContainEqual({ type: 'draw-together:download-board', channelId: 'c1', sessionId: 's1', boardId: BOARD.id });
    deliver({ type: 'draw-together:boards', boards: [], may: { save: true, manage: false } });
    expect($('board-save').hidden).toBe(false);
    expect($('board-list').textContent).toBe('Henüz kayıtlı tahta yok.');
  });

  it('a list the host could not read says so', () => {
    deliver({ type: 'draw-together:boards', boards: [], may: { save: false, manage: false }, failed: true });
    expect($('board-status').textContent).toBe('Tahtalar yüklenemedi.');
  });

  it('saves a new board under its name, and after that the same board from the version it has', () => {
    $<HTMLInputElement>('board-title').value = '   ';
    $('board-save-btn').click();
    expect(sends('draw:save-board')).toEqual([]);
    expect($('board-status').textContent).toBe('Tahtaya 1–80 karakterlik bir ad ver.');

    $<HTMLInputElement>('board-title').value = ' Sprint ';
    $('board-save-btn').click();
    expect(sends('draw:save-board')).toEqual([{ channelId: 'c1', title: 'Sprint' }]);
    expect($('board-save-new-btn').hidden).toBe(true);

    deliver({ type: 'draw-together:board-saved', board: { id: 'b1', title: 'Sprint', version: 1, strokeCount: 2 }, byUserId: 'me', displayName: 'Me' });
    expect($('board-status').textContent).toBe('Me saved “Sprint”.');
    expect(sent).toContainEqual({ type: 'draw-together:list-boards', channelId: 'c1', sessionId: 's1' });
    expect($('board-save-new-btn').hidden).toBe(false);
    // Someone else saved it again: this page now saves from that version.
    deliver({ type: 'draw-together:board-saved', board: { id: 'b1', title: 'Sprint', version: 2, strokeCount: 4 }, byUserId: 'anna', displayName: 'Anna' });
    sent.length = 0;
    $('board-save-btn').click();
    expect(sends('draw:save-board')).toEqual([{ channelId: 'c1', title: 'Sprint', boardId: 'b1', version: 2 }]);
    sent.length = 0;
    $('board-save-new-btn').click();
    expect(sends('draw:save-board')).toEqual([{ channelId: 'c1', title: 'Sprint' }]);
  });

  it('a board another person saved does not become this page’s board', () => {
    deliver({ type: 'draw-together:board-error', code: 'NOT_FOUND' });
    deliver({ type: 'draw-together:board-saved', board: { id: 'b9', title: 'Theirs', version: 1, strokeCount: 1 }, byUserId: 'anna', displayName: 'Anna' });
    $<HTMLInputElement>('board-title').value = 'Mine';
    sent.length = 0;
    $('board-save-btn').click();
    expect(sends('draw:save-board')).toEqual([{ channelId: 'c1', title: 'Mine' }]);
  });

  it('an opened board becomes the one to save; a refusal to change it lets the user save a new one', () => {
    deliver({ type: 'draw-together:board-opened', boardId: 'b2', title: 'Retro', version: 5, byUserId: 'me' });
    expect($<HTMLInputElement>('board-title').value).toBe('Retro');
    expect($('board-status').textContent).toBe('“Retro” açıldı.');
    $('board-save-btn').click();
    expect(sends('draw:save-board')).toEqual([{ channelId: 'c1', title: 'Retro', boardId: 'b2', version: 5 }]);
    deliver({ type: 'draw-together:board-error', code: 'FORBIDDEN' });
    expect($('board-status').textContent).toBe('Bu tahtayı değiştirme iznin yok; yeni tahta olarak kaydedebilirsin.');
    expect($('board-save-new-btn').hidden).toBe(true);
    sent.length = 0;
    $('board-save-btn').click();
    expect(sends('draw:save-board')).toEqual([{ channelId: 'c1', title: 'Retro' }]);
  });

  it('lets the host see the earlier versions of a board changed before, and open one to save it again (D10-20-10)', () => {
    deliver({ type: 'draw-together:boards', boards: [BOARD, { ...BOARD, id: 'b1', title: 'New', version: 1 }], may: { save: true, manage: false } });
    const rows = [...document.querySelectorAll('#board-list > .board-row')];
    // Only a board changed at least once has earlier versions.
    expect(rows[1]!.querySelectorAll('button')).toHaveLength(2);
    const earlier = [...rows[0]!.querySelectorAll('button')].at(-1)!;
    expect(earlier.textContent).toBe('Sürümler');
    expect(earlier.getAttribute('aria-label')).toBe('Sürümler: Plan');
    earlier.click();
    expect(sent).toContainEqual({ type: 'draw-together:list-board-versions', channelId: 'c1', sessionId: 's1', boardId: BOARD.id });
    const place = document.querySelector<HTMLElement>('.board-versions')!;
    expect(place.hidden).toBe(true);
    // An answer for another board, or with no board, goes nowhere.
    deliver({ type: 'draw-together:board-versions', boardId: 'other', versions: [{ version: 1, title: 'x', strokeCount: 1, savedAt: 1 }] });
    deliver({ type: 'draw-together:board-versions', versions: [] });
    expect(place.hidden).toBe(true);
    deliver({ type: 'draw-together:board-versions', boardId: BOARD.id, versions: [{ version: 1, title: '<b>Old</b>', strokeCount: 4, savedAt: 1 }] });
    expect(place.hidden).toBe(false);
    expect(place.textContent).toContain('Sürüm 1 · 4 çizgi');
    expect(place.querySelector('b')).toBeNull();
    place.querySelector('button')!.click();
    expect(sends('draw:open-board')).toEqual([{ channelId: 'c1', boardId: BOARD.id, version: 1 }]);
    // Opened, it is drawn from the board as it is now, so saving it keeps it as the board's next version.
    deliver({ type: 'draw-together:board-opened', boardId: BOARD.id, title: 'Plan', version: 2, earlier: 1, byUserId: 'me' });
    expect($('board-status').textContent).toBe('“Plan”, 1. sürümüyle açıldı; saklamak için kaydet.');
    sent.length = 0;
    $('board-save-btn').click();
    expect(sends('draw:save-board')).toEqual([{ channelId: 'c1', title: 'Plan', boardId: BOARD.id, version: 2 }]);
  });

  it('says when a board has no earlier versions yet, or they could not be read', () => {
    deliver({ type: 'draw-together:boards', boards: [BOARD], may: { save: true, manage: false } });
    deliver({ type: 'draw-together:board-versions', boardId: BOARD.id, versions: [] });
    expect(document.querySelector<HTMLElement>('.board-versions')!.textContent).toBe('Henüz önceki sürüm yok.');
    deliver({ type: 'draw-together:board-versions', boardId: BOARD.id, versions: [], failed: true });
    expect(document.querySelector<HTMLElement>('.board-versions')!.hidden).toBe(true);
    expect($('board-status').textContent).toBe('Sürümler yüklenemedi.');
    expect($('board-status').classList.contains('error')).toBe(true);
  });

  it('an unknown error code reads as a plain failure', () => {
    deliver({ type: 'draw-together:board-error', code: '<b>x</b>' });
    expect($('board-status').textContent).toBe('Tahta kaydedilemedi.');
  });

  it('the participant count uses the host’s words', () => {
    deliver({ type: 'draw-together:participant-joined', userId: 'anna', displayName: 'Anna', color: '#00ff00' });
    expect($('participant-count').textContent).toMatch(/^\d+ people$/);
  });
});
