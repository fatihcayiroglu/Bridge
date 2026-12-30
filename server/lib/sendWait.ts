// server/lib/sendWait.ts
import type { Response } from 'express';

/** A refusal with the time it lasts, in the header (RFC 9110) and in the body, which pages of other origins can read too. */
export function sendWait(res: Response, seconds: number, body: Record<string, unknown>): Response {
  const retryAfter = Math.max(1, Math.ceil(seconds));
  res.setHeader('Retry-After', String(retryAfter));
  return res.status(429).json({ ...body, retryAfter });
}
