// server/tests/helpers/sqlOnlyColumns.ts — columns pgCollection must never reach, each with its reason. Shared by the two tests
// that hold ALLOWED_COLUMNS against the schema.

/** Columns that exist in SOME schema source but must never be reachable through pgCollection. */
export const DELIBERATELY_UNREACHABLE: Record<string, string> = {
  reserved: '091 upload_release_keys: deletion fence, dedicated parameterized SQL and database triggers only; no generic PgCollection writes (lib/uploadReleaseFence.ts)',
  // P7 D2 migration 089: never written through the generic PgCollection.
  enqueuedAt: '089 channel_object_release_outbox: the expiry worker\'s own queue, raw parameterized SQL only (lib/channelExpiryWorker.ts)',
  state: '089 channel_object_release_outbox (lib/channelExpiryWorker.ts) and 115 marketplace_packages/_versions (db/repositories/MarketplaceRepository.ts): raw parameterized SQL only',
  nextAttemptAt: '089 channel_object_release_outbox: the expiry worker\'s own queue, raw parameterized SQL only (lib/channelExpiryWorker.ts)',
  finishedAt: '089 channel_object_release_outbox: the expiry worker\'s own queue, raw parameterized SQL only (lib/channelExpiryWorker.ts)',
  // P9-D migration 097: the durable fence is written only by lib/pgFencing.ts (raw parameterized SQL).
  resource: '097 job_fences: raw parameterized SQL in lib/pgFencing.ts only; no generic PgCollection writes',
  owner: '097 job_fences: raw parameterized SQL in lib/pgFencing.ts only; no generic PgCollection writes',
  cutSeal: '114 audit_log_cuts: raw parameterized SQL in db/repositories/sealedAudit.ts only',
  cutKey: '114 audit_log_cuts: raw parameterized SQL in db/repositories/sealedAudit.ts only',
  cutAt: '114 audit_log_cuts: raw parameterized SQL in db/repositories/sealedAudit.ts only',
  // Migration 115: what is signed, reviewed and stopped is written by the marketplace only.
  digest: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  handle: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  latestVersionId: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  manifest: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  outcome: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  packageId: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  publisherId: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  reviewedAt: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  reviewedBy: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  signature: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  suspendedAt: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  verifiedAt: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  version: '115 marketplace_* (db/repositories/MarketplaceRepository.ts) and 119 channel_pages/_versions, channel_tasks (db/repositories/ChannelPageRepository.ts): raw parameterized SQL only',
  versionId: '115 marketplace_*: raw parameterized SQL in db/repositories/MarketplaceRepository.ts only',
  // Migration 119: a change names the version it was made from; a generic write would skip that check.
  body: '119 channel_pages/_versions, channel_tasks: raw parameterized SQL in db/repositories/ChannelPageRepository.ts only',
  updatedBy: '119 channel_pages/_versions, channel_tasks: raw parameterized SQL in db/repositories/ChannelPageRepository.ts only',
  pageId: '119 channel_pages/_versions, channel_tasks: raw parameterized SQL in db/repositories/ChannelPageRepository.ts only',
  savedBy: '119 channel_pages/_versions, channel_tasks: raw parameterized SQL in db/repositories/ChannelPageRepository.ts only',
  savedAt: '119 channel_pages/_versions, channel_tasks: raw parameterized SQL in db/repositories/ChannelPageRepository.ts only',
  done: '119 channel_pages/_versions, channel_tasks: raw parameterized SQL in db/repositories/ChannelPageRepository.ts only',
  assigneeId: '119 channel_pages/_versions, channel_tasks: raw parameterized SQL in db/repositories/ChannelPageRepository.ts only',
  // Created by migration 006 and DROPPED by 009 (plaintext private key). Never allowlist it.
  apPrivateKey: 'plaintext ActivityPub private key column, dropped by migration 009',
  token_hash: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  target_server_id: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  owner_id: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  review_fingerprint: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  target_topology_digest: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  target_grant_digest: '082 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  source_origin: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  source_server_id: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  source_snapshot_id: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  source_key_fingerprint: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  structure_digest: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  permissions_digest: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  expires_at: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  consumed_at: '081 portable_import_approvals: sensitive, dedicated parameterized SQL only; do not expose via generic PgCollection',
  committed_at: '083 portable_import_snapshot_consumptions: replay barrier committed timestamp, dedicated parameterized SQL only; no generic PgCollection',
};
