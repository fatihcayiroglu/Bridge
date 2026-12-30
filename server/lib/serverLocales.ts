// server/lib/serverLocales.ts — the languages the server writes in. Needs no database, so mails can use it too.

export const SERVER_LOCALES = ['tr', 'en', 'es', 'ru', 'ja', 'ko', 'zh', 'pt', 'de', 'fr'] as const;
export type ServerLocale = typeof SERVER_LOCALES[number];
export const DEFAULT_SERVER_LOCALE: ServerLocale = 'tr';

/** A stored value becomes a supported locale, or the default. Never throws. */
export function normalizeServerLocale(value: unknown): ServerLocale {
  if (typeof value !== 'string') return DEFAULT_SERVER_LOCALE;
  // `split(…, 1).join('')`: always a string (the first segment) without an index access that the
  // strict profile types as possibly undefined, and without an unreachable fallback branch.
  const base = value.trim().toLowerCase().split(/[-_]/, 1).join('');
  return (SERVER_LOCALES as readonly string[]).includes(base) ? base as ServerLocale : DEFAULT_SERVER_LOCALE;
}
