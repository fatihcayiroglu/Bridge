// Several accounts in one browser: what is asked, what is kept on this device, and that nothing of one is used by another.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HTML = `<div id="auth-screen"><section id="auth-accounts" hidden><ul></ul></section><div id="auth-msg"></div>
  <div id="login-credentials"><input id="l-username"><input id="l-password"></div><form id="login-form"><button class="btn-primary"></button></form></div><div id="app"></div>`;
const tokenOf = (id: string, n = 1): string => `h.${btoa(JSON.stringify({ id, n })).replace(/=+$/, '')}.s`;
const [A, B] = [tokenOf('a'), tokenOf('b')];
const person = (id: string, active = false) => ({ id, username: id, displayName: `${id.toUpperCase()} Person`, avatarColor: '#112233', active });

type Answer = [number, unknown];
let answers: Record<string, Answer | (() => Answer)>;
let sent: Array<{ path: string; body: Record<string, unknown> }>;

async function load() {
  vi.resetModules();
  document.body.innerHTML = HTML;
  const auth = await import('../js/core/auth-compat.ts');
  const api = await import('../js/core/api-fetch.ts');
  const accounts = await import('../js/core/accounts.ts');
  const { BridgeRegistry } = await import('../js/core/bridge-registry.ts');
  const dialog = await import('../js/core/product-dialog.ts');
  const startOver = vi.spyOn(auth.page, 'startOver').mockImplementation(() => {});
  return { auth, api, accounts, BridgeRegistry, dialog, startOver };
}
const paths = () => sent.map((one) => one.path);
const signIn = async (auth: { startApp: (t: string, u: { id: string; username: string }) => Promise<void> }, id: string) => { await auth.startApp(tokenOf(id), { id, username: id }); sent = []; };

beforeEach(() => {
  localStorage.clear();
  answers = {}; sent = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'http://bridge.test').pathname;
    sent.push({ path, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} });
    const answer = answers[path] ?? [200, {}];
    const [status, body] = typeof answer === 'function' ? answer() : answer;
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('changing', () => {
  it('goes to another account with its token, on a new page, and pauses notifications of the one before', async () => {
    const { auth, accounts, startOver } = await load();
    await signIn(auth, 'a');
    localStorage.setItem('bridge_web_push_endpoint', 'https://push.example/1');
    localStorage.setItem('bridge_web_push_server_synced_v1', 'yes');
    answers['/api/refresh/switch'] = [200, { token: B, user: { id: 'b' } }];
    expect(await accounts.useAccount(person('b'))).toBeNull();
    expect(sent.find((one) => one.path.endsWith('/switch'))?.body).toEqual({ account: 'b', push: { webEndpoint: 'https://push.example/1' } });
    expect(startOver).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('token')).toBe(B);
    // Until the page is gone it still shows `a`: nothing of it may go out as `b`.
    expect(auth.readToken()).toBeNull();
    expect(localStorage.getItem('bridge_web_push_server_synced_v1')).toBeNull();
    expect(localStorage.getItem('bridge_web_push_again:a')).toBe('yes');
  });

  it('adding one leaves no token behind; without room nothing changes', async () => {
    const { auth, accounts, startOver } = await load();
    await signIn(auth, 'a');
    answers['/api/refresh/park'] = [409, { code: 'TOO_MANY_ACCOUNTS' }];
    expect(await accounts.addAccount(5)).toContain('5');
    expect([startOver.mock.calls.length, auth.readToken()]).toEqual([0, A]);
    answers['/api/refresh/park'] = [200, { ok: true }];
    expect(await accounts.addAccount(5)).toBeNull();
    expect([startOver.mock.calls.length, localStorage.getItem('token'), localStorage.getItem('bridge_token')]).toEqual([1, null, null]);
  });

  it('a session that has ended, an answer without a token and no answer at all leave everything as it was', async () => {
    const { auth, accounts, startOver } = await load();
    await signIn(auth, 'a');
    answers['/api/refresh/switch'] = [401, { code: 'ACCOUNT_SIGN_IN_AGAIN' }];
    expect(await accounts.useAccount(person('b'))).toContain('B Person');
    answers['/api/refresh/switch'] = [200, {}];
    expect(await accounts.useAccount(person('b'))).toBeTruthy();
    answers['/api/refresh/switch'] = () => { throw new TypeError('network'); };
    expect(await accounts.useAccount(person('b'))).toBeTruthy();
    expect([startOver.mock.calls.length, auth.readToken()]).toEqual([0, A]);
    expect(localStorage.getItem('bridge:refresh:lock')).toBeNull();
  });

  it('asks before a call is cut off', async () => {
    const { auth, accounts, BridgeRegistry, startOver } = await load();
    await signIn(auth, 'a');
    BridgeRegistry.register('getDmCallStatus', () => ({ status: 'active' }));
    answers['/api/refresh/switch'] = [200, { token: B }];
    const no = accounts.useAccount(person('b'));
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeTruthy());
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    expect(await no).toBeNull();
    expect([paths(), startOver.mock.calls.length]).toEqual([[], 0]);
  });
});

describe('one account never answers for another', () => {
  it('a refresh says whose page it is, and does not take a token of somebody else', async () => {
    const { auth, api } = await load();
    await signIn(auth, 'a');
    answers['/api/refresh'] = [200, { token: B }];
    expect(await api.refreshAccessToken()).toBe(false);
    expect(sent.find((one) => one.path === '/api/refresh')?.body).toEqual({ account: 'a' });
    expect([localStorage.getItem('token'), api.wasLastRefreshFailureTransient()]).toEqual([A, true]);
  });

  it('a change cut off half way is mended by asking for the stored account', async () => {
    const { auth, api } = await load();
    await signIn(auth, 'a');
    answers['/api/refresh'] = [409, { code: 'OTHER_ACCOUNT' }];
    answers['/api/refresh/switch'] = [200, { token: tokenOf('a', 2) }];
    expect(await api.refreshAccessToken()).toBe(true);
    expect(localStorage.getItem('token')).toBe(tokenOf('a', 2));
  });

  it('while the cookies are changed nothing is refreshed, and nobody is signed out for that', async () => {
    const { auth, api } = await load();
    await signIn(auth, 'a');
    let free!: () => void;
    const held = api.withRefreshHeld(() => new Promise<void>((resolve) => { free = resolve; }));
    const asked = api.refreshAccessToken();
    await vi.waitFor(() => expect(free).toBeTypeOf('function'));
    free(); await held;
    expect([await asked, api.wasLastRefreshFailureTransient(), paths()]).toEqual([false, true, []]);
    answers['/api/refresh'] = [200, { token: tokenOf('a', 2) }];
    expect(await api.refreshAccessToken()).toBe(true);
  });

  it('a tab starts over when another one signs out or changes, and not when its own token is renewed', async () => {
    const { auth, startOver } = await load();
    await signIn(auth, 'a');
    const tell = (token: string | null) => {
      for (const key of ['token', 'bridge_token']) if (token) localStorage.setItem(key, token); else localStorage.removeItem(key);
      window.dispatchEvent(new StorageEvent('storage', { key: 'token' }));
      return startOver.mock.calls.length;
    };
    expect(tell(tokenOf('a', 2))).toBe(0);
    expect(tell(B)).toBe(1);
    expect(auth.readToken()).toBeNull();
    expect(tell(null)).toBe(2);
  });

  it('what was typed to sign in is gone with the sign-in', async () => {
    const { auth } = await load();
    const typed = [...document.querySelectorAll<HTMLInputElement>('#auth-screen input')];
    for (const input of typed) input.value = 'long-enough-1';
    await signIn(auth, 'a');
    auth.logout();
    expect(typed.map((input) => input.value)).toEqual(['', '']);
  });

  it('signing out names the account of the page', async () => {
    const { auth } = await load();
    await signIn(auth, 'a');
    auth.logout();
    expect(sent.find((one) => one.path === '/api/refresh/logout')?.body).toEqual({ push: {}, account: 'a' });
  });
});

describe('the sign-in screen', () => {
  it('offers the accounts that wait, by name only, and not where there was never a second one', async () => {
    const { auth, accounts } = await load();
    await signIn(auth, 'a');
    auth.logout();
    await Promise.resolve();
    expect(paths()).toEqual(['/api/refresh/logout']);

    answers['/api/refresh/accounts'] = [200, { accounts: [{ ...person('b'), displayName: '<b>x</b>', avatarColor: 'red;x' }, { id: 7 }], most: 5 }];
    await accounts.offerWaiting(() => true);
    const button = document.querySelector<HTMLButtonElement>('#auth-accounts button')!;
    expect(document.querySelectorAll('#auth-accounts li')).toHaveLength(1);
    expect(button.querySelector('b')).toBeNull();
    expect(button.textContent).toContain('<b>x</b>');
    expect(button.querySelector<HTMLElement>('.auth-account-picture')!.style.background).toBe('');
    expect(localStorage.getItem('bridge_accounts')).toBe('yes');

    answers['/api/refresh/switch'] = [401, { code: 'ACCOUNT_SIGN_IN_AGAIN' }];
    answers['/api/refresh/accounts'] = [200, { accounts: [], most: 5 }];
    button.click();
    await vi.waitFor(() => expect(document.getElementById('auth-accounts')!.hidden).toBe(true));
    expect(document.getElementById('auth-msg')!.textContent).not.toBe('');
    expect(localStorage.getItem('bridge_accounts')).toBeNull();
  });

  it('draws nothing when somebody signed in meanwhile', async () => {
    const { accounts } = await load();
    answers['/api/refresh/accounts'] = [200, { accounts: [person('b')], most: 5 }];
    let out = true;
    const drawn = accounts.offerWaiting(() => out);
    out = false;
    await drawn;
    expect(document.getElementById('auth-accounts')!.hidden).toBe(true);
  });
});

describe('the helpers', () => {
  it('name, initials and colour: the display name first, two initials at most, and only a plain colour', async () => {
    const { accounts } = await load();
    expect(accounts.nameOf({ username: 'ada', displayName: null })).toBe('ada');
    expect(accounts.nameOf({ username: 'ada', displayName: 'Ada L' })).toBe('Ada L');
    expect(accounts.initialsOf('ada lovelace byron')).toBe('AL');
    expect(accounts.initialsOf('   ')).toBe('B');
    expect(accounts.initialsOf('ışık')).toBe('I');
    expect(accounts.paintOf({ ...person('a'), avatarColor: null })).toBeNull();
    expect(accounts.paintOf({ ...person('a'), avatarColor: '#12345' })).toBeNull();
    expect(accounts.paintOf(person('a'))).toMatchObject({ background: '#112233' });
  });

  it('a list the server cannot give is none, and the count of places falls back to the accounts there are', async () => {
    const { accounts } = await load();
    answers['/api/refresh/accounts'] = [503, {}];
    expect(await accounts.listAccounts()).toBeNull();
    answers['/api/refresh/accounts'] = [200, { accounts: 'many' }];
    expect(await accounts.listAccounts()).toBeNull();
    answers['/api/refresh/accounts'] = [200, { accounts: [person('a', true)], most: 'x' }];
    expect(await accounts.listAccounts()).toEqual({ accounts: [person('a', true)], most: 1 });
    expect(localStorage.getItem('bridge_accounts')).toBeNull();
  });

  it('forgetting a waiting account: a refusal is said, a yes forgets its paused notifications', async () => {
    const { accounts } = await load();
    localStorage.setItem('bridge_web_push_again:b', 'yes');
    answers['/api/refresh/forget'] = [500, {}];
    expect(await accounts.forgetAccount(person('b'))).toBeTruthy();
    expect(localStorage.getItem('bridge_web_push_again:b')).toBe('yes');
    answers['/api/refresh/forget'] = [200, { ok: true }];
    expect(await accounts.forgetAccount(person('b'))).toBeNull();
    expect(sent.at(-1)).toEqual({ path: '/api/refresh/forget', body: { account: 'b' } });
    expect(localStorage.getItem('bridge_web_push_again:b')).toBeNull();
  });

  it('with no place on the sign-in screen nothing is drawn, and a sign-in clears what was offered', async () => {
    const { accounts } = await load();
    answers['/api/refresh/accounts'] = [200, { accounts: [person('b'), { ...person('c'), displayName: null }], most: 5 }];
    await accounts.offerWaiting(() => false);
    expect(paths()).toEqual([]);
    await accounts.offerWaiting(() => true);
    const names = [...document.querySelectorAll('#auth-accounts .auth-account-name')].map((one) => one.textContent);
    // A display name shows the user name beside it; one without shows the user name once.
    expect(names).toEqual([expect.stringContaining('B Person'), expect.not.stringContaining('cc')]);
    expect(document.querySelectorAll('#auth-accounts small')).toHaveLength(1);
    document.dispatchEvent(new CustomEvent('bridge:auth-success'));
    expect(document.getElementById('auth-accounts')!.hidden).toBe(true);
    document.getElementById('auth-accounts')!.remove();
    await accounts.offerWaiting(() => true);
    expect(document.getElementById('auth-accounts')).toBeNull();
  });
});

it('what a browser remembers is kept for each account; what is there already goes to the first', async () => {
  vi.resetModules();
  const { BridgeRegistry } = await import('../js/core/bridge-registry.ts');
  const { ownKey } = await import('../js/core/account-storage.ts');
  localStorage.setItem('k', 'old');
  expect(ownKey('k')).toBe('k');
  let me = { _id: 'a' };
  BridgeRegistry.register('getMe', () => me);
  expect(localStorage.getItem(ownKey('k'))).toBe('old');
  me = { _id: 'b' };
  expect([ownKey('k'), localStorage.getItem(ownKey('k')), localStorage.getItem('k')]).toEqual(['k:b', null, null]);
});
