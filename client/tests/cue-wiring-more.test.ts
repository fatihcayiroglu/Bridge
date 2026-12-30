// What tests/cues.test.ts leaves out of client/js/core/cues/cue-wiring.ts: group messages, messages in a channel,
// replies in a thread and the voice channel being left each give their cue, a person known only by `id` is still
// themselves, and the app's own start and stop of the cues, with the sample in the settings.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CueWiring, startCues, stopCues } from '../js/core/cues/cue-wiring.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';

type Handler = (p: unknown) => void;
let handlers: Map<string, Handler>;
let player: { cue: ReturnType<typeof vi.fn>; startRing: ReturnType<typeof vi.fn>; stopRing: ReturnType<typeof vi.fn>; unlock: ReturnType<typeof vi.fn>; sample: ReturnType<typeof vi.fn> };
let wiring: CueWiring;

beforeEach(() => {
  handlers = new Map();
  BridgeRegistry.register('socket', { on: (e: string, h: Handler) => handlers.set(e, h), off: (e: string) => handlers.delete(e) } as never);
  player = { cue: vi.fn(() => ({})), startRing: vi.fn(), stopRing: vi.fn(), unlock: vi.fn(), sample: vi.fn() };
  wiring = new CueWiring(player as never, document);
  wiring.start();
});
afterEach(() => {
  wiring.stop();
  stopCues();
  for (const k of ['socket', 'getMe', 'getCurrentChannel', 'groupDmPanel:getCurrentGroup', 'getOpenDmId', 'cueSample']) BridgeRegistry.unregister(k);
});

describe('more cues', () => {
  it('a group message is seen only in the group open now; a message from oneself, known by id, gives none', () => {
    BridgeRegistry.register('getMe', () => ({ id: 'me' }));
    handlers.get('gdm:message')!({ senderId: 'me', groupId: 'g1' });
    expect(player.cue).not.toHaveBeenCalled();
    handlers.get('gdm:message')!({ senderId: 'u2', groupId: 'g1', username: 'ann' });
    expect(player.cue).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'message', from: 'u2', who: 'ann', seen: false }), expect.any(String));
    BridgeRegistry.register('groupDmPanel:getCurrentGroup', () => ({ _id: 'g1' }));
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    handlers.get('gdm:message')!({ authorId: 'u2', groupId: 'g1' });
    expect(player.cue.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ seen: true }));
    BridgeRegistry.register('groupDmPanel:getCurrentGroup', () => null);
    handlers.get('gdm:message')!({ authorId: 'u2', groupId: 'g1' });
    expect(player.cue.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ seen: false }));
  });

  it('a message in a channel is seen only in that channel; with no channel open, or no one known, it still sounds', () => {
    handlers.get('message:new')!({ userId: 'u2', channelId: 'c1', displayName: '  ' });
    expect(player.cue).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'message', inChannel: true, seen: false }), expect.any(String));
    BridgeRegistry.register('getCurrentChannel', () => null);
    handlers.get('message:new')!({ userId: 'u2' });
    expect(player.cue.mock.calls.at(-1)![0].seen).toBe(false);
    handlers.get('message:new')!({});
    expect(player.cue).toHaveBeenCalledTimes(2);
  });

  it('a reply in a thread is a mention; with nobody named it is from somebody', () => {
    handlers.get('notification:thread_reply')!({ channelId: 'c1' });
    expect(player.cue).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'mention', from: undefined }), expect.any(String));
    BridgeRegistry.register('getCurrentChannel', () => ({ _id: 'c1' }));
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    handlers.get('notification:reply')!({ channelId: 'c1', fromUser: 'Ann', fromUserId: 'u2' });
    expect(player.cue.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ from: 'u2', who: 'Ann', seen: true }));
  });

  it('leaving the voice channel gives its cue', () => {
    document.dispatchEvent(new Event('bridge:voice-left'));
    expect(player.cue).toHaveBeenLastCalledWith({ kind: 'voiceLeave' }, expect.any(String));
  });
});

describe('the cues of the app', () => {
  it('start once, give the settings a sample to play, and stop', () => {
    const first = startCues();
    expect(startCues()).toBe(first);
    const sample = vi.spyOn(first.player, 'sample').mockImplementation(() => undefined);
    BridgeRegistry.call('cueSample', 'message', 50);
    expect(sample).toHaveBeenCalledWith('message', 50);
    stopCues();
    stopCues();
    expect(startCues()).not.toBe(first);
  });
});
