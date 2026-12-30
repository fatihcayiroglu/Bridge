// server/lib/dashboards.ts — dashboards a community's managers put together (D10-20-07).
//
// A dashboard is a name and a list of tiles. A tile names one thing that is shown and how; what it shows is read when
// it is looked at, with the rights of whoever looks (routes/stats.ts, routes/channelPages.ts): a dashboard holds no
// figures and no words of anybody but its note tiles, and nobody sees through it what they could not see without it.

export const DASHBOARDS_MAX = 10;
export const TILES_MAX = 24;
export const NAME_MAX = 60;
export const NOTE_MAX = 500;
export const TOP_MAX = 10;
export const DAYS = [7, 30, 90] as const;

/** What a tile can show: the figures of the community (stats), a channel's tasks, and a note. */
export const TILE_KINDS = ['members', 'active', 'messages', 'channels', 'growth', 'activity', 'retention', 'tasks', 'note'] as const;
export type TileKind = (typeof TILE_KINDS)[number];
export interface Tile { id: string; kind: TileKind; days?: (typeof DAYS)[number]; top?: number; channelId?: string; text?: string }

const ID = /^[a-z0-9]{1,12}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The name of a dashboard, trimmed; null when it cannot be one. */
export function nameOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  return name && name.length <= NAME_MAX && !CONTROL.test(name) && !name.includes('\n') ? name : null;
}

/** One tile, checked: only what its kind takes. */
export function tileOf(raw: unknown): Tile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || !ID.test(o.id) || !(TILE_KINDS as readonly string[]).includes(String(o.kind))) return null;
  const kind = o.kind as TileKind;
  const tile: Tile = { id: o.id, kind };
  if (kind === 'growth') {
    if (!(DAYS as readonly unknown[]).includes(o.days ?? 30)) return null;
    tile.days = (o.days ?? 30) as Tile['days'];
  }
  if (kind === 'channels') {
    const top = o.top ?? 5;
    if (!Number.isInteger(top) || (top as number) < 1 || (top as number) > TOP_MAX) return null;
    tile.top = top as number;
  }
  if (kind === 'tasks') {
    if (typeof o.channelId !== 'string' || !o.channelId || o.channelId.length > 64) return null;
    tile.channelId = o.channelId;
  }
  if (kind === 'note') {
    if (typeof o.text !== 'string' || o.text.length > NOTE_MAX || CONTROL.test(o.text)) return null;
    tile.text = o.text;
  }
  return tile;
}

/** The tiles of a dashboard, in order, each once; null when any of them cannot be one. */
export function tilesOf(raw: unknown): Tile[] | null {
  if (!Array.isArray(raw) || raw.length > TILES_MAX) return null;
  const tiles: Tile[] = [];
  const seen = new Set<string>();
  for (const one of raw) {
    const tile = tileOf(one);
    if (!tile || seen.has(tile.id)) return null;
    seen.add(tile.id);
    tiles.push(tile);
  }
  return tiles;
}

/** The channels the tiles name, to be checked as channels of the community. */
export const channelsOf = (tiles: Tile[]): string[] => [...new Set(tiles.flatMap((t) => (t.channelId ? [t.channelId] : [])))];
