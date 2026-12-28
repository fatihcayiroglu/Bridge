// client/js/core/spaces/space-target.ts — where a space's values go in the running app.
//
// Each value goes through the setting's own owner (theme-store, layout-prefs, product-preferences,
// cue-policy, notification-device-policy, the status of the account), so a space changes nothing
// that the person could not change by hand in Settings.

import { applyTheme, forgetStoredTheme, readStoredTheme, systemTheme, writeStoredTheme } from '../theme-store.ts';
import { getLayoutMode, setLayoutMode } from '../layout-prefs.ts';
import { getTextSize, getUiDensity, setTextSize, setUiDensity } from '../product-preferences.ts';
import { loadCuePrefs, saveCuePrefs } from '../cues/cue-policy.ts';
import { loadNotificationDevicePolicy, saveNotificationDevicePolicy } from '../notifications/notification-device-policy.ts';
import { BridgeRegistry } from '../bridge-registry.ts';
import { getCurrentUser } from '../state.ts';
import type { ApplyTarget, Snapshot } from './space-store.ts';
import { saveSpaceView } from './space-view.ts';

interface SocketLike {
  connected?: boolean;
  emit(event: 'status:update', payload: { status: string }, ack: (result: { ok?: boolean; status?: string }) => void): void;
}

function memberListShown(): boolean {
  const panel = document.getElementById('member-list');
  return !panel || !panel.classList.contains('is-collapsed');
}

function showMemberList(show: boolean): void {
  const panel = document.getElementById('member-list');
  if (!panel) return;
  panel.classList.toggle('is-collapsed', !show);
  document.getElementById('btn-members')?.setAttribute('aria-expanded', String(show));
}

export function setPresence(status: string, timeoutMs = 5_000): Promise<boolean> {
  const socket = BridgeRegistry.get<SocketLike>('socket');
  if (!socket?.connected) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve(false); } }, timeoutMs);
    socket.emit('status:update', { status }, (ack) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const ok = Boolean(ack?.ok);
      if (ok) {
        const user = getCurrentUser() as (Record<string, unknown> | null);
        if (user) {
          user.presenceStatus = status;
          user.status = ack.status ?? status;
          void import('../auth-compat.ts').then((m) => m.updateUserPanel(user as never)).catch(() => undefined);
        }
      }
      resolve(ok);
    });
  });
}

export const appTarget: ApplyTarget = {
  read(): Snapshot {
    return {
      theme: readStoredTheme() ?? 'system',
      mode: getLayoutMode(),
      density: getUiDensity(),
      textSize: getTextSize(),
      memberList: memberListShown(),
      cues: loadCuePrefs(),
      device: loadNotificationDevicePolicy(),
    };
  },
  theme(theme) {
    if (theme === 'system') { forgetStoredTheme(); applyTheme(systemTheme()); return; }
    writeStoredTheme(theme);
    applyTheme(theme);
  },
  layout(mode, density, textSize, memberList) {
    setLayoutMode(mode);
    setUiDensity(density);
    setTextSize(textSize);
    showMemberList(memberList);
  },
  cues(prefs) { saveCuePrefs(prefs); },
  device(policy) { void saveNotificationDevicePolicy(policy); },
  presence(choice) { return setPresence(choice); },
  performance(profile) {
    const root = document.documentElement;
    if (profile) root.dataset.perf = profile; else delete root.dataset.perf;
    saveSpaceView({ perf: root.dataset.perf ?? null, off: root.dataset.spaceOff?.split(' ') ?? [] });
  },
  modules(off) {
    const root = document.documentElement;
    if (off.length) root.dataset.spaceOff = off.join(' '); else delete root.dataset.spaceOff;
    saveSpaceView({ perf: root.dataset.perf ?? null, off });
  },
};
