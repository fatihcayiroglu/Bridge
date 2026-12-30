// The person's yes to what an AI request would send (lib/aiConsent.ts, D10-13-05): a test that means to reach the
// provider first asks for the preview, then sends the same request again with its digest, as a client does after the
// person said yes.
import type request from 'supertest';

/** `?consent=` or `&consent=` for a URL, or nothing. */
export function withConsent(url: string, consent?: string): string {
  return consent ? `${url}${url.includes('?') ? '&' : '?'}consent=${consent}` : url;
}

/** The request once for its preview, and again with the yes to it; a request that shows no preview answers once. */
export async function withYes(make: (consent?: string) => request.Test): Promise<request.Response> {
  const first = await make();
  const digest = (first.body as { preview?: { digest?: unknown } } | undefined)?.preview?.digest;
  return typeof digest === 'string' ? make(digest) : first;
}
