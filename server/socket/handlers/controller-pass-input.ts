// server/socket/handlers/controller-pass-input.ts
//
// Controller Pass input over the media server (owner decision, 2026-12-22): input packets travel
// controller → mediasoup → host on SCTP data channels, end-to-end encrypted by the two clients
// (rust/bridge-controller-pass/src/e2e.rs). The server forwards ciphertext it holds no key for.
//
//   · one data-only WebRTC transport per party, separate from voice and video, which stay unchanged;
//   · it exists only for a recorded grant and only while both parties are media peers of the same room on this node
//     (an SFU room lives on one node, and its peers signal over a socket to that node). Otherwise the open is
//     refused; there is no direct-connection fallback;
//   · one direction: only the controller can produce, only the host receives;
//   · ordered and reliable, so a key release cannot be lost or overtaken; the host drops stale packets itself;
//   · closed when the grant ends or expires, or either party leaves.
// Packets stay inside the mediasoup worker: nothing here reads, stores or logs them.

import { createWebRtcTransport, sfuRooms } from './mediasoup/rooms';
import type { DtlsParameters, MediasoupDataProducer, MediasoupTransport, SctpStreamParameters } from './mediasoup/types';

const SCTP = { enableSctp: true, numSctpStreams: { OS: 16, MIS: 16 }, maxSctpMessageSize: 1024 };

/** The parts of a recorded grant that input transport depends on. */
export interface InputGrant {
  grantId: string; hostSocketId: string; hostUserId: string; viewerSocketId: string; viewerUserId: string; expiresAt: number;
}
export type InputRole = 'host' | 'controller';

interface Link {
  channelId: string;
  grant: InputGrant;
  closed: boolean;
  timer: ReturnType<typeof setTimeout>;
  transports: Partial<Record<InputRole, MediasoupTransport>>;
  /** Transports being created, so a repeated request cannot allocate a second one. */
  opening: Set<InputRole>;
  producer?: MediasoupDataProducer;
  producing?: boolean;
  consuming?: boolean;
}
const links = new Map<string, Link>();
const keyOf = (channelId: string, grantId: string): string => `${channelId}\n${grantId}`;

export function roleOf(grant: InputGrant, socketId: string): InputRole | null {
  if (grant.hostSocketId === socketId) return 'host';
  return grant.viewerSocketId === socketId ? 'controller' : null;
}

function close(link: Link): void {
  if (link.closed) return;
  link.closed = true;
  clearTimeout(link.timer);
  links.delete(keyOf(link.channelId, link.grant.grantId));
  // Closing a transport closes its data producers and consumers.
  link.transports.controller?.close();
  link.transports.host?.close();
}

/** Stops the input path at once if `socketId` is a party to it. Needs no store, so it also works during an outage. */
export function closeInputFor(channelId: string, socketId: string, grantId?: string): void {
  for (const link of [...links.values()]) {
    if (link.channelId === channelId && (grantId === undefined || link.grant.grantId === grantId) && roleOf(link.grant, socketId)) close(link);
  }
}

/** Creates the caller's data-only transport. A string is a refusal code. */
export async function openInputTransport(
  channelId: string, grant: InputGrant, role: InputRole, stillGranted: () => Promise<boolean>,
): Promise<MediasoupTransport | string> {
  const room = sfuRooms.get(channelId);
  if (room?.peers.get(grant.hostSocketId)?.userId !== grant.hostUserId
    || room.peers.get(grant.viewerSocketId)?.userId !== grant.viewerUserId) return 'NOT_ON_MEDIA_SERVER';
  const key = keyOf(channelId, grant.grantId);
  let link = links.get(key);
  if (!link) {
    const created: Link = {
      channelId, grant, closed: false, transports: {}, opening: new Set(),
      timer: setTimeout(() => close(created), Math.max(0, grant.expiresAt - Date.now())),
    };
    created.timer.unref?.();
    links.set(key, created);
    link = created;
  }
  const owner = link;
  if (owner.transports[role] || owner.opening.has(role)) return 'ALREADY_OPEN';
  owner.opening.add(role);
  let transport: MediasoupTransport;
  try {
    transport = await createWebRtcTransport(room.router, SCTP);
  } finally {
    owner.opening.delete(role);
  }
  if (owner.closed) { transport.close(); return 'GRANT_ENDED'; }
  owner.transports[role] = transport;
  // Without either end there is no input path. The parties may open a new one while the grant lasts.
  transport.on('dtlsstatechange', (state) => { if (state === 'closed' || state === 'failed') close(owner); });
  // The grant may have ended before this link existed to be closed.
  if (!await stillGranted()) close(owner);
  return owner.closed ? 'GRANT_ENDED' : transport;
}

function linkOf(channelId: string, grantId: string, socketId: string): { link: Link; role: InputRole } | null {
  const link = links.get(keyOf(channelId, grantId));
  const role = link ? roleOf(link.grant, socketId) : null;
  return link && role ? { link, role } : null;
}

export async function connectInputTransport(
  channelId: string, grantId: string, socketId: string, dtlsParameters: DtlsParameters,
): Promise<boolean> {
  const at = linkOf(channelId, grantId, socketId);
  const transport = at?.link.transports[at.role];
  if (!at || !transport) return false;
  await transport.connect({ dtlsParameters });
  return !at.link.closed;
}

/** Ordered and fully reliable, or refused. */
export function parseStream(raw: unknown): SctpStreamParameters | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { streamId, ordered, maxPacketLifeTime, maxRetransmits } = raw as Record<string, unknown>;
  if (typeof streamId !== 'number' || !Number.isInteger(streamId) || streamId < 0 || streamId > 65_535) return null;
  if (ordered === false || maxPacketLifeTime !== undefined || maxRetransmits !== undefined) return null;
  return { streamId, ordered: true };
}

export async function produceInput(
  channelId: string, grantId: string, socketId: string, sctpStreamParameters: SctpStreamParameters,
): Promise<MediasoupDataProducer | string> {
  const at = linkOf(channelId, grantId, socketId);
  if (at?.role !== 'controller') return 'NOT_CONTROLLER';
  const { link } = at;
  const transport = link.transports.controller;
  if (!transport?.produceData) return 'NO_TRANSPORT';
  if (link.producer || link.producing) return 'ALREADY_OPEN';
  link.producing = true;
  try {
    const producer = await transport.produceData({ sctpStreamParameters, label: 'controller-pass' });
    if (link.closed) return 'GRANT_ENDED';
    link.producer = producer;
    return producer;
  } finally {
    link.producing = false;
  }
}

/** Once both ends are there, subscribes the host. Returns what the host's client needs to receive, exactly once. */
export async function deliverToHost(channelId: string, grantId: string): Promise<{ hostSocketId: string; params: object } | null> {
  const link = links.get(keyOf(channelId, grantId));
  const host = link?.transports.host;
  if (!link?.producer || !host?.consumeData || link.consuming) return null;
  link.consuming = true;
  try {
    const consumer = await host.consumeData({ dataProducerId: link.producer.id, ordered: true });
    if (link.closed) return null;
    return { hostSocketId: link.grant.hostSocketId, params: {
      id: consumer.id, dataProducerId: link.producer.id, sctpStreamParameters: consumer.sctpStreamParameters, label: consumer.label,
    } };
  } catch (err) {
    link.consuming = false;
    throw err;
  }
}

/** @internal test hook */
export const _openInputLinks = (): number => links.size;
