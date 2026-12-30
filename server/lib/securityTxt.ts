// server/lib/securityTxt.ts — /.well-known/security.txt (RFC 9116; directive 44: vulnerability disclosure).
//
// The operator names how to reach them with SECURITY_CONTACT (comma separated mailto:, https: or tel: URIs) and may
// add SECURITY_ENCRYPTION (a key URL), SECURITY_POLICY and SECURITY_LANGUAGES. Without a contact the file still
// answers, with the project's private advisory page, so a hole in Bridge itself can always be reported; a hole in
// one server's set-up needs that server's own contact.
export const PROJECT_ADVISORIES = 'https://github.com/fatihcayiroglu/Bridge/security/advisories/new';
export const PROJECT_POLICY = 'https://github.com/fatihcayiroglu/Bridge/blob/main/SECURITY.md';
const VALID_DAYS = 180;
const URI = /^(?:mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+|tel:\+?[0-9-]+)$/;

export function parseContacts(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = list.filter((c) => !URI.test(c));
  if (bad.length) throw new Error(`SECURITY_CONTACT: not a mailto:, https: or tel: URI: ${bad.join(', ')}`);
  return list;
}

export function securityTxt(env: NodeJS.ProcessEnv = process.env, now = Date.now()): string {
  const contacts = parseContacts(env.SECURITY_CONTACT);
  const lines = [...(contacts.length ? contacts : [PROJECT_ADVISORIES]).map((c) => `Contact: ${c}`)];
  // The file says how long it may be trusted; it is built from live settings, so it is fresh for as long as they are.
  lines.push(`Expires: ${new Date(now + VALID_DAYS * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')}`);
  if (env.SECURITY_ENCRYPTION && /^https:\/\//.test(env.SECURITY_ENCRYPTION)) lines.push(`Encryption: ${env.SECURITY_ENCRYPTION}`);
  lines.push(`Policy: ${env.SECURITY_POLICY && /^https:\/\//.test(env.SECURITY_POLICY) ? env.SECURITY_POLICY : PROJECT_POLICY}`);
  lines.push(`Preferred-Languages: ${(env.SECURITY_LANGUAGES || 'en, tr').replace(/[^a-z, -]/gi, '')}`);
  const base = (env.INSTANCE_URL || '').replace(/\/+$/, '');
  if (/^https:\/\//.test(base)) lines.push(`Canonical: ${base}/.well-known/security.txt`);
  return `${lines.join('\n')}\n`;
}
