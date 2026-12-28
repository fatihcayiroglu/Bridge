// server/lib/icalendarImport.ts — events read from an iCalendar file (RFC 5545) to be made in a community (D10-19-06).
//
// Only what a Bridge event can hold is read: the title (SUMMARY), the description, the place (LOCATION), the start and
// the end (DTEND or DURATION), and a repetition Bridge has (FREQ=DAILY, WEEKLY or MONTHLY with COUNT 2 to 52). A time
// with a time zone is read in that zone, a time with Z in UTC, and a time with neither (or a whole day) in the zone the
// person gave. An event that cannot be read whole, has ended, or repeats in a way Bridge does not, is left out with
// its reason; nothing is guessed. Attendees, organizers, alarms and attachments are never read.

export const IMPORT_MAX_EVENTS = 50;
export const IMPORT_MAX_BYTES = 512 * 1024;
const TITLE_MAX = 100;
const DESCRIPTION_MAX = 1000;
const LOCATION_MAX = 200;

export interface ImportedEvent {
  uid: string | null;
  title: string;
  description: string | null;
  location: string | null;
  startsAt: Date;
  endsAt: Date | null;
  recurrence: { freq: 'daily' | 'weekly' | 'monthly'; count: number } | null;
}
export interface Skipped { uid: string | null; title: string | null; reason: string }

interface Prop { name: string; params: Record<string, string>; value: string }

/** RFC 5545 §3.1: a line that starts with a space or a tab continues the one before. */
export function unfold(text: string): string[] {
  return text.replace(/\r\n|\r/g, '\n').replace(/\n[ \t]/g, '').split('\n').filter((l) => l.length > 0);
}

function parseLine(line: string): Prop | null {
  // NAME;PARAM=V;PARAM="V":VALUE — the first colon outside quotes ends the name and its parameters.
  let quoted = false; let at = -1;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ':' && !quoted) { at = i; break; }
  }
  if (at < 0) return null;
  const [name, ...rest] = line.slice(0, at).split(';');
  const params: Record<string, string> = {};
  for (const p of rest) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: name!.toUpperCase(), params, value: line.slice(at + 1) };
}

/** RFC 5545 §3.3.11, the other way round. */
export function unescapeText(v: string): string {
  return v.replace(/\\([\\;,nN])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

/** The offset in ms of `zone` at the instant `utcMs` (positive east of Greenwich), or null for a zone not known. */
function offsetOf(zone: string, utcMs: number): number | null {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(utcMs));
  } catch { return null; }
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - Math.floor(utcMs / 1000) * 1000;
}

/**
 * A wall-clock time in a zone as an instant. RFC 5545 §3.3.5: a time that happens twice (the clock goes back) is the
 * first of the two; a time that does not happen (the clock jumps) is read with the offset before the jump.
 */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, zone: string): Date | null {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const before = offsetOf(zone, wall - 12 * 3600_000);
  const after = offsetOf(zone, wall + 12 * 3600_000);
  if (before === null || after === null) return null;
  const fits = [wall - before, wall - after].filter((t) => offsetOf(zone, t) === wall - t);
  return new Date(fits.length ? Math.min(...fits) : wall - before);
}

/** DTSTART / DTEND: a date, a time in UTC, in a named zone, or floating (read in `zone`). */
export function readTime(p: Prop, zone: string): { at: Date; wholeDay: boolean } | null {
  const v = p.value.trim();
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (date || p.params.VALUE === 'DATE') {
    if (!date) return null;
    const at = zonedToUtc(+date[1]!, +date[2]!, +date[3]!, 0, 0, 0, zone);
    return at ? { at, wholeDay: true } : null;
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return null;
  if (m[7] === 'Z') return { at: new Date(Date.UTC(y, mo - 1, d, h, mi, Math.min(s, 59))), wholeDay: false };
  const at = zonedToUtc(y, mo, d, h, mi, Math.min(s, 59), p.params.TZID ?? zone);
  return at ? { at, wholeDay: false } : null;
}

/** RFC 5545 §3.3.6, without months or years, which the standard does not have either. */
export function readDuration(v: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m || v.trim() === 'P' || v.trim().endsWith('T')) return null;
  if (m[1] === '-') return null;
  const [w, d, h, mi, s] = [m[2], m[3], m[4], m[5], m[6]].map((x) => Number(x ?? 0)) as [number, number, number, number, number];
  return ((((w * 7 + d) * 24 + h) * 60 + mi) * 60 + s) * 1000;
}

function readRule(v: string): ImportedEvent['recurrence'] | 'unsupported' {
  const parts = Object.fromEntries(v.split(';').map((p) => p.split('=') as [string, string]).map(([k, x]) => [k.toUpperCase(), (x ?? '').toUpperCase()]));
  const freq = ({ DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly' } as const)[parts.FREQ as 'DAILY'];
  const count = Number(parts.COUNT);
  const extra = Object.keys(parts).filter((k) => !['FREQ', 'COUNT', 'INTERVAL', 'WKST'].includes(k));
  if (!freq || !Number.isInteger(count) || count < 2 || count > 52 || extra.length || (parts.INTERVAL && parts.INTERVAL !== '1')) return 'unsupported';
  return { freq, count };
}

const clip = (v: string | undefined, max: number): string | null => {
  const text = v === undefined ? '' : unescapeText(v).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return text ? text.slice(0, max) : null;
};

/** The events of a calendar file that Bridge can hold, and those it cannot, each with why. */
export function readCalendar(text: string, zone: string, now = Date.now()): { events: ImportedEvent[]; skipped: Skipped[] } {
  const events: ImportedEvent[] = []; const skipped: Skipped[] = [];
  let current: Prop[] | null = null; let depth = 0;
  for (const line of unfold(text)) {
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === 'BEGIN') {
      if (p.value.toUpperCase() === 'VEVENT' && current === null) { current = []; depth = 0; } else if (current) depth += 1;
      continue;
    }
    if (p.name === 'END') {
      if (current && depth > 0) { depth -= 1; continue; }
      if (current && p.value.toUpperCase() === 'VEVENT') {
        const one = readEvent(current, zone, now);
        if ('reason' in one) skipped.push(one); else events.push(one);
        current = null;
      }
      continue;
    }
    // What is inside an alarm or another inner part is not the event's own.
    if (current && depth === 0) current.push(p);
  }
  if (events.length > IMPORT_MAX_EVENTS) {
    for (const e of events.splice(IMPORT_MAX_EVENTS)) skipped.push({ uid: e.uid, title: e.title, reason: 'TOO_MANY' });
  }
  return { events, skipped };
}

function readEvent(props: Prop[], zone: string, now: number): ImportedEvent | Skipped {
  const get = (name: string) => props.find((p) => p.name === name);
  const uid = clip(get('UID')?.value, 255);
  const title = clip(get('SUMMARY')?.value, TITLE_MAX);
  const skip = (reason: string): Skipped => ({ uid, title, reason });
  if (!title) return skip('NO_TITLE');
  if ((get('STATUS')?.value ?? '').toUpperCase() === 'CANCELLED') return skip('CANCELLED');
  if (props.some((p) => p.name === 'RECURRENCE-ID')) return skip('CHANGED_OCCURRENCE');
  const startProp = get('DTSTART');
  const start = startProp ? readTime(startProp, zone) : null;
  if (!start) return skip(startProp?.params.TZID ? 'TIMEZONE_UNKNOWN' : 'NO_START');
  let endsAt: Date | null = null;
  const endProp = get('DTEND');
  const duration = get('DURATION');
  if (endProp) {
    const end = readTime(endProp, zone);
    if (!end) return skip('END_INVALID');
    endsAt = end.at;
  } else if (duration) {
    const ms = readDuration(duration.value);
    if (ms === null) return skip('END_INVALID');
    endsAt = new Date(start.at.getTime() + ms);
  } else if (start.wholeDay) {
    endsAt = new Date(start.at.getTime() + 24 * 3600_000);
  }
  if (endsAt && endsAt.getTime() <= start.at.getTime()) endsAt = null;
  let recurrence: ImportedEvent['recurrence'] = null;
  const rule = get('RRULE');
  if (rule) {
    const read = readRule(rule.value);
    if (read === 'unsupported') return skip('RECURRENCE_UNSUPPORTED');
    recurrence = read;
  }
  if (!recurrence && (endsAt ?? start.at).getTime() < now) return skip('IN_THE_PAST');
  return {
    uid, title, startsAt: start.at, endsAt, recurrence,
    description: clip(get('DESCRIPTION')?.value, DESCRIPTION_MAX),
    location: clip(get('LOCATION')?.value, LOCATION_MAX),
  };
}
