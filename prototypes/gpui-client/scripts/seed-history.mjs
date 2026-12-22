// Seed a fresh text channel with `count` messages ("seed 000" … oldest first) through the REAL
// Socket.IO send path, for the GPUI window's history-paging check (prevCursor).
// Production anti-spam limits stay at their defaults (5 messages / 4 s per user): three seed
// accounts send round-robin and every send waits for its private `message:ack`.
//
//   import { seedHistory } from '<native>/prototypes/gpui-client/scripts/seed-history.mjs';
//   const { channelId, name } = await seedHistory(candidate, base, owner, serverId, 60);
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export async function seedHistory(candidate, base, owner, serverId, count = 60, name = 'native-history') {
  const { mutate, register, connectSocket, nextEvent } = await import(
    pathToFileURL(join(candidate, 'scripts/multinode/lib/client.mjs')));
  const channel = await mutate(base, 'POST', `/api/servers/${serverId}/channels`, owner.token, { name, type: 'text' });
  if (channel.status >= 300) throw new Error(`seed channel ${channel.status}`);
  const channelId = channel.body._id ?? channel.body.id;
  const invite = await mutate(base, 'POST', '/api/servers/invites', owner.token, { serverId });
  if (invite.status >= 300) throw new Error(`seed invite ${invite.status}`);
  const sockets = [];
  try {
    for (let i = 0; i < 3; i++) {
      const seeder = await register(base, `gpui_seed${i}`);
      const used = await mutate(base, 'POST', `/api/servers/invites/${invite.body.code}/use`, seeder.token, {});
      if (used.status >= 300) throw new Error(`seed invite use ${used.status}`);
      sockets.push(await connectSocket(base, seeder.token));
    }
    for (let n = 0; n < count; n++) {
      const socket = sockets[n % sockets.length];
      const ackId = `seed-${randomBytes(8).toString('hex')}`;
      const acked = nextEvent(socket, 'message:ack', (p) => p?.ackId === ackId, 10_000);
      const refused = nextEvent(socket, 'error:spam', (p) => p?.ackId === ackId, 10_000);
      socket.emit('message:send', { channelId, serverId, content: `seed ${String(n).padStart(3, '0')}`, ackId });
      const result = await Promise.race([acked, refused.then((p) => (p ? { refused: p } : null))]);
      if (!result || result.refused) throw new Error(`seed ${n} not acknowledged: ${JSON.stringify(result)}`);
      await new Promise((r) => setTimeout(r, 300)); // ≈1 msg / 0.9 s per seeder, under 5 / 4 s
    }
  } finally {
    for (const s of sockets) s.close();
  }
  return { channelId, name, count };
}
