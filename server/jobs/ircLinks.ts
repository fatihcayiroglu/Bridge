// server/jobs/ircLinks.ts — starts the IRC links the operator configured (D10-05-46); nothing without
// `BRIDGE_IRC_LINKS`. See lib/irc/links.ts for what is relayed and what is not.
import type { Server as SocketIOServer } from 'socket.io';

import { IrcLinks, readConfig } from '../lib/irc/links';
import type { BridgeMessage, IrcSink } from '../lib/irc/links';
import { machineContentRefused } from '../lib/messageContentPolicy';
import { normalizeMessageText, RAW_TEXT_FORMAT } from '../lib/storedText';
import { publishPersistedMessage } from '../lib/channelActivity';
import logger from '../lib/logger';
import type { HandlerServer } from '../socket/handler-contracts';

const { v4: uuidv4 } = require('uuid');
const { Channels, Messages } = require('../db/repositories');

/** The event that brings a message sent on another process of the deployment to the one holding the links. */
export const IRC_RELAY_EVENT = 'bridge:irc-relay';

let links: IrcLinks | null = null;

type Cluster = { serverSideEmit?: (event: string, ...args: unknown[]) => unknown; on: (event: string, listener: (...args: unknown[]) => void) => unknown };

export function ircSink(io: SocketIOServer | null): IrcSink {
  return {
    refused: (input) => machineContentRefused(input, io as unknown as HandlerServer | null),
    write: async ({ network, serverId, channelId, nick, content }) => {
      // The link names a channel of a server; a channel moved or deleted since gets nothing.
      const channel = await Channels.findByIdAndServer(channelId, serverId);
      if (!channel) throw new Error('the linked channel is gone');
      const message = await Messages.create({
        _id: uuidv4(),
        channelId,
        serverId,
        userId: `irc:${network}`,
        username: nick,
        displayName: `${nick} (IRC)`,
        avatarColor: '#6b7280',
        avatarUrl: null,
        content: normalizeMessageText(content),
        contentFormat: RAW_TEXT_FORMAT,
        reactions: {},
        isWebhook: true,
        createdAt: Date.now(),
      });
      await publishPersistedMessage(io as unknown as HandlerServer | null, message);
    },
  };
}

export function startIrcLinks(io: SocketIOServer | null, env: NodeJS.ProcessEnv = process.env): IrcLinks | null {
  let networks;
  try {
    networks = readConfig(env);
  } catch (err) {
    // A wrong configuration starts nothing: a half-set link would relay where it was not meant to.
    logger.error({ event: 'irc.config_refused', err: err instanceof Error ? err.message : String(err) }, 'IRC links not started');
    return null;
  }
  if (networks.length === 0) return null;
  links = new IrcLinks(networks, ircSink(io), {
    log: (event, detail) => logger.info({ event, ...detail }, 'IRC link'),
  });
  links.start();
  (io as unknown as Cluster | null)?.on(IRC_RELAY_EVENT, (payload: unknown) => {
    if (payload && typeof payload === 'object') links?.relayOut(payload as BridgeMessage);
  });
  logger.info({ event: 'irc.started', networks: networks.map((n) => n.name) }, 'IRC links started');
  return links;
}

export function stopIrcLinks(): void {
  links?.stop();
  links = null;
}

/** A message sent on Bridge: to the links of this process, and to the other processes' through the cluster. */
export function relayToIrc(io: SocketIOServer | null, message: BridgeMessage): void {
  try {
    links?.relayOut(message);
    if (!process.env.REDIS_URL) return;
    const cluster = io as unknown as Cluster | null;
    if (typeof cluster?.serverSideEmit === 'function') cluster.serverSideEmit(IRC_RELAY_EVENT, message);
  } catch (err) {
    logger.warn({ event: 'irc.relay_failed', err: err instanceof Error ? err.message : String(err) }, 'Message not relayed to IRC');
  }
}
