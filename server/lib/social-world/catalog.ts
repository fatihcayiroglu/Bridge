// COPY of client/staging/bridge-core/activities/catalog.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Bridge Activities v2 — proposed P8 catalog, not production availability.
 * These are scoped feature definitions, not claims that a game is shipped.
 * Production activity:start still uses its existing five-ID allowlist.
 */
export type MiniGameId =
  | 'mini-golf' | 'eight-ball-pool' | 'tower-chaos' | 'mini-kart-racing'
  | 'parkour-party' | 'mini-football' | 'hide-and-seek' | 'dodgeball-arena'
  | 'escape-room' | 'last-one-standing';

export interface GameCatalogEntry {
  readonly id: MiniGameId;
  readonly title: string;
  readonly minPlayers: number;
  readonly maxPlayers: number;
  readonly renderer: '3d';
  /**
   * 'lab-playable': a server-authoritative rules engine, 3D scene and loopback
   * multiplayer lab exist (games/*.ts). This is NOT a production release.
   */
  readonly stage: 'planned' | 'staged-core' | 'lab-playable';
}

const GAME_DEFINITIONS: GameCatalogEntry[] = [
  { id: 'mini-golf', title: 'Mini Golf 3D', minPlayers: 2, maxPlayers: 8, renderer: '3d', stage: 'lab-playable' },
  { id: 'eight-ball-pool', title: '8-Ball Pool 3D', minPlayers: 2, maxPlayers: 2, renderer: '3d', stage: 'lab-playable' },
  { id: 'tower-chaos', title: 'Tower Chaos 3D', minPlayers: 2, maxPlayers: 8, renderer: '3d', stage: 'lab-playable' },
  { id: 'mini-kart-racing', title: 'Mini Kart Racing', minPlayers: 2, maxPlayers: 8, renderer: '3d', stage: 'lab-playable' },
  { id: 'parkour-party', title: 'Parkour Party', minPlayers: 2, maxPlayers: 12, renderer: '3d', stage: 'lab-playable' },
  { id: 'mini-football', title: 'Mini Football', minPlayers: 2, maxPlayers: 10, renderer: '3d', stage: 'lab-playable' },
  { id: 'hide-and-seek', title: 'Hide & Seek 3D', minPlayers: 3, maxPlayers: 12, renderer: '3d', stage: 'lab-playable' },
  { id: 'dodgeball-arena', title: 'Dodgeball Arena', minPlayers: 2, maxPlayers: 12, renderer: '3d', stage: 'lab-playable' },
  { id: 'escape-room', title: 'Escape Room 3D', minPlayers: 2, maxPlayers: 6, renderer: '3d', stage: 'lab-playable' },
  { id: 'last-one-standing', title: 'Last One Standing', minPlayers: 2, maxPlayers: 16, renderer: '3d', stage: 'lab-playable' },
];

export const MINI_GAMES: readonly GameCatalogEntry[] = Object.freeze(
  GAME_DEFINITIONS.map(entry => Object.freeze(entry)),
);

/** Separate avatar-based shared space, not an eleventh mini-game. */
export const SOCIAL_ROOM = Object.freeze({
  id: 'social-room', title: 'Bridge 3D Social Room', maxOccupants: 16,
  stage: 'staged-core' as const, renderer: '3d' as const,
});

export function getMiniGame(id: string): GameCatalogEntry | undefined {
  return MINI_GAMES.find(entry => entry.id === id);
}

/** Explicitly false until the P7->P8 acceptance gate and real e2e tests pass. */
export const ACTIVITIES_V2_PRODUCTION_ENABLED = false as const;
