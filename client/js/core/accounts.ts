// client/js/core/accounts.ts — several accounts signed in in one browser, one of them in use. The sessions of the others wait in
// cookies that no script can read (server/routes/accounts.ts); this page only ever knows their names. A change ends with a new
// page, so that nothing of one account is left in memory for the next.
import { withRefreshHeld } from './api-fetch.ts';
import { accountHere, leaveAccount, showAuthMsg } from './auth-compat.ts';
import { readableTextOn } from './avatar-color.ts';
import { BridgeRegistry } from './bridge-registry.ts';
import { getAPI } from './globals.ts';
import { locale, t } from './i18n/index.ts';
import { confirmProductAction } from './product-dialog.ts';
import { ACCOUNTS_KEY, forgetPausedPush, pausePush, pushTargetsForLogout } from './push-installation.ts';
import { mayDiscard } from './settings/unsaved.ts';

export interface Account { id: string; username: string; displayName: string | null; avatarColor: string | null; active: boolean }
/** Null: it was done, or the person thought better of it. Otherwise what went wrong, to be shown. */
type Outcome = string | null;

export const nameOf = (account: Pick<Account, 'username' | 'displayName'>): string => account.displayName || account.username;
export const initialsOf = (name: string): string => name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => [...part][0]!.toUpperCase()).join('') || 'B';
/** Its colour is chosen by its owner and comes from the server: only a plain colour is let into a style. */
export const paintOf = (account: Account): { background: string; color: string } | null =>
  account.avatarColor && /^#[0-9a-f]{6}$/i.test(account.avatarColor) ? { background: account.avatarColor, color: readableTextOn(account.avatarColor) } : null;

async function ask(path: string, body: object = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${getAPI()}/api/refresh/${path}`, {
    method: 'POST', credentials: 'include', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> };
}

const isAccount = (one: unknown): one is Account => !!one && typeof one === 'object' && typeof (one as Account).id === 'string' && typeof (one as Account).username === 'string';

/** The accounts of this browser, the one in use first; null when the server cannot be asked. */
export async function listAccounts(): Promise<{ accounts: Account[]; most: number } | null> {
  // Dead sessions are cleared away by asking, and a refresh would write the same cookies.
  const got = await withRefreshHeld(() => ask('accounts')).catch(() => null);
  if (got?.status !== 200 || !Array.isArray(got.body.accounts)) return null;
  const accounts = got.body.accounts.filter(isAccount);
  remember(accounts.some((one) => !one.active));
  return { accounts, most: Number(got.body.most) || accounts.length };
}

function remember(others: boolean): void {
  try { if (others) localStorage.setItem(ACCOUNTS_KEY, 'yes'); else localStorage.removeItem(ACCOUNTS_KEY); } catch { /* storage disabled */ }
}

function inCall(): boolean {
  const voice = BridgeRegistry.get<() => { inVoice?: boolean }>('voicePanel:getControlState');
  const call = BridgeRegistry.get<() => { status?: string }>('getDmCallStatus')?.();
  return voice?.()?.inVoice === true || (!!call?.status && call.status !== 'idle' && call.status !== 'ended');
}

async function mayLeave(): Promise<boolean> {
  if (!await mayDiscard()) return false;
  return !inCall() || confirmProductAction({
    title: t('acc_call_title'), message: t('acc_call_text'), confirmLabel: t('acc_call_yes'), cancelLabel: t('sec_cancel'), tone: 'danger',
  });
}

/** Asks the server, and opens the new page before anybody else may touch the cookies. */
async function change(path: 'park' | 'switch', body: object, refused: (code: unknown) => string): Promise<Outcome> {
  if (!await mayLeave()) return null;
  const before = accountHere();
  const outcome = await withRefreshHeld(async (): Promise<Outcome> => {
    const got = await ask(path, { ...body, push: pushTargetsForLogout() });
    const { token } = got.body;
    if (got.status !== 200 || (path === 'switch' && typeof token !== 'string')) return refused(got.body.code);
    if (before) pausePush(before);
    remember(true);
    await leaveAccount(typeof token === 'string' ? token : null);
    return null;
  }).catch(() => t('acc_failed'));
  // Another tab held on to the cookies.
  return outcome;
}

/** The account in use waits, and the sign-in screen opens for another one. */
export const addAccount = (most: number): Promise<Outcome> =>
  change('park', {}, (code) => code === 'TOO_MANY_ACCOUNTS' ? t('acc_full', undefined, { count: most }) : t('acc_failed'));

export const useAccount = (account: Account): Promise<Outcome> =>
  change('switch', { account: account.id }, (code) => code === 'ACCOUNT_SIGN_IN_AGAIN' || code === 'ACCOUNT_NOT_HERE' ? t('acc_again', undefined, { name: nameOf(account) }) : t('acc_failed'));

/** Signs a waiting account out of this browser. */
export async function forgetAccount(account: Account): Promise<Outcome> {
  const got = await withRefreshHeld(() => ask('forget', { account: account.id })).catch(() => null);
  if (got?.status !== 200) return t('acc_failed');
  forgetPausedPush(account.id);
  return null;
}

// ── The sign-in screen ──────────────────────────────────────────────────────
let offered: Account[] = [];
let busy = false;

function draw(): void {
  const part = document.getElementById('auth-accounts');
  if (!part) return;
  part.hidden = offered.length === 0;
  part.querySelector('ul')?.replaceChildren(...offered.map((account) => {
    const name = nameOf(account);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary auth-account';
    button.dataset.testid = 'auth-account';
    button.disabled = busy;
    const picture = document.createElement('span');
    picture.className = 'auth-account-picture';
    picture.setAttribute('aria-hidden', 'true');
    picture.textContent = initialsOf(name);
    Object.assign(picture.style, paintOf(account) ?? {});
    const words = document.createElement('span');
    words.className = 'auth-account-name';
    words.textContent = t('acc_continue', undefined, { name });
    // Two accounts can have the same name.
    if (name !== account.username) words.append(Object.assign(document.createElement('small'), { textContent: account.username }));
    button.append(picture, words);
    button.addEventListener('click', () => void go(account));
    const item = document.createElement('li');
    item.append(button);
    return item;
  }));
}

async function go(account: Account): Promise<void> {
  if (busy) return;
  busy = true; draw();
  const wrong = await useAccount(account);
  busy = false;
  if (wrong) { showAuthMsg(wrong); offered = (await listAccounts())?.accounts ?? offered; }
  draw();
}

/** Shows who can go on without signing in again, if by then still nobody is signed in. */
export async function offerWaiting(wanted: () => boolean): Promise<void> {
  if (!wanted()) return;
  const found = (await listAccounts())?.accounts ?? [];
  offered = wanted() ? found : [];
  draw();
}

locale.subscribe(() => { if (offered.length) draw(); });
document.addEventListener('bridge:auth-success', () => { offered = []; draw(); });
