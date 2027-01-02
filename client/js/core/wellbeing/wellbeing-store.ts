// client/js/core/wellbeing/wellbeing-store.ts — Digital wellbeing (D10-23), kept on this device only.
//
// - Priority contacts (D10-23-04): people whose direct messages, mentions and calls still reach this device during
//   do not disturb and quiet hours. The service worker gets the same list for pushes.
// - Notification summaries (D10-23-03): what was held back while it was quiet, said once when it ends.
// - Local usage statistics (D10-23-05): minutes Bridge was in front and used, per day, off by default.
// - Break reminders (D10-23-06): a word after a long stretch of use, off by default.
//
// Nothing here is sent to the server. Names in the held list are what the screen already showed, never message text.

export interface WellbeingPrefs {
  summaries: boolean;
  usage: boolean;
  breaks: boolean;
  breakMinutes: number;
}

export const BREAK_CHOICES = [30, 45, 60, 90] as const;
export const DEFAULT_WELLBEING: WellbeingPrefs = { summaries: true, usage: false, breaks: false, breakMinutes: 60 };

export const WELLBEING_KEY = 'bridge_wellbeing_v1';
export const PRIORITY_KEY = 'bridge_priority_contacts_v1';
export const HELD_KEY = 'bridge_held_cues_v1';
export const USAGE_KEY = 'bridge_usage_v1';

export const MAX_PRIORITY = 50;
export const MAX_HELD = 100;
export const USAGE_DAYS = 14;

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function read(key: string): unknown {
  try { return JSON.parse(storage()?.getItem(key) ?? 'null'); } catch { return null; }
}

function write(key: string, value: unknown): void {
  try { storage()?.setItem(key, JSON.stringify(value)); } catch { /* storage off: holds until the page closes */ }
}

export function normalizeWellbeing(value: unknown): WellbeingPrefs {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<WellbeingPrefs>;
  const flag = (k: 'summaries' | 'usage' | 'breaks') => (typeof raw[k] === 'boolean' ? raw[k] as boolean : DEFAULT_WELLBEING[k]);
  return {
    summaries: flag('summaries'),
    usage: flag('usage'),
    breaks: flag('breaks'),
    breakMinutes: (BREAK_CHOICES as readonly number[]).includes(Number(raw.breakMinutes)) ? Number(raw.breakMinutes) : DEFAULT_WELLBEING.breakMinutes,
  };
}

export const loadWellbeing = (): WellbeingPrefs => normalizeWellbeing(read(WELLBEING_KEY));

export function saveWellbeing(prefs: WellbeingPrefs): WellbeingPrefs {
  const normal = normalizeWellbeing(prefs);
  write(WELLBEING_KEY, normal);
  if (!normal.usage) clearUsage();
  return normal;
}

// ── Priority contacts ────────────────────────────────────────────────────

export function normalizePriority(value: unknown): string[] {
  const out: string[] = [];
  for (const v of Array.isArray(value) ? value : []) {
    if (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) && !out.includes(v)) out.push(v);
    if (out.length >= MAX_PRIORITY) break;
  }
  return out;
}

export const loadPriority = (): string[] => normalizePriority(read(PRIORITY_KEY));

async function tellWorker(ids: string[]): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const message = { type: 'SET_PRIORITY_CONTACTS', ids };

    // A controlling worker can receive the list immediately. When there is
    // no registered worker, serviceWorker.ready never resolves; saving a
    // priority contact must not wait forever for a future installation.
    if (sw.controller) {
      sw.controller.postMessage(message);
      return;
    }
    const reg = typeof sw.getRegistration === 'function'
      ? await sw.getRegistration()
      : await sw.ready;
    (reg?.active ?? reg?.waiting)?.postMessage(message);
  } catch { /* no worker, blocked API or denied permission */ }
}

export async function savePriority(ids: unknown): Promise<string[]> {
  const normal = normalizePriority(ids);
  write(PRIORITY_KEY, normal);
  await tellWorker(normal);
  return normal;
}

/** Sends the list to the service worker again, for a worker that started after it was saved. */
export async function syncPriority(): Promise<void> { await tellWorker(loadPriority()); }

// ── What was held back while it was quiet ─────────────────────────────

export type HeldKind = 'message' | 'mention' | 'call';
export interface Held { kind: HeldKind; name: string; at: number }

export function readHeld(): Held[] {
  const raw = read(HELD_KEY);
  const out: Held[] = [];
  for (const h of Array.isArray(raw) ? raw : []) {
    if (!h || typeof h !== 'object') continue;
    const { kind, name, at } = h as Record<string, unknown>;
    if ((kind === 'message' || kind === 'mention' || kind === 'call') && typeof name === 'string' && Number.isFinite(at)) {
      out.push({ kind, name: name.slice(0, 80), at: Number(at) });
    }
  }
  return out.slice(-MAX_HELD);
}

export function recordHeld(item: Held): void {
  write(HELD_KEY, [...readHeld(), { kind: item.kind, name: item.name.slice(0, 80), at: item.at }].slice(-MAX_HELD));
}

export function clearHeld(): void {
  try { storage()?.removeItem(HELD_KEY); } catch { /* storage off */ }
}

export interface HeldSummary { messages: number; mentions: number; calls: number; names: string[]; more: number }

/** Counts by kind, and the people in the order they came, five at most. */
export function summarize(held: readonly Held[]): HeldSummary {
  const names: string[] = [];
  for (const h of held) if (h.name && !names.includes(h.name)) names.push(h.name);
  return {
    messages: held.filter((h) => h.kind === 'message').length,
    mentions: held.filter((h) => h.kind === 'mention').length,
    calls: held.filter((h) => h.kind === 'call').length,
    names: names.slice(0, 5),
    more: Math.max(0, names.length - 5),
  };
}

// ── Local usage ────────────────────────────────────────────────────────

/** The local day of a moment, as 2026-12-28. */
export function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function readUsage(): Record<string, number> {
  const raw = read(USAGE_KEY);
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [day, minutes] of Object.entries(raw as Record<string, unknown>)) {
    const n = Number(minutes);
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isInteger(n) && n > 0) out[day] = Math.min(n, 24 * 60);
  }
  return out;
}

/** One more minute of use today; days older than two weeks are dropped. */
export function addMinute(at: number): void {
  const usage = readUsage();
  const today = dayKey(at);
  usage[today] = Math.min((usage[today] ?? 0) + 1, 24 * 60);
  const keep = new Set(lastDays(USAGE_DAYS, at).map((d) => d.day));
  for (const day of Object.keys(usage)) if (!keep.has(day)) delete usage[day];
  write(USAGE_KEY, usage);
}

export function clearUsage(): void {
  try { storage()?.removeItem(USAGE_KEY); } catch { /* storage off */ }
}

/** The last `n` days, oldest first, with their minutes (0 for a day without use). */
export function lastDays(n: number, at: number, usage: Record<string, number> = readUsage()): Array<{ day: string; minutes: number }> {
  const out: Array<{ day: string; minutes: number }> = [];
  const d = new Date(at);
  for (let i = n - 1; i >= 0; i--) {
    const day = dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - i, 12).getTime());
    out.push({ day, minutes: usage[day] ?? 0 });
  }
  return out;
}
