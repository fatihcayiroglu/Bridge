// client/js/core/auth-device-link.ts
// The new device's side of signing in with a QR code, on the sign-in screen. It asks the server for a
// code, shows it as a QR code and as ten letters, and asks every two seconds whether a device that is
// signed in has approved it. Only then does the server make a session for this device; nothing is
// handed over from the other one. A code that ends, or is refused, is said so and can be renewed.

import { getAPI } from './globals.ts';
import { t } from './i18n/index.ts';
import { formatLinkCode, linkRefusalText } from './device-link.ts';

type SignedIn = (token: string, user: Record<string, unknown>) => Promise<void>;
type Phase = 'starting' | 'waiting' | 'seen' | 'approved' | 'ended' | 'failed';

interface Link { code: string; pollToken: string; deadline: number }

const POLL_MS = 2_000;
const ANSWER_MS = 15_000;

const byId = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;

let link: Link | null = null;
let phase: Phase = 'starting';
let run = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;
let signedIn: SignedIn | null = null;
/** The last line said, so that a screen reader hears it once and not every second. */
let lastSaid = '';

function remaining(): number {
  return link ? Math.max(0, Math.ceil((link.deadline - performance.now()) / 1000)) : 0;
}

function clockText(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return t('dl_expires_in', undefined, { time: `${m}:${s}` });
}

function say(text: string, tone: 'info' | 'good' | 'bad' = 'info'): void {
  const line = byId<HTMLElement>('device-link-status');
  if (!line) return;
  line.dataset.tone = tone;
  if (text !== lastSaid) { line.textContent = text; lastSaid = text; }
}

function draw(): void {
  const form = byId<HTMLElement>('device-link-form');
  if (!form) return;
  form.dataset.phase = phase;
  const live = phase === 'waiting' || phase === 'seen';
  const picture = byId<HTMLElement>('device-link-qr');
  if (picture) picture.dataset.live = String(live);
  const clock = byId<HTMLElement>('device-link-clock');
  if (clock) { clock.hidden = !live; clock.textContent = live ? clockText(remaining()) : ''; }
  const again = byId<HTMLButtonElement>('device-link-renew');
  if (again) again.hidden = live || phase === 'starting' || phase === 'approved';
  switch (phase) {
    case 'starting': say(t('dl_new_starting')); break;
    case 'waiting': say(t('dl_new_waiting')); break;
    case 'seen': say(t('dl_new_seen'), 'good'); break;
    case 'approved': say(t('dl_new_approved'), 'good'); break;
    default: break;
  }
}

function stopTimers(): void {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
}

function end(text: string, failed = false): void {
  stopTimers();
  phase = failed ? 'failed' : 'ended';
  link = null;
  draw();
  say(text, 'bad');
  byId<HTMLButtonElement>('device-link-renew')?.focus({ preventScroll: true });
}

async function post(path: string, body: Record<string, string>): Promise<{ status: number; payload: Record<string, unknown>; wait: number }> {
  const response = await fetch(`${getAPI()}/api/device-link/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    credentials: 'include',
    redirect: 'error',
    cache: 'no-store',
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ANSWER_MS),
  });
  let payload: Record<string, unknown> = {};
  try { payload = await response.json() as Record<string, unknown>; } catch { /* 204 and pages that are not JSON */ }
  const wait = Number(response.headers.get('Retry-After'));
  return { status: response.status, payload, wait: Number.isFinite(wait) && wait > 0 ? wait : 0 };
}

function showCode(code: string, picture: unknown): void {
  const shown = byId<HTMLElement>('device-link-code');
  if (shown) {
    shown.replaceChildren(...formatLinkCode(code).split('-').map((part) => {
      const span = document.createElement('span');
      span.textContent = part;
      return span;
    }));
    shown.setAttribute('aria-label', t('dl_code_aria', undefined, { code: [...formatLinkCode(code)].join(' ') }));
  }
  const image = byId<HTMLImageElement>('device-link-qr-img');
  if (image) {
    // The server's own drawing, shown as a picture: nothing in it can run.
    const url = typeof picture === 'string' && picture.startsWith('<svg')
      ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(picture)}` : '';
    // An empty `src` reads back as the page's own address, so whether there is a picture is decided here.
    if (url) image.src = url; else image.removeAttribute('src');
    image.hidden = !url;
  }
}

async function poll(mine: number): Promise<void> {
  pollTimer = null;
  if (mine !== run || !link) return;
  if (remaining() <= 0) { end(linkRefusalText('LINK_EXPIRED')); return; }
  let next = POLL_MS;
  try {
    const { status, payload, wait } = await post('claim', { code: link.code, pollToken: link.pollToken });
    if (mine !== run) return;
    if (status === 200 && typeof payload.token === 'string' && payload.user && typeof payload.user === 'object') {
      stopTimers();
      phase = 'approved';
      link = null;
      draw();
      await signedIn?.(payload.token, payload.user as Record<string, unknown>);
      return;
    }
    if (status === 202) {
      phase = payload.state === 'seen' ? 'seen' : 'waiting';
      draw();
    } else if (status === 429) {
      next = Math.max(POLL_MS, wait * 1000);
    } else if (status >= 500) {
      say(t('dl_err_unavailable'), 'bad');
    } else {
      // 404 is a code the server no longer knows: it has ended.
      end(linkRefusalText(status === 404 ? 'LINK_EXPIRED' : payload.code, status));
      return;
    }
  } catch {
    if (mine !== run) return;
    say(navigator.onLine === false ? t('auth_offline') : t('auth_server_unreachable'), 'bad');
  }
  if (mine === run && link) pollTimer = setTimeout(() => void poll(mine), next);
}

/** Gives the current code up, on the server too; nothing is waited for. */
function giveUp(): void {
  const old = link;
  stopTimers();
  link = null;
  run += 1;
  if (old) void post('cancel', { code: old.code, pollToken: old.pollToken }).catch(() => undefined);
}

/** Asks for a code and starts waiting for an approval. A code still shown is given up first. */
export async function startDeviceLink(onSignedIn: SignedIn): Promise<void> {
  signedIn = onSignedIn;
  giveUp();
  const mine = run;
  phase = 'starting';
  showCode('', null);
  draw();
  try {
    const { status, payload, wait } = await post('start', {});
    if (mine !== run) return;
    if (status !== 201 || typeof payload.code !== 'string' || typeof payload.pollToken !== 'string') {
      end(status === 429 && wait ? t('dl_err_wait', undefined, { seconds: wait }) : linkRefusalText(payload.code, status), true);
      return;
    }
    const ttl = Number(payload.ttlSeconds);
    // The server's clock is not this one's: how long it lasts counts, not when it ends.
    link = { code: payload.code, pollToken: payload.pollToken, deadline: performance.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl : 120) * 1000 };
    showCode(payload.code, payload.qrSvg);
    phase = 'waiting';
    draw();
    clockTimer = setInterval(() => {
      if (!link) return;
      if (remaining() <= 0) { end(linkRefusalText('LINK_EXPIRED')); return; }
      draw();
    }, 1000);
    pollTimer = setTimeout(() => void poll(mine), POLL_MS);
  } catch {
    if (mine === run) end(navigator.onLine === false ? t('auth_offline') : t('auth_server_unreachable'), true);
  }
}

/** The screen is left: the code is given up and nothing goes on in the background. */
export function stopDeviceLink(): void {
  giveUp();
  phase = 'starting';
  lastSaid = '';
}

/** Whether a code is being shown or waited for. */
export function deviceLinkActive(): boolean {
  return link !== null;
}

// A tab that is put away keeps its code; coming back asks at once rather than after the pause.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !link || pollTimer === null) return;
    clearTimeout(pollTimer);
    const mine = run;
    pollTimer = setTimeout(() => void poll(mine), 0);
  });
}
