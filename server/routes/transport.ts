// server/routes/transport.ts
// D10-05-02: which transports this server offers, so a browser tries WebTransport only where the operator turned it
// on. Public: it says no more than the Engine.IO handshake would.
import express, { Router } from 'express';
import { transportOffer } from '../lib/webTransportRelay';

const router: Router = express.Router();

/**
 * @openapi
 * /transport:
 *   get:
 *     summary: The transports this server offers
 *     description: WebSocket always; WebTransport too when the operator runs the WebTransport door (D10-05-02).
 *     security: []
 *     responses:
 *       200:
 *         description: The protocol version and the transports, best last.
 */
router.get('/', (_req: express.Request, res: express.Response) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json(transportOffer());
});

export default router;
