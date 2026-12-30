// client/js/core/pairing.ts — signing in on a new device with one that is signed in (server/lib/devicePairing.ts).
//
// Two halves. On the sign-in screen: ask for a code, show it as squares and letters, wait for the answer. In a session: look at
// a code that was typed or came with a scanned link, say who asks, and allow or refuse. The secret that collects the session
// stays in this module; it is in no address, no storage and not in what is shown. How long a code is valid the server says,
// with every answer; a code that is left or replaced is given up there as well.
import { apiFetch } from './api-fetch.ts';
import { clockText } from './auth-wait.ts';
import { BridgeRegistry } from './bridge-registry.ts';
import { getAPI } from './globals.ts';
import { locale, t } from './i18n/index.ts';
import { confirmProductAction } from './product-dialog.ts';
import { clientName } from './settings/session-names.ts';

const EVERY_MS = 2000;
/** So long without an answer is told; so long the first one is waited for; so long the last one may be late. */
const SLOW_MS = 6000, BEGIN_MS = 20_000, LAST_MS = 15_000;
const CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/;

/** What was typed, scanned or pasted: the letters, or the link that the squares hold. */
export const tidyCode = (given: string): string | null => {
  const code = given.replace(/^.*#pair=/s, '').toUpperCase().replace(/[\s-]/g, '');
  return CODE.test(code) ? code : null;
};
export const shownCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;

// ── The new device ──────────────────────────────────────────────────────────

const byId = (id: string): HTMLElement | null => document.getElementById(id);
type Entry = { token: string; user: unknown };
type State = 'getting' | 'waiting' | 'read' | 'lost' | 'entering' | 'over';
interface Asking { stop: AbortController; secret?: string; timer?: ReturnType<typeof setTimeout>; clock?: ReturnType<typeof setInterval>; tick?: () => void; ask?: () => Promise<void> }
let asking: Asking | null = null;

/** Dark squares as one path; always on white, which cameras need in every theme. */
function draw(rows: string[]): void {
  const place = byId('pair-squares');
  if (!place) return;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const size = rows.length;
  svg.setAttribute('viewBox', `-4 -4 ${size + 8} ${size + 8}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', t('pair_squares'));
  svg.setAttribute('shape-rendering', 'crispEdges');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', rows.flatMap((row, y) => [...row.matchAll(/1+/g)].map((run) => `M${run.index} ${y}h${run[0].length}v1h-${run[0].length}z`)).join(''));
  svg.append(path);
  // Whole pixels for every square (auth.css), with the four light ones around that belong to it.
  place.style.setProperty('--qr-count', String(size + 8));
  place.replaceChildren(svg);
}

/** What was said last, to say it again in another language. */
let said: { text: () => string; state: State } | null = null;
function say(words: () => string, state: State): void {
  said = { text: words, state };
  const text = words();
  const line = byId('pair-state');
  if (line && line.textContent !== text) line.textContent = text;
  const form = byId('pair-form');
  if (form) form.dataset.state = state;
  // The code of a try that is over must not be typed any more.
  const code = byId('pair-code');
  if (state === 'over') { code?.replaceChildren(); byId('pair-left')?.replaceChildren(); }
  const again = byId('pair-again');
  if (again) again.hidden = state !== 'over';
}

const post = (path: string, body: object, more: RequestInit = {}): Promise<Response> => fetch(`${getAPI()}/api/pair/${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', redirect: 'error', cache: 'no-store', body: JSON.stringify(body), ...more,
});
/** Nothing more happens here; what is returned still opens a session if it is not given up. */
function drop(): string | undefined {
  const was = asking;
  clearTimeout(was?.timer); clearInterval(was?.clock);
  was?.stop.abort();
  asking = null;
  return was?.secret;
}
/** The page is left: nobody can be let in with this code any more. */
export function stopPairing(): void {
  const secret = drop();
  if (secret) void post('cancel', { secret }, { keepalive: true }).catch(() => undefined);
}

/** Ask for a code and wait. `enter` gets the session; nothing is handed over after the screen was left. */
export async function startPairing(enter: (entry: Entry) => Promise<void>): Promise<void> {
  const previous = drop();
  const mine: Asking = { stop: new AbortController() };
  asking = mine;
  const over = (text: () => string): void => { if (asking === mine) { drop(); say(text, 'over'); } };
  byId('pair-squares')?.replaceChildren();
  byId('pair-code')?.replaceChildren();
  byId('pair-left')?.replaceChildren();
  say(() => t('pair_getting'), 'getting');
  const slow = setTimeout(() => mine.stop.abort(), BEGIN_MS);
  try {
    const answer = await post('begin', { previous }, { signal: mine.stop.signal });
    if (!answer.ok) { over(() => (answer.status === 429 ? t('auth_too_many_attempts') : t('auth_service_unavailable'))); return; }
    const { secret, code, rows, seconds } = await answer.json() as { secret: string; code: string; rows: string[]; seconds: number };
    if (asking !== mine) { void post('cancel', { secret }).catch(() => undefined); return; }
    mine.secret = secret;
    draw(rows);
    byId('pair-code')?.replaceChildren(shownCode(code));
    say(() => t('pair_waiting'), 'waiting');
    let end = Date.now() + seconds * 1000, since = 0;
    const left = (): number => Math.min(seconds, Math.max(0, Math.ceil((end - Date.now()) / 1000)));
    const tick = (): void => {
      byId('pair-left')?.replaceChildren(t('auth_wait_left', undefined, { time: clockText(left()) }));
      const late = Date.now() - end;
      if (since && Date.now() - since > SLOW_MS) say(() => t('pair_lost'), 'lost');
      // An answer that is on its way may be the session: it is waited for a little longer.
      if (late > (since ? LAST_MS : 2 * EVERY_MS)) over(() => t('pair_over'));
    };
    mine.tick = tick;
    tick();
    mine.clock = setInterval(tick, 1000);
    const ask = async (): Promise<void> => {
      if (asking !== mine || since) return;
      clearTimeout(mine.timer);
      since = Date.now();
      try {
        const got = await post('collect', { secret }, { signal: mine.stop.signal });
        if (got.status === 200) {
          const entry = await got.json() as Entry;
          if (asking !== mine) return;
          // Collected: there is nothing left to give up.
          drop();
          byId('pair-left')?.replaceChildren();
          say(() => t('pair_entering'), 'entering');
          await enter(entry);
          return;
        }
        if (got.status === 403) { over(() => t('pair_refused')); return; }
        if (got.status === 410) { over(() => t('pair_over')); return; }
        if (got.status !== 202) throw new Error('unavailable');
        const { seconds: given, read } = await got.json() as { seconds?: number; read?: boolean };
        if (given && given > 0) end = Math.min(end, Date.now() + given * 1000);
        if (asking === mine) { if (read) say(() => t('pair_seen'), 'read'); else say(() => t('pair_waiting'), 'waiting'); }
      } catch {
        // The network or the server was away for a moment: ask again while the code is valid.
        if (asking === mine) say(() => t('pair_lost'), 'lost');
      }
      since = 0;
      if (asking === mine) mine.timer = setTimeout(() => void ask(), EVERY_MS);
    };
    mine.ask = ask;
    mine.timer = setTimeout(() => void ask(), EVERY_MS);
  } catch {
    over(() => t('auth_server_unreachable'));
  } finally { clearTimeout(slow); }
}

// ── The device that is signed in ────────────────────────────────────────────

export type Answered = { ok: boolean; text: string };
const tell = (path: string, body: { code: string; request?: string }): Promise<Response> => apiFetch(`${getAPI()}/api/pair/${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const failure = async (answer: Response): Promise<Answered> => {
  const { status } = answer;
  if (status === 409) {
    const { code } = await answer.json() as { code?: string };
    return { ok: false, text: code === 'PAIRING_TAKEN' ? t('pair_taken') : t('pair_sign_in_again') };
  }
  return { ok: false, text: status === 410 ? t('pair_unknown') : status === 429 ? t('auth_too_many_attempts') : t('pair_failed') };
};

let answering = false;
/** Say who asks with this code and do what the person decides; one question at a time. */
export async function answerCode(given: string): Promise<Answered> {
  const code = tidyCode(given);
  if (!code) return { ok: false, text: t('pair_unknown') };
  if (answering) return { ok: false, text: t('pair_failed') };
  answering = true;
  try {
    const looked = await tell('look', { code });
    if (!looked.ok) return await failure(looked);
    const { client, request, otherNetwork } = await looked.json() as { client: string | null; request: string; otherNetwork?: boolean };
    const only = t('pair_ask_only', undefined, { code: shownCode(code) });
    const allowed = await confirmProductAction({
      title: t('pair_ask_title'), message: t('pair_ask', undefined, { client: clientName(client) }),
      warning: otherNetwork ? `${only}\n\n${t('pair_other_network')}` : only,
      confirmLabel: t('pair_allow'), cancelLabel: t('pair_refuse'), tone: 'danger',
    });
    const done = await (allowed ? tell('allow', { code, request }) : tell('refuse', { code }));
    if (!done.ok) return await failure(done);
    return allowed ? { ok: true, text: t('pair_allowed', undefined, { client: clientName(client) }) } : { ok: true, text: t('pair_refused_here') };
  } catch { return { ok: false, text: t('ui_sunucuya_ulasilamadi') }; }
  finally { answering = false; }
}

/** A scanned link waits here until somebody is signed in, and leaves the address at once. */
let scanned: string | null = null;
/** Whoever scanned it and is not signed in here learns what to do first. */
const showScanned = (): void => { const note = byId('pair-scanned'); if (note) note.hidden = !scanned; };
function takeLink(): void {
  const found = /^#pair=([A-Za-z-]{8,9})$/.exec(window.location.hash)?.[1];
  if (!found) return;
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  scanned = found;
  showScanned();
}
async function answerLink(): Promise<void> {
  const code = scanned;
  scanned = null;
  showScanned();
  if (!code) return;
  const { ok, text } = await answerCode(code);
  if (BridgeRegistry.has('toast')) BridgeRegistry.call('toast', text, ok ? 'success' : 'error');
}

if (typeof document !== 'undefined') {
  let signedIn = false;
  locale.subscribe(() => {
    if (said) say(said.text, said.state);
    asking?.tick?.();
    document.querySelector('#pair-squares svg')?.setAttribute('aria-label', t('pair_squares'));
  });
  takeLink();
  document.addEventListener('bridge:auth-success', () => { signedIn = true; stopPairing(); void answerLink(); });
  document.addEventListener('bridge:auth-logout', () => { signedIn = false; scanned = null; showScanned(); });
  // A page that is brought back from the browser's memory must not show a code that was given up.
  window.addEventListener('pagehide', () => { if (asking) { stopPairing(); say(() => t('pair_over'), 'over'); } });
  // Timers sleep in a page that was put away: whoever comes back is answered at once.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void asking?.ask?.(); });
  window.addEventListener('hashchange', () => { takeLink(); if (signedIn) void answerLink(); });
}
