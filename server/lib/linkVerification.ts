// server/lib/linkVerification.ts — verified links on a profile (D10-22-11, D10-22-12).
//
// A person shows that a web page is theirs by linking back from it to their Bridge profile with rel="me" (the
// IndieWeb and Mastodon way), or by putting their own verification code in it: <meta name="bridge-verification"
// content="…">. Bridge reads the page once, through the outbound guard (no private addresses, redirects checked, a
// time limit and at most 256 KiB), and keeps only the address and when it was verified. Verified links are shown on
// the profile and on the federated actor (ActivityPub `attachment`, PropertyValue), which other servers understand.
//
// This says that the person controls the page. It does not say who they are: verifying a legal identity would need a
// paid provider and the owner's decision, and is not done.

import { createHmac } from 'node:crypto';
import { fetchT } from './fetch';

const READ_MAX = 256 * 1024;

export class LinkVerificationError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code); }
}

export { VERIFIED_MAX, storedLinks, actorAttachments, type VerifiedLink } from './verifiedLinks';

/** The person's own code: the same every time, different for every account and every installation. */
export function verificationCode(userId: string, secret = process.env.JWT_SECRET ?? ''): string {
  return createHmac('sha256', `bridge-link-verification:${secret}`).update(userId).digest('base64url').slice(0, 24);
}

const instanceUrl = (): string => (process.env.INSTANCE_URL || `http://localhost:${process.env.PORT || 3001}`).replace(/\/+$/, '');

/** The person's profile page, which a page links back to. */
export function profileUrl(username: string, instance = instanceUrl()): string {
  return `${instance}/profile/${encodeURIComponent(username)}`;
}

/** The addresses a page may link back to: the profile page, or the federated actor (as Mastodon profiles do). */
export function profileAddresses(username: string, instance = instanceUrl()): string[] {
  return [profileUrl(username, instance), `${instance}/api/federation/users/${encodeURIComponent(username)}`];
}

/** An address that may be verified: http(s), no name or password in it, no fragment. */
export function normalizeLink(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 2000) throw new LinkVerificationError('INVALID_LINK');
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new LinkVerificationError('INVALID_LINK'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new LinkVerificationError('INVALID_LINK');
  url.hash = '';
  return url.toString();
}

const attr = (tag: string, name: string): string | null => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
};
const sameProfile = (href: string, profile: string, base: string): boolean => {
  try {
    const a = new URL(href, base); const b = new URL(profile);
    return a.host.toLowerCase() === b.host.toLowerCase() && a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '');
  } catch { return false; }
};

/** Whether the page links back with rel="me" or carries the person's code. */
export function pageVouches(html: string, pageUrl: string, profiles: string[], code: string): boolean {
  for (const tag of html.match(/<(?:a|link)\b[^>]*>/gi) ?? []) {
    const rel = (attr(tag, 'rel') ?? '').toLowerCase().split(/\s+/);
    const href = attr(tag, 'href');
    if (rel.includes('me') && href && profiles.some((p) => sameProfile(href, p, pageUrl))) return true;
  }
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    if ((attr(tag, 'name') ?? '').toLowerCase() === 'bridge-verification' && attr(tag, 'content') === code) return true;
  }
  return false;
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    size += value.byteLength;
    chunks.push(value.byteLength > READ_MAX ? value.subarray(0, READ_MAX) : value);
    if (size >= READ_MAX) { await reader.cancel().catch(() => undefined); break; }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks).subarray(0, READ_MAX));
}

/** Reads the page and says whether it vouches for the person. Every failure to read is a reason, never a guess. */
export async function verifyLink(url: string, username: string, userId: string, fetcher: typeof fetchT = fetchT): Promise<void> {
  let res: Response;
  try {
    res = await fetcher(url, { timeoutMs: 5000, headers: { 'User-Agent': 'BridgeBot/1.0 (link verification)', Accept: 'text/html' } });
  } catch {
    throw new LinkVerificationError('LINK_UNREACHABLE', 422);
  }
  if (!res.ok) throw new LinkVerificationError('LINK_UNREACHABLE', 422);
  if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) throw new LinkVerificationError('LINK_NOT_HTML', 422);
  const html = await readCapped(res);
  if (!pageVouches(html, url, profileAddresses(username), verificationCode(userId))) throw new LinkVerificationError('LINK_NOT_VOUCHED', 422);
}
