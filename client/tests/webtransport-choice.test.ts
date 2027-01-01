// D10-05-02: a browser tries WebTransport first only where the server offers it and its door answered this browser
// in the last week, with no failure since; everything else stays on WebSocket.
import { describe, expect, it } from 'vitest';
import {
  FAILED_FOR_MS,
  MEMORY_KEY,
  REACHED_FOR_MS,
  doorUrl,
  learnWebTransport,
  noteConnectedTransport,
  socketTransports,
  type KeyValue,
} from '../js/core/webtransport-choice.ts';

const ORIGIN = 'https://bridge.example';
const URL_ = 'https://bridge.example/socket.io/?EIO=4&transport=webtransport';
const WEBSOCKET = { transports: ['websocket', 'polling'] };
const WT_FIRST = { transports: ['webtransport', 'websocket', 'polling'], tryAllTransports: true };

function store(): KeyValue & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

const offered = { protocolVersion: 1, transports: ['websocket', 'webtransport'] };

function door(answer: 'ready' | 'refused' | 'silent') {
  const opened: string[] = [];
  let closed = 0;
  const open = (url: string) => {
    opened.push(url);
    const ready = answer === 'ready' ? Promise.resolve() : answer === 'refused' ? Promise.reject(new Error('refused')) : new Promise(() => {});
    return { ready, close: () => void closed++ };
  };
  return { open, opened, closed: () => closed };
}

describe('webtransport choice', () => {
  it('connects over WebSocket until the door has answered', () => {
    expect(socketTransports(ORIGIN, store(), true)).toEqual(WEBSOCKET);
    expect(socketTransports(ORIGIN, null, true)).toEqual(WEBSOCKET);
  });

  it('tries WebTransport first once the door answered, and WebSocket after it', async () => {
    const s = store();
    const d = door('ready');
    expect(await learnWebTransport(ORIGIN, URL_, { fetchOffer: async () => offered, openTransport: d.open, store: s, now: () => 1_000 })).toBe('reached');
    expect(d.opened).toEqual([URL_]);
    expect(d.closed()).toBe(1);
    expect(socketTransports(ORIGIN, s, true, 2_000)).toEqual(WT_FIRST);
    expect(socketTransports('https://other.example', s, true, 2_000)).toEqual(WEBSOCKET);
    expect(socketTransports(ORIGIN, s, false, 2_000)).toEqual(WEBSOCKET);
    expect(socketTransports(ORIGIN, s, true, 1_000 + REACHED_FOR_MS + 1)).toEqual(WEBSOCKET);
  });

  it('never probes where the server does not offer it', async () => {
    const d = door('ready');
    for (const offer of [{ protocolVersion: 1, transports: ['websocket'] }, { transports: ['webtransport'] }, 'nonsense']) {
      expect(await learnWebTransport(ORIGIN, URL_, { fetchOffer: async () => offer, openTransport: d.open, store: store() })).toBe('off');
    }
    expect(await learnWebTransport(ORIGIN, URL_, { fetchOffer: () => Promise.reject(new Error('offline')), openTransport: d.open, store: store() })).toBe('off');
    expect(await learnWebTransport(ORIGIN, URL_, { fetchOffer: async () => offered, openTransport: null, store: store() })).toBe('off');
    expect(await learnWebTransport(ORIGIN, null, { fetchOffer: async () => offered, openTransport: d.open, store: store() })).toBe('off');
    expect(d.opened).toEqual([]);
  });

  it('after the door failed, refused or stayed silent, waits a day to ask again and for it to answer', async () => {
    for (const answer of ['refused', 'silent'] as const) {
      const s = store();
      await learnWebTransport(ORIGIN, URL_, { fetchOffer: async () => offered, openTransport: door('ready').open, store: s, now: () => 1_000 });
      const d = door(answer);
      expect(await learnWebTransport(ORIGIN, URL_, { fetchOffer: async () => offered, openTransport: d.open, store: s, now: () => 5_000, timeoutMs: 10 })).toBe('failed');
      expect(d.closed()).toBe(1);
      expect(socketTransports(ORIGIN, s, true, 6_000)).toEqual(WEBSOCKET);
      expect(socketTransports(ORIGIN, s, true, 5_000 + FAILED_FOR_MS)).toEqual(WEBSOCKET);
      const soon = door('ready');
      expect(await learnWebTransport(ORIGIN, URL_, { fetchOffer: async () => offered, openTransport: soon.open, store: s, now: () => 7_000 })).toBe('off');
      expect(soon.opened).toEqual([]);
      const later = 5_000 + FAILED_FOR_MS + 1;
      expect(await learnWebTransport(ORIGIN, URL_, { fetchOffer: async () => offered, openTransport: soon.open, store: s, now: () => later })).toBe('reached');
      expect(socketTransports(ORIGIN, s, true, later + 1)).toEqual(WT_FIRST);
    }
  });

  it('counts a connection that fell back to WebSocket as a failure, and one over WebTransport as reached', async () => {
    const s = store();
    await learnWebTransport(ORIGIN, URL_, { fetchOffer: async () => offered, openTransport: door('ready').open, store: s, now: () => 1_000 });
    noteConnectedTransport(ORIGIN, s, WT_FIRST, 'webtransport', 2_000);
    expect(socketTransports(ORIGIN, s, true, 3_000)).toEqual(WT_FIRST);
    noteConnectedTransport(ORIGIN, s, WT_FIRST, 'websocket', 4_000);
    expect(socketTransports(ORIGIN, s, true, 5_000)).toEqual(WEBSOCKET);
    const untouched = s.data.get(MEMORY_KEY);
    noteConnectedTransport(ORIGIN, s, WEBSOCKET, 'websocket', 6_000);
    expect(s.data.get(MEMORY_KEY)).toBe(untouched);
  });

  it('refuses a server that offers an older protocol than it offered before', async () => {
    const s = store();
    await learnWebTransport(ORIGIN, URL_, { fetchOffer: async () => offered, openTransport: door('ready').open, store: s, now: () => 1_000 });
    const memory = JSON.parse(s.data.get(MEMORY_KEY)!);
    memory[ORIGIN].pin = 2;
    s.setItem(MEMORY_KEY, JSON.stringify(memory));
    const d = door('ready');
    expect(await learnWebTransport(ORIGIN, URL_, { fetchOffer: async () => offered, openTransport: d.open, store: s, now: () => 2_000 })).toBe('off');
    expect(d.opened).toEqual([]);
  });

  it('survives a memory that is not its own', () => {
    const s = store();
    s.setItem(MEMORY_KEY, '[1,2');
    expect(socketTransports(ORIGIN, s, true)).toEqual(WEBSOCKET);
    s.setItem(MEMORY_KEY, '[]');
    expect(socketTransports(ORIGIN, s, true)).toEqual(WEBSOCKET);
  });

  it('knocks only over TLS, at the API\u2019s own origin', () => {
    expect(doorUrl('', 'https://bridge.example/app')).toBe(URL_);
    expect(doorUrl('https://api.bridge.example', 'https://localhost')).toBe('https://api.bridge.example/socket.io/?EIO=4&transport=webtransport');
    expect(doorUrl('', 'http://localhost:3000')).toBeNull();
  });
});
