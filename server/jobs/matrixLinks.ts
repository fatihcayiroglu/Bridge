// server/jobs/matrixLinks.ts — the Matrix application service the operator configured (D10-05-45); nothing without
// `BRIDGE_MATRIX_LINKS`. See lib/matrix/appservice.ts for what is relayed and what is not.
import type { Server as SocketIOServer } from 'socket.io';
import type { Request, Response, Router } from 'express';

import { MatrixLinks, readMatrixConfig } from '../lib/matrix/appservice';
import type { Fetch } from '../lib/matrix/appservice';
import type { BridgeMessage } from '../lib/irc/links';
import { fetchT } from '../lib/fetch';
import logger from '../lib/logger';
import { ircSink } from './ircLinks';

const express = require('express');

let links: MatrixLinks | null = null;

export function startMatrixLinks(io: SocketIOServer | null, env: NodeJS.ProcessEnv = process.env, fetch?: Fetch): MatrixLinks | null {
  let config;
  try {
    config = readMatrixConfig(env);
  } catch (err) {
    logger.error({ event: 'matrix.config_refused', err: err instanceof Error ? err.message : String(err) }, 'Matrix links not started');
    return null;
  }
  if (!config) return null;
  const local = config.local;
  const send: Fetch = fetch ?? ((url, init) => fetchT(url, { ...init, skipSsrfCheck: local, timeoutMs: 10_000 }));
  links = new MatrixLinks(config, ircSink(io), { log: (event, detail) => logger.info({ event, ...detail }, 'Matrix link') }, send);
  void links.joinRooms().then((joined) => logger.info({ event: 'matrix.started', rooms: joined, bot: links?.botId }, 'Matrix links started'));
  return links;
}

export function stopMatrixLinks(): void {
  links = null;
}

/** A message sent on Bridge, to its linked room. Never fails the send. */
export function relayToMatrix(message: BridgeMessage): void {
  if (!links) return;
  links.relayOut(message).catch((err: unknown) => {
    logger.warn({ event: 'matrix.relay_failed', err: err instanceof Error ? err.message : String(err) }, 'Message not relayed to Matrix');
  });
}

/** The routes the homeserver calls (`/_matrix/app/v1/…`), answered only while the links run, only with its token. */
export function matrixAppServiceRouter(): Router {
  const router: Router = express.Router();
  router.use(express.json({ limit: '1mb' }));
  router.use((req: Request, res: Response, next: () => void) => {
    if (!links) {
      res.status(404).json({ errcode: 'M_UNRECOGNIZED', error: 'No application service here' });
      return;
    }
    if (!links.fromHomeserver(req.get('authorization'), req.query.access_token)) {
      res.status(req.get('authorization') || req.query.access_token ? 403 : 401).json({ errcode: 'M_FORBIDDEN', error: 'Not the homeserver' });
      return;
    }
    next();
  });
  router.put('/transactions/:txnId', async (req: Request, res: Response) => {
    try {
      await links?.transaction(String(req.params.txnId), req.body);
      res.json({});
    } catch (err) {
      // The homeserver sends the transaction again.
      logger.warn({ event: 'matrix.transaction_failed', err: err instanceof Error ? err.message : String(err) }, 'Matrix transaction not taken');
      res.status(500).json({ errcode: 'M_UNKNOWN', error: 'Try again' });
    }
  });
  // No user or room is made on demand: the service has the bot alone.
  router.get('/users/:userId', (_req: Request, res: Response) => res.status(404).json({ errcode: 'M_NOT_FOUND' }));
  router.get('/rooms/:alias', (_req: Request, res: Response) => res.status(404).json({ errcode: 'M_NOT_FOUND' }));
  router.post('/ping', (_req: Request, res: Response) => res.json({}));
  return router;
}
