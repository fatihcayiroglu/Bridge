// client/js/core/status/status-client.ts — incidents and announcements of the installation, as the person sees them
// (D10-39-06, -08). Pure: the subscription calls and the notice drawn from each realtime event.
//
// Every word comes from staff (an announcement or what they wrote of an incident) or from this app's own texts. The
// server checks the payload's shape; it is checked again here, because a socket is a trust boundary.

export type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type NoticeTone = 'info' | 'warning' | 'maintenance' | 'incident' | 'resolved';

export interface Notice {
  /** Same id for later news of the same incident, so it replaces the earlier notice. */
  id: string;
  tone: NoticeTone;
  /** Staff's words; the app adds its own label in front. */
  text: string;
  /** Who sent an announcement; empty for an incident. */
  from: string;
  /** For an incident: its stage, so the label can say so. */
  stage: string | null;
  at: number;
}

const TEXT_MAX = 500;
const STAGES = new Set(['investigating', 'identified', 'monitoring', 'resolved']);

const cleanText = (value: unknown, max = TEXT_MAX): string =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max) : '';

const timeOf = (value: unknown): number =>
  (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : Date.now());

/** `system_announcement` (POST /api/admin/broadcast). */
export function noticeFromAnnouncement(payload: unknown): Notice | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const text = cleanText(p.message);
  if (!text) return null;
  const tone: NoticeTone = p.type === 'warning' || p.type === 'maintenance' ? p.type : 'info';
  const at = timeOf(p.ts);
  return { id: `announcement:${at}`, tone, text, from: cleanText(p.from, 80), stage: null, at };
}

/** `status:incident` (an incident opened or changed; only to people who asked). */
export function noticeFromIncident(payload: unknown): Notice | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  const id = typeof p.id === 'string' && /^[\w-]{1,64}$/.test(p.id) ? p.id : '';
  const text = cleanText(p.title, 120);
  const stage = typeof p.stage === 'string' && STAGES.has(p.stage) ? p.stage : null;
  if (!id || !text || !stage) return null;
  const tone: NoticeTone = stage === 'resolved' ? 'resolved' : p.maintenance === true ? 'maintenance' : 'incident';
  return { id: `incident:${id}`, tone, text, from: '', stage, at: timeOf(p.at) };
}

/** Newest first, one per id, at most `max`. */
export function addNotice(list: readonly Notice[], notice: Notice, max = 3): Notice[] {
  return [notice, ...list.filter((n) => n.id !== notice.id)].slice(0, max);
}

async function subscriptionCall(api: ApiFetch, method: 'GET' | 'PUT' | 'DELETE'): Promise<boolean> {
  const res = await api('/api/status/subscription', { method });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json() as { subscribed?: unknown };
  return body.subscribed === true;
}

export const readIncidentSubscription = (api: ApiFetch): Promise<boolean> => subscriptionCall(api, 'GET');
export const setIncidentSubscription = (api: ApiFetch, on: boolean): Promise<boolean> =>
  subscriptionCall(api, on ? 'PUT' : 'DELETE');
