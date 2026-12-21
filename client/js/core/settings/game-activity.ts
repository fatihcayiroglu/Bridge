// client/js/core/settings/game-activity.ts — X-P8-D helpers for the game activity control.

/** The server wants a stable id (a–z, 0–9, . _ -, 3–64 chars); the typed name stays as the visible text. */
export function gameIdFor(name: string): string {
  const slug = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '').slice(0, 64);
  return /^[a-z0-9][a-z0-9._-]{2,63}$/.test(slug) ? slug : 'custom-game';
}
