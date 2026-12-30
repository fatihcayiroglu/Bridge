// server/lib/verifiedLinks.ts — the stored shape of verified links (D10-22-11/12), with no network code, so that the
// public profile and the federated actor can show them. Verifying a page is in lib/linkVerification.ts.

export const VERIFIED_MAX = 5;

export interface VerifiedLink { url: string; verifiedAt: number }

export function storedLinks(v: unknown): VerifiedLink[] {
  if (!Array.isArray(v)) return [];
  return v.filter((l): l is VerifiedLink => !!l && typeof l === 'object' && typeof (l as VerifiedLink).url === 'string'
    && Number.isSafeInteger((l as VerifiedLink).verifiedAt)).slice(0, VERIFIED_MAX);
}

/** ActivityPub `attachment` entries for the verified links (PropertyValue, as Mastodon reads them). */
export function actorAttachments(links: VerifiedLink[]): Array<Record<string, string>> {
  return links.map((l) => {
    const host = new URL(l.url).host;
    const safe = l.url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    return { type: 'PropertyValue', name: host, value: `<a href="${safe}" rel="me nofollow noopener noreferrer" target="_blank">${host.replace(/</g, '&lt;')}</a>` };
  });
}
