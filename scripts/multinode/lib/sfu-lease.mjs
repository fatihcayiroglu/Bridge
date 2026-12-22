export const roomKey = channelId => `bridge:sfu:room:${channelId}`;

export function readRoomLease(cluster, channelId) {
  const raw = cluster.redisCli('GET', roomKey(channelId));
  if (!raw) return null;
  const knownNodes = cluster.nodeNames.map(node => `mn-${node}`);
  if (knownNodes.includes(raw)) return { node: raw, generation: null, raw };
  const { n, g } = JSON.parse(raw);
  if (!knownNodes.includes(n) || typeof g !== 'string' || !g) {
    throw new Error('unexpected SFU room generation');
  }
  return { node: n, generation: g, raw };
}
