// server/lib/social-world/avatar.ts
//
// What an avatar may look like. Only small indexes travel: every client draws them from its own fixed palettes and
// shapes (rust/bridge-game-core/src/avatar.rs), so nobody can upload an image or a model through an avatar.
// The limits are shared with the Rust client through rust/bridge-game-core/vectors/avatar.json.

export const APPEARANCE_LIMITS = Object.freeze({ skin: 8, hair: 6, hairColor: 8, top: 16, bottom: 16, hat: 6 });
export type Appearance = { -readonly [K in keyof typeof APPEARANCE_LIMITS]: number };

/** `none` ends an emote; walking ends it as well. */
export const EMOTES = Object.freeze(['none', 'wave', 'cheer', 'dance', 'sit'] as const);
export type Emote = (typeof EMOTES)[number];

const KEYS = Object.keys(APPEARANCE_LIMITS) as (keyof Appearance)[];

/** Exactly the known fields, each a whole number below its limit; otherwise null. */
export function parseAppearance(raw: unknown): Appearance | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== KEYS.length) return null;
  const out = {} as Appearance;
  for (const key of KEYS) {
    const n = Object.hasOwn(value, key) ? value[key] : undefined;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= APPEARANCE_LIMITS[key]) return null;
    out[key] = n;
  }
  return out;
}

export function parseEmote(raw: unknown): Emote | null {
  return EMOTES.find(emote => emote === raw) ?? null;
}
