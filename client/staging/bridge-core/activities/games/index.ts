/**
 * Bridge Activities V2 — registry of all ten mini-games.
 * The server imports GAME_MODULES; the browser imports SCENES to draw a view.
 */
import type { GameModule } from './match.ts';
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

export const GAME_MODULES: readonly GameModule<any, any>[] = Object.freeze([
  golfGame, poolGame, towerGame, kartGame, parkourGame, footballGame, hideSeekGame, dodgeballGame, escapeGame, lastOneGame,
]);

/** How the browser should collect input for each game. */
export type ControlScheme = 'aim' | 'drop' | 'stick';
export const CONTROLS: Readonly<Record<string, ControlScheme>> = Object.freeze({
  'mini-golf': 'aim', 'eight-ball-pool': 'aim', 'tower-chaos': 'drop', 'mini-kart-racing': 'stick', 'parkour-party': 'stick',
  'mini-football': 'stick', 'hide-and-seek': 'stick', 'dodgeball-arena': 'stick', 'escape-room': 'stick', 'last-one-standing': 'stick',
});

export const SCENES: Readonly<Record<string, (view: any) => Scene>> = Object.freeze({
  'mini-golf': (v: GolfView) => golfScene(v),
  'eight-ball-pool': (v: PoolView) => poolScene(v),
  'tower-chaos': (v: TowerView) => towerScene(v),
  'mini-kart-racing': (v: KartView) => kartScene(v),
  'parkour-party': (v: ParkourView) => parkourScene(v),
  'mini-football': (v: FootballView) => footballScene(v),
  'hide-and-seek': (v: HideSeekView) => hideSeekScene(v),
  'dodgeball-arena': (v: DodgeView) => dodgeScene(v),
  'escape-room': (v: EscapeView) => escapeScene(v),
  'last-one-standing': (v: LastOneView) => lastOneScene(v),
});

export { nearestInteractable };
