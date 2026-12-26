import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';

const REFRESH_COOKIE = 'bridge_refresh';
const REFRESH_COOKIE_PATH = '/api/refresh';
const COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Canonical browser refresh-session cookie owner.
 * Refresh tokens must not be exposed to browser JavaScript/localStorage.
 */
export function setRefreshCookie(res: Response, token: string, name = REFRESH_COOKIE): void {
  res.cookie(name, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
    maxAge: COOKIE_MAX_AGE_MS,
  });
}

export function clearRefreshCookie(res: Response, name = REFRESH_COOKIE): void {
  res.clearCookie(name, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
  });
}

/**
 * Where the session of an account waits while another one is used in the same browser (routes/accounts.ts). Each account has a
 * cookie of its own, as unreadable for scripts as the one in use; the name says nothing about whose it is to who sees only it.
 */
export const waitingCookie = (userId: string): string => `${REFRESH_COOKIE}_${createHash('sha256').update(userId).digest('hex').slice(0, 16)}`;
const WAITING = new RegExp(`^${REFRESH_COOKIE}_[0-9a-f]{16}$`);
const usable = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512;
export const tokenIn = (req: Request, name = REFRESH_COOKIE): string | null => {
  const value: unknown = req.cookies?.[name];
  return usable(value) ? value : null;
};
export const waitingCookies = (req: Request): string[] => Object.keys((req.cookies ?? {}) as object).filter((name) => WAITING.test(name) && tokenIn(req, name));

export const refreshCookiePath = REFRESH_COOKIE_PATH;
