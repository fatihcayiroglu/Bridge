// The words for each refusal of a world room (D10-09-03): one for every code the server or the editor gives, and a
// plain one for anything else, so that a person is never shown a code.
import { beforeAll, describe, expect, it } from 'vitest';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';
import { refusalText } from '../js/core/world-room/world-room.ts';

describe('world room refusals', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);

  it('says each refusal in words, and anything else as a failure to keep the room', () => {
    const said = {
      OUTSIDE: 'Keep things at least two metres inside the square.',
      ON_SPAWN: 'This is where people appear; choose another place.',
      OVERLAP: 'This stands on a fixed prop or on another thing.',
      SHUTS_IN: 'These things would shut a place in; leave a way through.',
      TOO_MANY: 'A room holds at most 24 things.',
      CHANGED: 'Someone changed the room meanwhile; this is the room as it is now.',
      WORLD_OFF: 'The world is off on this server.',
      FORBIDDEN: 'Only someone who may manage the channel can change its room.',
    };
    for (const [code, words] of Object.entries(said)) expect(refusalText(code)).toBe(words);
    for (const other of ['SOMETHING_NEW', undefined, 42]) expect(refusalText(other)).toBe('The room could not be kept. Try again.');
    expect(new Set(Object.keys(said).map(refusalText)).size).toBe(Object.keys(said).length);
  });
});

describe('a room as the server sent it', () => {
  it('reads what is a room and leaves out what is not one', async () => {
    const { roomOf, problemOf } = await import('../js/core/world-room/world-room.ts');
    expect(roomOf({})).toEqual({ theme: 'classic', items: [], version: 0 });
    expect(roomOf({ theme: 'nowhere', items: 'many', version: '3' })).toEqual({ theme: 'classic', items: [], version: 0 });
    const room = roomOf({ theme: 'winter', version: 4, items: [null, { kind: 'rug', x: 1, z: 2, turned: true }, { kind: 'rocket', x: 0, z: 0 }, { kind: 'rug', x: '1', z: 2 }] });
    expect(room).toEqual({ theme: 'winter', version: 4, items: [{ kind: 'rug', x: 1, z: 2, turned: true }] });
    expect(problemOf(room.items, 5)).toBeNull();
  });
});

