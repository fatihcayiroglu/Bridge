/**
 * Bridge Activities V2 — registry of all ten mini-games.
 * The server imports GAME_MODULES; the browser imports SCENES to draw a view.
 */
import type { AnyGameModule } from './match.ts';
import type { Scene } from './scene.ts';
import { golfGame, golfScene, type GolfView } from './golf.ts';
import { poolGame, poolScene, type PoolView } from './pool.ts';
import { towerGame, towerScene, type TowerView } from './tower.ts';
import { kartGame, kartScene, type KartView } from './kart.ts';
import { parkourGame, parkourScene, type ParkourView } from './parkour.ts';
import { footballGame, footballScene, type FootballView } from './football.ts';
import { hideSeekGame, hideSeekScene, type HideSeekView } from './hideseek.ts';
import { dodgeballGame, dodgeScene, type DodgeView } from './dodgeball.ts';
import { escapeGame, escapeScene, nearestInteractable, type EscapeView } from './escape.ts';
import { lastOneGame, lastOneScene, type LastOneView } from './lastone.ts';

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
