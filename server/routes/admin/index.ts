// server/routes/admin/index.ts
// Admin router — tüm alt modülleri birleştirir

import express from 'express';
import { router as coreRouter } from './core';
import { router as fedAclRouter, checkFederationACL } from './federation-acl';
import { router as sfuRouter } from './sfu';
import { adminReactionRolesRouter } from './reaction-roles';
import { rolesRouter } from './roles';
import { adminMarketplaceRouter } from './marketplace';
import federationKeysRouter from './federation-keys';
import { adminLabsRouter } from '../labs';
import { adminIncidentsRouter } from '../status';

const router = express.Router();

router.use('/', coreRouter);
router.use('/', fedAclRouter);
router.use('/', federationKeysRouter);
router.use('/', sfuRouter);
router.use('/', rolesRouter);
router.use('/', adminReactionRolesRouter);
router.use('/', adminMarketplaceRouter);
router.use('/', adminLabsRouter);
router.use('/', adminIncidentsRouter);

export default router;
export { checkFederationACL };
