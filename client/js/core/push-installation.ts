// client/js/core/push-installation.ts
//
// P4 — which push targets THIS installation owns. Dependency-free on purpose: auth-compat reads
// it synchronously inside logout(), and native-push / web-push-client write it; importing either
// of those from auth-compat would create an import cycle (api-fetch already imports auth-compat).

export const NATIVE_TOKEN_KEY = 'bridge_native_push_token';
export const NATIVE_PLATFORM_KEY = 'bridge_native_push_platform';
export const WEB_ENDPOINT_KEY = 'bridge_web_push_endpoint';
/** The server holds the subscription of this browser for the account that is in use. */
export const SERVER_SYNC_KEY = 'bridge_web_push_server_synced_v1';
/** Set while more than one account is signed in in this browser (accounts.ts). */
export const ACCOUNTS_KEY = 'bridge_accounts';
const AGAIN = 'bridge_web_push_again:';

export interface LogoutPushTargets {
  nativeToken?: string;
  webEndpoint?: string;
}

function read(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

/** Identifiers the server needs to stop pushing to this installation when it signs out. */
export function pushTargetsForLogout(): LogoutPushTargets {
  const nativeToken = read(NATIVE_TOKEN_KEY);
  const webEndpoint = read(WEB_ENDPOINT_KEY);
  return {
    ...(nativeToken ? { nativeToken } : {}),
    ...(webEndpoint ? { webEndpoint } : {}),
  };
}

export function rememberWebEndpoint(endpoint: string | null): void {
  try {
    if (endpoint) localStorage.setItem(WEB_ENDPOINT_KEY, endpoint);
    else localStorage.removeItem(WEB_ENDPOINT_KEY);
  } catch { /* storage disabled */ }
}

/** Another account is used from now on: only one at a time is told about here, and this one again when it comes back. */
export function pausePush(account: string): void {
  try {
    if (localStorage.getItem(SERVER_SYNC_KEY) === 'yes') localStorage.setItem(AGAIN + account, 'yes');
    localStorage.removeItem(SERVER_SYNC_KEY);
  } catch { /* storage disabled */ }
  rememberWebEndpoint(null);
}

export const pushWasPaused = (account: string): boolean => read(AGAIN + account) === 'yes';
export function forgetPausedPush(account: string): void {
  try { localStorage.removeItem(AGAIN + account); } catch { /* storage disabled */ }
}
