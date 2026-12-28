// client/js/core/status/system-notices.ts — shows staff announcements (`system_announcement`, D10-39-06) and news of
// incidents (`status:incident`, D10-39-08) at the top of the app. The server sent announcements all along; nothing in
// the web app listened, so nobody saw a maintenance notice.
import { mount, unmount } from 'svelte';
import { BridgeRegistry } from '../bridge-registry.ts';
import SystemNotices from './SystemNotices.svelte';
import { addNotice, noticeFromAnnouncement, noticeFromIncident, type Notice } from './status-client.ts';

interface SocketLike { on: (e: string, f: (p: unknown) => void) => void; off: (e: string, f: (p: unknown) => void) => void }

const ROOT_ID = 'system-notices-root';
let notices: Notice[] = [];
let instance: ReturnType<typeof mount> | null = null;
let bound: SocketLike | null = null;

function dismiss(id: string): void {
  notices = notices.filter((n) => n.id !== id);
  render();
}

function render(): void {
  if (instance) { void unmount(instance); instance = null; }
  if (!notices.length) return;
  let root = document.getElementById(ROOT_ID);
  if (!root) {
    root = document.createElement('div');
    root.id = ROOT_ID;
    document.body.appendChild(root);
  }
  instance = mount(SystemNotices, { target: root, props: { notices, dismiss } });
}

function show(notice: Notice | null): void {
  if (!notice) return;
  notices = addNotice(notices, notice);
  render();
}

const onAnnouncement = (payload: unknown): void => show(noticeFromAnnouncement(payload));
const onIncident = (payload: unknown): void => show(noticeFromIncident(payload));

function bind(): void {
  const socket = BridgeRegistry.get<SocketLike>('socket') ?? null;
  if (socket === bound) return;
  bound?.off?.('system_announcement', onAnnouncement);
  bound?.off?.('status:incident', onIncident);
  bound = socket;
  bound?.on?.('system_announcement', onAnnouncement);
  bound?.on?.('status:incident', onIncident);
}

function onSignedOut(): void { notices = []; render(); }

let started = false;

export function startSystemNotices(): void {
  if (started) return;
  started = true;
  bind();
  document.addEventListener('bridge:socket-ready', bind);
  document.addEventListener('bridge:socket-reconnected', bind);
  document.addEventListener('bridge:auth-logout', onSignedOut);
}

export function stopSystemNotices(): void {
  if (!started) return;
  started = false;
  bound?.off?.('system_announcement', onAnnouncement);
  bound?.off?.('status:incident', onIncident);
  bound = null;
  document.removeEventListener('bridge:socket-ready', bind);
  document.removeEventListener('bridge:socket-reconnected', bind);
  document.removeEventListener('bridge:auth-logout', onSignedOut);
  notices = [];
  render();
  document.getElementById(ROOT_ID)?.remove();
}

/** For tests. */
export const _notices = (): readonly Notice[] => notices;
