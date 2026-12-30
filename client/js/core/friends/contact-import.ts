// client/js/core/friends/contact-import.ts — Bridge addresses found in a contacts file (D10-19-03).
//
// The file is read on this device and never sent anywhere. Only a Bridge address written in a contact is used: a
// profile link of this Bridge, an @name@host handle of this Bridge, an IMPP bridge: address or an X-BRIDGE line.
// Nobody is looked up by phone number or e-mail, so nobody learns from it who is on Bridge, and the people in the
// file are not told anything until the person sends one of them a request.

export const CONTACTS_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const CONTACTS_MAX = 2000;
const USERNAME = /^[A-Za-z0-9_]{2,32}$/;

export interface FoundContact { name: string; username: string }
export interface ContactsRead { found: FoundContact[]; without: number }
export type ContactsRefusal = 'not_contacts' | 'too_large';

/** The usernames of this Bridge that a piece of text names. */
export function handlesIn(text: string, host: string): string[] {
  const out: string[] = [];
  const at = host.toLowerCase();
  const esc = at.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const m of text.matchAll(new RegExp(`https?://${esc}/(?:profile/|@)([A-Za-z0-9_]{2,32})(?![A-Za-z0-9_])`, 'gi'))) out.push(m[1]!);
  for (const m of text.matchAll(new RegExp(`(?:^|[\\s,;:<(])@([A-Za-z0-9_]{2,32})@${esc}(?![A-Za-z0-9.-])`, 'gi'))) out.push(m[1]!);
  return out;
}

function unfold(text: string): string[] {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
}

const unescapeV = (v: string) => v.replace(/\\([\\;,nN])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));

function fromVcards(text: string, host: string): Array<{ name: string; handles: string[] }> {
  const cards: Array<{ name: string; handles: string[] }> = [];
  let card: { name: string; handles: string[] } | null = null;
  for (const line of unfold(text)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const head = line.slice(0, colon).toUpperCase();
    const name = head.split(';')[0]!.replace(/^ITEM\d+\./, '');
    const value = unescapeV(line.slice(colon + 1)).trim();
    if (name === 'BEGIN' && value.toUpperCase() === 'VCARD') { card = { name: '', handles: [] }; continue; }
    if (!card) continue;
    if (name === 'END' && value.toUpperCase() === 'VCARD') { cards.push(card); card = null; continue; }
    if (name === 'FN') card.name = value;
    else if (name === 'N' && !card.name) card.name = value.split(';').slice(0, 2).reverse().join(' ').trim();
    else if (name === 'X-BRIDGE' && USERNAME.test(value.replace(/^@/, ''))) card.handles.push(value.replace(/^@/, ''));
    else if (name === 'IMPP' && /^bridge:/i.test(value)) {
      const rest = value.slice(7).replace(/^@/, '');
      const [user, where] = rest.split('@');
      if (USERNAME.test(user ?? '') && (!where || where.toLowerCase() === host.toLowerCase())) card.handles.push(user!);
    } else if (['URL', 'IMPP', 'X-SOCIALPROFILE', 'NOTE', 'NICKNAME'].includes(name)) card.handles.push(...handlesIn(` ${value}`, host));
  }
  return cards;
}

/** RFC 4180 rows: commas, quotes doubled inside quotes, line breaks inside quotes. */
export function csvRows(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let quoted = false;
  const s = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i += 1; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i += 1; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

function fromCsv(text: string, host: string): Array<{ name: string; handles: string[] }> {
  const [header, ...rows] = csvRows(text);
  if (!header) return [];
  const cols = header.map((h) => h.trim().toLowerCase());
  const nameAt = ['name', 'display name', 'full name', 'ad', 'ad soyad'].map((n) => cols.indexOf(n)).find((i) => i >= 0) ?? -1;
  const first = cols.indexOf('first name'); const last = cols.indexOf('last name');
  const bridgeAt = cols.findIndex((c) => c === 'bridge' || c === 'bridge username');
  return rows.map((r) => {
    const name = (nameAt >= 0 ? r[nameAt] : [r[first] ?? '', r[last] ?? ''].join(' ')) ?? '';
    const handles = handlesIn(` ${r.join(' ')}`, host);
    const direct = bridgeAt >= 0 ? (r[bridgeAt] ?? '').trim().replace(/^@/, '') : '';
    if (USERNAME.test(direct)) handles.push(direct);
    return { name: name.trim(), handles };
  });
}

/** The people of this Bridge that a contacts file names, and how many contacts name none. */
export function readContacts(fileName: string, size: number, text: string, host: string, me = ''): ContactsRead | { refused: ContactsRefusal } {
  if (size > CONTACTS_FILE_MAX_BYTES) return { refused: 'too_large' };
  const isVcard = /\.vcf$|\.vcard$/i.test(fileName) || /^\uFEFF?BEGIN:VCARD/im.test(text);
  const isCsv = /\.csv$/i.test(fileName);
  if (!isVcard && !isCsv) return { refused: 'not_contacts' };
  const contacts = (isVcard ? fromVcards(text, host) : fromCsv(text, host)).slice(0, CONTACTS_MAX);
  if (!contacts.length) return { refused: 'not_contacts' };
  const seen = new Set<string>(); const found: FoundContact[] = []; let without = 0;
  for (const c of contacts) {
    const users = c.handles.filter((h) => USERNAME.test(h));
    if (!users.length) { without += 1; continue; }
    for (const username of users) {
      const key = username.toLowerCase();
      if (seen.has(key) || key === me.toLowerCase()) continue;
      seen.add(key);
      found.push({ name: c.name.slice(0, 100) || username, username });
    }
  }
  return { found, without };
}
