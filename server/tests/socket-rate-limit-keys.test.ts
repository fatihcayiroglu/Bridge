// Every per-event socket rate limit must name an event a server handler actually listens to.
//
// `voice:signal` (RL_SOCK_SIGNAL_MAX/WIN) was listed in SOCKET_RL, but P2P signaling uses `webrtc:offer`,
// `webrtc:answer` and `webrtc:ice-candidate` (handlers/voice.ts); no handler or client emit uses `voice:signal`.
// The entry therefore limited nothing while code and P7 docs described it as the P2P signaling limit. P2P
// signaling is governed only by the general per-user `*` bucket. A dead key hides that, so this test fails on one.
import fs from 'fs';
import path from 'path';
import { SOCKET_RL } from '../socket/socketRateLimit';

function serverSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...serverSources(p));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

describe('socket rate-limit keys', () => {
  const root = path.resolve(__dirname, '..');
  const sources = [...serverSources(path.join(root, 'socket')), ...serverSources(path.join(root, 'app'))]
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n');

  const perEventKeys = Object.keys(SOCKET_RL).filter((k) => !k.includes('*'));

  it('has per-event keys to check (positive control)', () => {
    expect(perEventKeys).toEqual(expect.arrayContaining(['message:send', 'dm:send', 'channel:join']));
  });

  it.each(perEventKeys)('%s is handled by a server socket handler', (key) => {
    // draw-together and social-world register their events through helpers that call `socket.on`.
    const registered = [`.on('${key}'`, `onCanvasMutation('${key}'`, `onWorld('${key}'`].some((call) => sources.includes(call));
    expect(registered).toBe(true);
  });
});
