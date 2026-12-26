// Days, time zones and the table file of the server analytics.
import { DEFAULT_SERVER_LOCALE, type ServerLocale } from './serverLocales';

const DAY = 86_400_000;
export const UTC = 'UTC';

/** The zone a person asked for, by name; anything else is counted in UTC. Bare offsets are refused: PostgreSQL reads their sign the other way round. */
export function timeZoneOf(value: unknown): string {
  const name = typeof value === 'string' ? value : '';
  if (name.length > 64 || !/^[A-Za-z]+(?:[/_+-][A-Za-z0-9]+)*$/.test(name)) return UTC;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone ? name : UTC; } catch { return UTC; }
}

/** Wall clock of the zone at that moment, written as if it were UTC. */
function wall(at: number, zone: string): number {
  const part = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(at).map((one) => [one.type, Number(one.value)]));
  return Date.UTC(part.year as number, (part.month as number) - 1, part.day, part.hour, part.minute, part.second);
}

/** The last `count` calendar days of the zone with today as the last one, and the moment the first of them began. */
export function lastDays(count: number, zone: string, now = Date.now()): { days: string[]; since: number } {
  const today = Math.floor(wall(now, zone) / DAY) * DAY;
  const first = today - (count - 1) * DAY;
  let since = first;
  // Twice: the first step may land on the other side of a change of the clocks.
  for (let step = 0; step < 2; step++) since = first - (wall(since, zone) - since);
  return { days: Array.from({ length: count }, (_, at) => new Date(first + at * DAY).toISOString().slice(0, 10)), since };
}

/** The busiest one; null when nothing happened at all, for then no one of them is. */
export function busiest<T extends { msgCount: number }>(rows: T[]): T | null {
  const best = rows.reduce<T | null>((a, b) => (a && a.msgCount >= b.msgCount ? a : b), null);
  return best && best.msgCount > 0 ? best : null;
}

type Words = Record<'section' | 'item' | 'joined' | 'messages' | 'period' | 'zone' | 'day' | 'member' | 'channel', string>;
const words = (section: string, item: string, joined: string, messages: string, period: string, zone: string, day: string, member: string, channel: string): Words =>
  ({ section, item, joined, messages, period, zone, day, member, channel });
const WORDS: Record<ServerLocale, Words> = {
  tr: words('Bölüm', 'Gün/Ad', 'Yeni üye', 'Mesaj', 'Dönem (gün)', 'Saat dilimi', 'Gün', 'Aktif üye', 'Kanal'),
  en: words('Section', 'Day/Name', 'New members', 'Messages', 'Period (days)', 'Time zone', 'Day', 'Active member', 'Channel'),
  es: words('Sección', 'Día/Nombre', 'Miembros nuevos', 'Mensajes', 'Período (días)', 'Zona horaria', 'Día', 'Miembro activo', 'Canal'),
  ru: words('Раздел', 'День/Имя', 'Новые участники', 'Сообщения', 'Период (дни)', 'Часовой пояс', 'День', 'Активный участник', 'Канал'),
  ja: words('区分', '日付/名前', '新しいメンバー', 'メッセージ', '期間（日）', 'タイムゾーン', '日付', 'アクティブなメンバー', 'チャンネル'),
  ko: words('구분', '날짜/이름', '새 멤버', '메시지', '기간(일)', '시간대', '날짜', '활동 멤버', '채널'),
  zh: words('类别', '日期/名称', '新成员', '消息', '时段（天）', '时区', '日期', '活跃成员', '频道'),
  pt: words('Seção', 'Dia/Nome', 'Novos membros', 'Mensagens', 'Período (dias)', 'Fuso horário', 'Dia', 'Membro ativo', 'Canal'),
  de: words('Bereich', 'Tag/Name', 'Neue Mitglieder', 'Nachrichten', 'Zeitraum (Tage)', 'Zeitzone', 'Tag', 'Aktives Mitglied', 'Kanal'),
  fr: words('Section', 'Jour/Nom', 'Nouveaux membres', 'Messages', 'Période (jours)', 'Fuseau horaire', 'Jour', 'Membre actif', 'Salon'),
};

/** Spreadsheets run cells that begin with a formula sign: such a text gets an apostrophe in front. Quotes as in RFC 4180. */
function cell(value: string | number): string {
  const raw = String(value);
  return `"${(/^[\t\r\n ]*[=+\-@]/.test(raw) ? `'${raw}` : raw).replace(/"/g, '""')}"`;
}

export function statsCsv(locale: ServerLocale, zone: string, days: string[], data: {
  joinRows: Array<{ day: string; newMembers: string | number }>; msgRows: Array<{ day: string; msgCount: string | number }>;
  topUsers: Array<{ displayName: string; msgCount: string | number }>; channels: Array<{ name: string; msgCount: string | number }>;
}): string {
  const say = WORDS[locale] ?? WORDS[DEFAULT_SERVER_LOCALE];
  const joined = new Map(data.joinRows.map((row) => [row.day, row.newMembers]));
  const written = new Map(data.msgRows.map((row) => [row.day, row.msgCount]));
  const rows: Array<Array<string | number>> = [
    [say.section, say.item, say.joined, say.messages],
    [say.period, days.length, '', ''],
    [say.zone, zone, '', ''],
    // Every day: one with messages and nobody new is not left out.
    ...days.map((day) => [say.day, day, joined.get(day) ?? 0, written.get(day) ?? 0]),
    ...data.topUsers.map((one) => [say.member, one.displayName, '', one.msgCount]),
    ...data.channels.map((one) => [say.channel, one.name, '', one.msgCount]),
  ];
  return `\uFEFF${rows.map((row) => row.map(cell).join(',')).join('\r\n')}`; // BOM for Excel
}
