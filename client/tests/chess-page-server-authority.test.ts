// Chess page: the server is the arbiter. The page shows a move before the server answers,
// so a refusal must restore the server's position, every move (mate included) must be sent,
// and bot games must stay local. The real page script runs here.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const html = fs.readFileSync(path.join(__dirname, '../activities/chess/index.html'), 'utf8');
const body = /<body[^>]*>([\s\S]*?)<script>/i.exec(html)![1]!;
const script = /<script>([\s\S]*?)<\/script>/i.exec(html.slice(html.indexOf(body)))![1]!;

type Board = (string | null)[][];
const listeners: EventListener[] = [];
let sent: Array<Record<string, unknown>> = [];
let playVsBot: () => void;

function deliver(message: Record<string, unknown>): void {
  window.dispatchEvent(new MessageEvent('message', { data: message, source: window, origin: window.location.origin }));
}
const squareIndex = (square: string) => (8 - Number(square[1])) * 8 + 'abcdefgh'.indexOf(square[0]!);
const at = (square: string) => document.querySelectorAll('#board .cell')[squareIndex(square)]!.textContent;
function play(from: string, to: string): void {
  for (const square of [from, to]) (document.querySelectorAll('#board .cell')[squareIndex(square)] as HTMLElement).click();
}
const moves = () => sent.filter(m => m.type === 'chess:move').map(m => `${String(m.from)}${String(m.to)}`);
const participants = () => deliver({ type: 'chess:participants', participants: [{ name: 'B' }, { name: 'W' }] });
const overlay = () => document.getElementById('waiting-overlay')!.style.display;

function startBoard(): Board {
  const back = ['R', 'N', 'B', 'Q', 'K', 'B', 'N', 'R'];
  return [back.map(p => 'b' + p), back.map(() => 'bP'), ...Array.from({ length: 4 }, () => back.map(() => null)),
    back.map(() => 'wP'), back.map(p => 'w' + p)];
}
function applied(board: Board, turn: string, extra: Record<string, unknown> = {}): void {
  deliver({ type: 'chess:move_applied', sessionId: '', state: {
    board, turn, moveHistory: [], gameOver: false, result: null, inCheck: false, whiteUserId: 'w', blackUserId: 'b', ...extra,
  } });
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = body;
  sent = [];
  vi.spyOn(window, 'postMessage').mockImplementation(((message: Record<string, unknown>) => { sent.push(message); }) as never);
  const add = window.addEventListener.bind(window);
  const spy = vi.spyOn(window, 'addEventListener').mockImplementation(((type: string, fn: EventListener) => {
    listeners.push(fn);
    add(type, fn);
  }) as never);
  // A function scope per test. Inline onclick attributes cannot see it, so the bot button function is returned.
  playVsBot = new Function(`${script}\nreturn playVsBot;`)() as () => void;
  spy.mockRestore();
});

afterEach(() => {
  for (const fn of listeners.splice(0)) window.removeEventListener('message', fn);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Chess page and the server arbiter', () => {
  it('a refused first move goes back to the starting position', () => {
    participants();
    play('e2', 'e4');
    expect(at('e4')).not.toBe('');
    deliver({ type: 'chess:invalid', sessionId: '', reason: 'Sıra sende değil.' });
    expect(at('e4')).toBe('');
    expect(at('e2')).not.toBe('');
    play('d2', 'd4'); // white to move again
    expect(moves()).toEqual(['e2e4', 'd2d4']);
  });

  it('a refused move goes back to the last position the server sent', () => {
    participants();
    const board = startBoard();
    board[4]![4] = 'wP'; board[6]![4] = null;
    applied(board, 'b');
    play('e7', 'e5');
    deliver({ type: 'chess:invalid', sessionId: '', reason: 'Sıra sende değil.' });
    expect(at('e5')).toBe('');
    expect(at('e7')).not.toBe('');
    expect(at('e4')).not.toBe('');
  });

  it('the mating move is sent to the server', () => {
    participants();
    for (const [from, to] of [['f2', 'f3'], ['e7', 'e5'], ['g2', 'g4'], ['d8', 'h4']]) play(from!, to!);
    expect(document.getElementById('status-text')!.textContent).toContain('Şah mat');
    expect(moves()).toEqual(['f2f3', 'e7e5', 'g2g4', 'd8h4']);
  });

  it('bot games are not sent, and an arriving opponent gets the real game', () => {
    playVsBot();
    play('e2', 'e4');
    expect(moves()).toEqual([]);
    participants();
    vi.runAllTimers(); // the pending bot reply must not touch the real game
    expect(at('e2')).not.toBe('');
    expect(at('e4')).toBe('');
    expect(overlay()).toBe('none');
    play('d2', 'd4');
    expect(moves()).toEqual(['d2d4']);
  });

  it('a server state with one seat taken keeps waiting for the opponent', () => {
    applied(startBoard(), 'w', { blackUserId: null });
    expect(overlay()).toBe('flex');
  });
});
