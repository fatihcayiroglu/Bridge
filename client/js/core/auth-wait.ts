// client/js/core/auth-wait.ts — how long the sign-in screen has to wait after a refusal.
//
// The server alone decides who may try: nothing here is a protection. It only spares somebody presses that would be
// refused, and says how long it still takes. After a reload the first press asks the server again.
import { atButton } from './auth-screen.ts';
import { locale, t } from './i18n/index.ts';

/** What the server counts together waits together. Paths without their first part. */
const BUTTONS: Array<[RegExp, string[]]> = [
  [/^\/login$/, ['login']],
  [/^\/2fa\/check$/, ['complete-2fa']],
  [/^\/register$/, ['register', 'passkey-register']],
  [/^\/email\/(forgot|resend)$/, ['forgot-send', 'verify-resend']],
  [/^\/email\/reset-password$/, ['reset-save']],
  [/^\/webauthn\/login\//, ['passkey-login']],
];
const EVERY = BUTTONS.flatMap(([, actions]) => actions);

interface Hold { until: number; seconds: number; /** Only this name waits, any other may be tried. */ name: string | null }
const holds = new Map<string, Hold>();
let ticking: ReturnType<typeof setTimeout> | undefined;

const nameNow = (): string => (document.getElementById('l-username') as HTMLInputElement | null)?.value.trim().toLowerCase() ?? '';

/** Seconds this button still has to wait; 0 when it may be pressed. */
export function waitOf(action: string): number {
  const hold = holds.get(action);
  if (!hold || (hold.name !== null && hold.name !== nameNow())) return 0;
  // A clock that was set back meanwhile must not make it longer.
  return Math.min(hold.seconds, Math.max(0, Math.ceil((hold.until - Date.now()) / 1000)));
}

/** 4:05, or 1:04:05. */
export function clockText(seconds: number): string {
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  const two = (n: number): string => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

const buttonOf = (action: string | undefined): HTMLElement | null =>
  action ? document.querySelector<HTMLElement>(`#auth-screen [data-auth-action="${action}"]`) : null;

function line(): HTMLElement {
  const there = document.getElementById('auth-wait');
  if (there) return there;
  const made = document.createElement('div');
  made.id = 'auth-wait';
  // A timer is not read out every second; that it has begun and that it is over is said by #auth-msg.
  made.setAttribute('role', 'timer');
  return made;
}

/** Whether its form shows; without asking for the layout. */
function stands(node: HTMLElement): boolean {
  for (let at: HTMLElement | null = node; at; at = at.parentElement) if (at.hidden || at.style.display === 'none') return false;
  return true;
}

let shown = false;
function draw(): void {
  clearTimeout(ticking);
  ticking = undefined;
  for (const [action, hold] of holds) if (hold.until <= Date.now()) holds.delete(action);
  for (const action of EVERY) {
    const button = buttonOf(action);
    if (!button) continue;
    // Not `disabled`: that would take the keyboard away from whoever has just pressed it.
    if (waitOf(action)) { button.setAttribute('aria-disabled', 'true'); button.setAttribute('aria-describedby', 'auth-wait'); }
    else if (button.getAttribute('aria-disabled')) {
      button.removeAttribute('aria-disabled');
      if (button.dataset.describedby) button.setAttribute('aria-describedby', button.dataset.describedby); else button.removeAttribute('aria-describedby');
    }
  }
  const main = atButton();
  const held = waitOf(main?.dataset.authAction ?? '') ? main : [...holds.keys()].map(buttonOf).find((b) => b && waitOf(b.dataset.authAction ?? '') && stands(b)) ?? null;
  const place = line();
  if (held) {
    if (held.previousElementSibling !== place) held.before(place);
    place.textContent = t('auth_wait_left', undefined, { time: clockText(waitOf(held.dataset.authAction ?? '')) });
    shown = true;
  } else {
    place.remove();
    if (shown && !holds.size) {
      const message = document.getElementById('auth-msg');
      if (message && message.style.display !== 'none' && message.className === 'auth-error') { message.className = 'auth-success'; message.textContent = t('auth_wait_over'); }
    }
    shown = false;
  }
  const next = Math.min(...[...holds.values()].map((hold) => hold.until - Date.now()));
  // On the change of the second, and not at all when nobody waits.
  if (Number.isFinite(next)) ticking = setTimeout(draw, (next % 1000) + 5);
}

/** Take the time from a refusal, if it says one. */
export function noteRefusal(path: string, response: Response, payload: Record<string, unknown>): void {
  const banned = response.status === 403 ? payload.remainingSeconds : undefined;
  if (response.status !== 429 && banned === undefined) return;
  const said = Number(banned ?? payload.retryAfter ?? response.headers.get('Retry-After'));
  if (!Number.isFinite(said) || said <= 0) return;
  const seconds = Math.min(Math.ceil(said), 24 * 60 * 60);
  const actions = banned === undefined ? BUTTONS.find(([route]) => route.test(path.slice(4)))?.[1] ?? [] : EVERY;
  const name = payload.code === 'LOGIN_SLOWED' && path.endsWith('/login') ? nameNow() : null;
  for (const action of actions) {
    const button = buttonOf(action);
    if (button && !button.getAttribute('aria-disabled')) button.dataset.describedby = button.getAttribute('aria-describedby') ?? '';
    holds.set(action, { until: Date.now() + seconds * 1000, seconds, name });
  }
  draw();
}

/** Draw again: another form shows, or another name is written. */
export function drawWait(): void { if (holds.size) draw(); }

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') drawWait(); });
  document.addEventListener('input', (event) => { if ((event.target as HTMLElement | null)?.id === 'l-username') drawWait(); });
  locale.subscribe(drawWait);
}
