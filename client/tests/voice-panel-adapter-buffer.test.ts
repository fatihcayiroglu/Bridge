// The RTC engine hands remote peers and streams to the voice panel through the
// registry. When the panel had not registered yet (it mounts with the voice
// stage, in parallel with the media join), the call was dropped: the listener
// had the consumer but no <audio> element, so that participant stayed silent
// (measured in the voice-media browser suite, 1 December 2026). The adapter now
// holds those calls and hands them over when the panel registers.
import { describe, it, expect, beforeEach, vi } from 'vitest';

const registry = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock('../js/core/bridge-registry.ts', () => ({
  BridgeRegistry: {
    get: (name: string) => registry.get(name) ?? null,
    register: (name: string, fn: (...args: unknown[]) => unknown) => { registry.set(name, fn); },
  },
}));
vi.mock('../js/core/utils.ts', () => ({ toast: vi.fn() }));

import { voicePanelAdapter, flushVoicePanelBuffer, clearVoicePanelBuffer } from '../js/core/voice-panel-adapter.ts';

const stream = (state: 'live' | 'ended' = 'live') =>
  ({ id: `s-${state}`, getTracks: () => [{ readyState: state }] }) as unknown as MediaStream;

function registerPanel() {
  const calls: Array<[string, ...unknown[]]> = [];
  for (const name of ['renderVoicePeer', 'removeVoicePeer', 'attachRemoteStream', 'updatePeerState', 'updatePeerSpeaking', 'sfuHandleNewProducer']) {
    registry.set(`voicePanel:${name}`, (...args: unknown[]) => { calls.push([name, ...args]); });
  }
  return calls;
}

beforeEach(() => {
  registry.clear();
  clearVoicePanelBuffer();
});

describe('voice panel adapter before the panel registers', () => {
  it('hands peers, streams and states to the panel in order once it registers', () => {
    const live = stream();
    voicePanelAdapter.renderVoicePeer({ socketId: 'a' }, false);
    voicePanelAdapter.attachRemoteStream('a', live, 'audio');
    voicePanelAdapter.updatePeerState('a', { muted: true });
    voicePanelAdapter.sfuHandleNewProducer('a', 'user-a', live, 'video');

    const calls = registerPanel();
    flushVoicePanelBuffer();
    expect(calls).toEqual([
      ['renderVoicePeer', { socketId: 'a' }, false],
      ['attachRemoteStream', 'a', live, 'audio'],
      ['updatePeerState', 'a', { muted: true }],
      ['sfuHandleNewProducer', 'a', 'user-a', live, 'video'],
    ]);
    flushVoicePanelBuffer();
    expect(calls).toHaveLength(4);
  });

  it('drops what belongs to a peer that left, and streams that already ended', () => {
    voicePanelAdapter.attachRemoteStream('gone', stream(), 'audio');
    voicePanelAdapter.removeVoicePeer('gone');
    voicePanelAdapter.attachRemoteStream('stale', stream('ended'), 'audio');
    voicePanelAdapter.attachRemoteStream('kept', stream(), 'audio');

    const calls = registerPanel();
    flushVoicePanelBuffer();
    expect(calls.map(c => c[1])).toEqual(['kept']);
  });

  it('is bounded, and cleared when the call ends', () => {
    for (let i = 0; i < 500; i++) voicePanelAdapter.updatePeerSpeaking?.(`p${i}`, true);
    const calls = registerPanel();
    flushVoicePanelBuffer();
    expect(calls.length).toBeLessThanOrEqual(256);
    expect(calls.at(-1)).toEqual(['updatePeerSpeaking', 'p499', true]);

    registry.clear();
    voicePanelAdapter.attachRemoteStream('old-call', stream(), 'audio');
    clearVoicePanelBuffer();
    const later = registerPanel();
    flushVoicePanelBuffer();
    expect(later).toEqual([]);
  });

  it('a registered panel is called directly', () => {
    const calls = registerPanel();
    voicePanelAdapter.attachRemoteStream('direct', stream(), 'audio');
    expect(calls).toEqual([['attachRemoteStream', 'direct', expect.anything(), 'audio']]);
  });
});
