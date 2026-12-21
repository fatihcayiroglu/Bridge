// client/tests/activity-host-scheduled-start.test.ts
//
// X-P10-C — starting the activity an event was scheduled for (server migration 105).
// The events panel opens the event's voice channel and hands the host a request through
// BridgeRegistry('requestScheduledActivity'). The host may start the activity only when:
//   · the activity is one this host can mount (chess, draw-together; watch-together is not mounted),
//   · the user is in that very voice channel and connected (launcher conditions: voice channel + rtc.isInVoice()),
//   · the server reports no running session there (activity:list_result null) — a running session is joined instead,
//   · the request is still fresh (60 s) and the user has not moved to another channel meanwhile.
// It starts at most once per request.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/svelte';
import ActivityHostPanel from '../js/core/ActivityHostPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.js';
import { setLocale } from '../js/core/i18n/index.ts';

interface Channel { _id: string; name: string; type?: string }

let currentChannel: Channel | null = null;
let inVoice = false;
const rtc = { isInVoice: vi.fn(() => inVoice), currentChannelId: null as string | null };
const socketHandlers = new Map<string, (...args: unknown[]) => void>();
const socketEmit = vi.fn();
const socket = {
  emit: socketEmit,
  on: vi.fn((event: string, handler: (...args: unknown[]) => void) => { socketHandlers.set(event, handler); }),
  off: vi.fn((event: string) => { socketHandlers.delete(event); }),
};

const voice = (id = 'voice-1'): Channel => ({ _id: id, name: id, type: 'voice' });

function select(channel: Channel | null): Promise<void> {
  currentChannel = channel;
  return act(() => {
    document.dispatchEvent(new CustomEvent('bridge:channel-selected', { detail: { channelId: channel?._id ?? null } }));
  });
}
function joinVoice(channelId: string): Promise<void> {
  inVoice = true;
  return act(() => { document.dispatchEvent(new CustomEvent('bridge:voice-joined', { detail: { channelId } })); });
}
function serverPush(event: string, payload: unknown): Promise<void> {
  const handler = socketHandlers.get(event);
  if (!handler) throw new Error(`no ${event} subscription`);
  return act(() => { handler(payload); });
}
function request(channelId: unknown, activityId: unknown): boolean | undefined {
  return BridgeRegistry.call<boolean>('requestScheduledActivity', channelId, activityId);
}
const starts = () => socketEmit.mock.calls.filter(([event]) => event === 'activity:start');
const lists = () => socketEmit.mock.calls.filter(([event]) => event === 'activity:list');

beforeEach(async () => {
  currentChannel = null;
  inVoice = false;
  socketHandlers.clear();
  vi.clearAllMocks();
  await setLocale('tr');
  BridgeRegistry.register('getCurrentChannel', () => currentChannel);
  BridgeRegistry.register('getCurrentServer', () => ({ _id: 'server-1' }));
  BridgeRegistry.register('getMe', () => ({ _id: 'user-1', displayName: 'Ali' }));
  BridgeRegistry.register('rtc', rtc as never);
  BridgeRegistry.register('socket', socket as never);
});

afterEach(() => {
  cleanup();
  socketHandlers.clear();
  vi.restoreAllMocks();
});

describe('ActivityHostPanel — scheduled activity start (X-P10-C)', () => {
  it('registers the request entry point while mounted and removes it on unmount', async () => {
    const { unmount } = render(ActivityHostPanel);
    await act(() => {});
    expect(BridgeRegistry.has('requestScheduledActivity')).toBe(true);
    unmount();
    expect(BridgeRegistry.has('requestScheduledActivity')).toBe(false);
  });

  it('refuses activities this host cannot mount and malformed requests', async () => {
    currentChannel = voice(); inVoice = true;
    render(ActivityHostPanel);
    await act(() => {});
    socketEmit.mockClear();
    expect(request('voice-1', 'watch-together')).toBe(false);
    expect(request('voice-1', 'trivia')).toBe(false);
    expect(request('voice-1', 42)).toBe(false);
    expect(request('', 'chess')).toBe(false);
    expect(request(null, 'chess')).toBe(false);
    expect(socketEmit).not.toHaveBeenCalled();
    await serverPush('activity:list_result', null);
    expect(starts()).toHaveLength(0);
  });

  it('already in the voice channel: asks the server, then starts exactly once when nothing runs', async () => {
    currentChannel = voice(); inVoice = true;
    render(ActivityHostPanel);
    await act(() => {});
    socketEmit.mockClear();
    expect(request('voice-1', 'chess')).toBe(true);
    expect(lists()).toEqual([['activity:list', { channelId: 'voice-1' }]]);
    expect(starts()).toHaveLength(0);
    await serverPush('activity:list_result', null);
    expect(starts()).toEqual([['activity:start', { activityId: 'chess', channelId: 'voice-1', serverId: 'server-1' }]]);
    await serverPush('activity:list_result', null);
    expect(starts()).toHaveLength(1);
  });

  it('waits for the channel selection and voice join that the navigation triggers', async () => {
    currentChannel = { _id: 'text-1', name: 'genel', type: 'text' };
    render(ActivityHostPanel);
    await act(() => {});
    expect(request('voice-1', 'draw-together')).toBe(true);
    await serverPush('activity:list_result', null); // answer for the old channel: no start
    expect(starts()).toHaveLength(0);

    await select(voice());
    await serverPush('activity:list_result', null); // selected but not yet connected to voice
    expect(starts()).toHaveLength(0);

    socketEmit.mockClear();
    await joinVoice('voice-1');
    expect(lists()).toEqual([['activity:list', { channelId: 'voice-1' }]]);
    await serverPush('activity:list_result', null);
    expect(starts()).toEqual([['activity:start', { activityId: 'draw-together', channelId: 'voice-1', serverId: 'server-1' }]]);
  });

  it('starts on the replacement socket after socket-ready without a reconnect signal', async () => {
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    const replacementHandlers = new Map<string, (...args: unknown[]) => void>();
    const replacement = {
      emit: vi.fn(),
      on: (event: string, handler: (...args: unknown[]) => void) => { replacementHandlers.set(event, handler); },
      off: (event: string) => { replacementHandlers.delete(event); },
    };
    BridgeRegistry.register('socket', replacement as never);
    await act(() => { document.dispatchEvent(new CustomEvent('bridge:socket-ready')); });
    expect(replacementHandlers.has('activity:list_result')).toBe(true);
    expect(socketHandlers.has('activity:list_result')).toBe(false);

    await select(voice());
    expect(request('voice-1', 'chess')).toBe(true);
    await joinVoice('voice-1');
    const listCount = replacement.emit.mock.calls.filter(([event]) => event === 'activity:list').length;
    await act(() => { document.dispatchEvent(new CustomEvent('bridge:socket-ready')); });
    expect(replacement.emit.mock.calls.filter(([event]) => event === 'activity:list')).toHaveLength(listCount);
    await act(() => { replacementHandlers.get('activity:list_result')?.(null); });
    await act(() => { replacementHandlers.get('activity:list_result')?.(null); });
    expect(replacement.emit.mock.calls.filter(([event]) => event === 'activity:start')).toEqual([
      ['activity:start', { activityId: 'chess', channelId: 'voice-1', serverId: 'server-1' }],
    ]);
    await act(() => { replacementHandlers.get('activity:started')?.({ activityId: 'chess', channelId: 'voice-1', sessionId: 'new-session' }); });
    expect(container.querySelector('[data-activity-host="chess"] iframe')).toBeTruthy();
  });

  it('joins a session that is already running instead of starting another', async () => {
    currentChannel = voice(); inVoice = true;
    const { container } = render(ActivityHostPanel);
    await act(() => {});
    request('voice-1', 'draw-together');
    await serverPush('activity:list_result', {
      activityId: 'chess', channelId: 'voice-1', serverId: 'server-1', hostUserId: 'user-2', participants: ['user-2'], sessionId: 'sess-1',
    });
    expect(container.querySelector('[data-activity-host="chess"]')).toBeTruthy();
    expect(starts()).toHaveLength(0);
    await serverPush('activity:ended', { channelId: 'voice-1' });
    await serverPush('activity:list_result', null);
    expect(starts()).toHaveLength(0);
  });

  it('a session started by someone else while waiting consumes the request', async () => {
    currentChannel = voice(); inVoice = true;
    render(ActivityHostPanel);
    await act(() => {});
    request('voice-1', 'chess');
    await serverPush('activity:started', {
      activityId: 'chess', channelId: 'voice-1', serverId: 'server-1', hostUserId: 'user-2', participants: ['user-2'], sessionId: 'sess-2',
    });
    await serverPush('activity:ended', { channelId: 'voice-1' });
    await serverPush('activity:list_result', null);
    expect(starts()).toHaveLength(0);
  });

  it('moving to another channel before the start cancels the request', async () => {
    currentChannel = { _id: 'text-1', name: 'genel', type: 'text' };
    render(ActivityHostPanel);
    await act(() => {});
    request('voice-1', 'chess');
    await select(voice());          // the navigation itself
    await select(voice('voice-2')); // the user moves on
    await select(voice());          // and comes back later
    await joinVoice('voice-1');
    await serverPush('activity:list_result', null);
    expect(starts()).toHaveLength(0);
  });

  it('a request older than 60 seconds is dropped', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    currentChannel = voice();
    render(ActivityHostPanel);
    await act(() => {});
    request('voice-1', 'chess');
    now += 60_001;
    await joinVoice('voice-1');
    await serverPush('activity:list_result', null);
    expect(starts()).toHaveLength(0);
  });

  it('a request within 60 seconds still starts', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    currentChannel = voice();
    render(ActivityHostPanel);
    await act(() => {});
    request('voice-1', 'chess');
    now += 59_000;
    await joinVoice('voice-1');
    await serverPush('activity:list_result', null);
    expect(starts()).toHaveLength(1);
  });

  it('an active local session consumes the request without starting', async () => {
    currentChannel = voice(); inVoice = true;
    render(ActivityHostPanel);
    await act(() => {});
    await serverPush('activity:started', {
      activityId: 'draw-together', channelId: 'voice-1', serverId: 'server-1', hostUserId: 'user-1', participants: ['user-1'], sessionId: 'sess-3',
    });
    socketEmit.mockClear();
    expect(request('voice-1', 'chess')).toBe(true);
    expect(socketEmit).not.toHaveBeenCalled();
    await serverPush('activity:ended', { channelId: 'voice-1' });
    await serverPush('activity:list_result', null);
    expect(starts()).toHaveLength(0);
  });

  it('a newer request replaces an older one', async () => {
    currentChannel = voice('voice-2'); inVoice = true;
    render(ActivityHostPanel);
    await act(() => {});
    request('voice-1', 'chess');
    request('voice-2', 'draw-together');
    await serverPush('activity:list_result', null);
    expect(starts()).toEqual([['activity:start', { activityId: 'draw-together', channelId: 'voice-2', serverId: 'server-1' }]]);
  });
});
