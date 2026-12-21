import { golfGame, golfScene } from './golf.mjs';
import { poolGame, poolScene } from './pool.mjs';
import { towerGame, towerScene } from './tower.mjs';
import { kartGame, kartScene } from './kart.mjs';
import { parkourGame, parkourScene } from './parkour.mjs';
import { footballGame, footballScene } from './football.mjs';
import { hideSeekGame, hideSeekScene } from './hideseek.mjs';
import { dodgeballGame, dodgeScene } from './dodgeball.mjs';
import { escapeGame, escapeScene, nearestInteractable } from './escape.mjs';
import { lastOneGame, lastOneScene } from './lastone.mjs';
export const GAME_MODULES = Object.freeze([
    golfGame, poolGame, towerGame, kartGame, parkourGame, footballGame, hideSeekGame, dodgeballGame, escapeGame, lastOneGame,
]);
export const CONTROLS = Object.freeze({
    'mini-golf': 'aim', 'eight-ball-pool': 'aim', 'tower-chaos': 'drop', 'mini-kart-racing': 'stick', 'parkour-party': 'stick',
    'mini-football': 'stick', 'hide-and-seek': 'stick', 'dodgeball-arena': 'stick', 'escape-room': 'stick', 'last-one-standing': 'stick',
});
export const SCENES = Object.freeze({
    'mini-golf': (v) => golfScene(v),
    'eight-ball-pool': (v) => poolScene(v),
    'tower-chaos': (v) => towerScene(v),
    'mini-kart-racing': (v) => kartScene(v),
    'parkour-party': (v) => parkourScene(v),
    'mini-football': (v) => footballScene(v),
    'hide-and-seek': (v) => hideSeekScene(v),
    'dodgeball-arena': (v) => dodgeScene(v),
    'escape-room': (v) => escapeScene(v),
    'last-one-standing': (v) => lastOneScene(v),
});
export { nearestInteractable };
