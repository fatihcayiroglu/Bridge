// client/js/core/account-storage.ts — small things a browser remembers for one account and not for the others in it.
import { BridgeRegistry } from './bridge-registry.ts';

/** The key of the account that is shown. What was kept before accounts had keys of their own goes to the first one that asks. */
export function ownKey(key: string): string {
  const me = BridgeRegistry.has('getMe') ? BridgeRegistry.call<{ _id?: string; id?: string } | null>('getMe') : null;
  const id = me?._id ?? me?.id;
  if (!id) return key;
  const own = `${key}:${id}`;
  try {
    const old = localStorage.getItem(key);
    if (old !== null) {
      if (localStorage.getItem(own) === null) localStorage.setItem(own, old);
      localStorage.removeItem(key);
    }
  } catch { /* storage disabled */ }
  return own;
}
