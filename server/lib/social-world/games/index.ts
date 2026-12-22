// COPY of client/staging/bridge-core/activities/games/index.ts: edit that file, then run tools/sync-server.mjs there.
/**
 * Bridge Activities V2 — registry of all ten mini-games.
 * The server imports GAME_MODULES; the browser imports SCENES to draw a view.
 */
import type { AnyGameModule } from './match';
import type { Scene } from './scene';
import { golfGame, golfScene, type GolfView } from './golf';
import { poolGame, poolScene, type PoolView } from './pool';
import { towerGame, towerScene, type TowerView } from './tower';
import { kartGame, kartScene, type KartView } from './kart';
import { parkourGame, parkourScene, type ParkourView } from './parkour';
import { footballGame, footballScene, type FootballView } from './football';
import { hideSeekGame, hideSeekScene, type HideSeekView } from './hideseek';
import { dodgeballGame, dodgeScene, type DodgeView } from './dodgeball';
import { escapeGame, escapeScene, nearestInteractable, type EscapeView } from './escape';
import { lastOneGame, lastOneScene, type LastOneView } from './lastone';

export const GAME_MODULES: readonly AnyGameModule[] = Object.freeze([
  golfGame, poolGame, towerGame, kartGame, parkourGame, footballGame, hideSeekGame, dodgeballGame, escapeGame, lastOneGame,
]);

/** How the browser should collect input for each game. */
export type ControlScheme = 'aim' | 'drop' | 'stick';
export const CONTROLS: Readonly<Record<string, ControlScheme>> = Object.freeze({
  'mini-golf': 'aim', 'eight-ball-pool': 'aim', 'tower-chaos': 'drop', 'mini-kart-racing': 'stick', 'parkour-party': 'stick',
  'mini-football': 'stick', 'hide-and-seek': 'stick', 'dodgeball-arena': 'stick', 'escape-room': 'stick', 'last-one-standing': 'stick',
});

export const SCENES: Readonly<Record<string, (view: unknown) => Scene>> = Object.freeze({
  'mini-golf': v => golfScene(v as GolfView),
  'eight-ball-pool': v => poolScene(v as PoolView),
  'tower-chaos': v => towerScene(v as TowerView),
  'mini-kart-racing': v => kartScene(v as KartView),
  'parkour-party': v => parkourScene(v as ParkourView),
  'mini-football': v => footballScene(v as FootballView),
  'hide-and-seek': v => hideSeekScene(v as HideSeekView),
  'dodgeball-arena': v => dodgeScene(v as DodgeView),
  'escape-room': v => escapeScene(v as EscapeView),
  'last-one-standing': v => lastOneScene(v as LastOneView),
});

export { nearestInteractable };
