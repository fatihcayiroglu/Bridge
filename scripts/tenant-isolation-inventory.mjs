#!/usr/bin/env node
// scripts/tenant-isolation-inventory.mjs — X-P9-I tenant-isolation inventory (2026-11-25).
//
// Lists every HTTP route whose path carries a community id (`:sid`, `:serverId`) and records which server-side
// membership or permission check its handler (or a router-level middleware) performs. This is a STATIC inventory:
// it finds the presence of a check, not its correctness. Routes marked NO_CHECK_FOUND need a human or a test,
// not an automatic verdict. Writes docs/p7-p10-offline/TENANT-ISOLATION-INVENTORY.md; `--check` exits 1 when a
// route has no recognised check and is not in the reviewed allowlist below.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const routesDir = path.join(root, 'server', 'routes');
const CHECKS = [
  ['Members.findOne', /Members\.findOne\s*\(/],
  ['mayManageCommunity', /mayManageCommunity\s*\(/], // routes/marketplace.ts: member, and MANAGE_SERVER or ADMIN
  ['placeOf', /\bplaceOf\s*\(/], // routes/channelPages.ts: Members.findOne, resolvePermissions of the channel, VIEW_CHANNELS and READ_HISTORY (SEND_MESSAGES to write)
  ['memberOf', /\bmemberOf\s*\(/], // routes/serverTournaments.ts: Members.findOne, and MANAGE_SERVER for what managers do
  ['readable', /\breadable\s*\(req,/], // routes/workspace.ts: Members.findOne, then liveReadableChannelIds (VIEW_CHANNELS + READ_HISTORY, live), no encrypted channel
  ['resolvePermissions', /resolvePermissions\s*\(/],
  ['requireMember*', /require(Server)?Member\w*/],
  ['canView*', /canView\w*\s*\(/],
  ['isMember', /isMember\s*\(/],
  ['assertMember*', /assertMember\w*\s*\(/],
  ['serverAccess*', /\w*[sS]erverAccess\w*\s*\(/],
  ['hasPermission', /hasPermission\s*\(/],
  ['owner comparison', /\bowner(_?[iI]d)?\b[^\n]{0,40}(!==|===)|(!==|===)[^\n]{0,40}\bowner(_?[iI]d)?\b/],
];
// Local helpers (`requireStatsAccess(...)`, `ensureOwner(...)`) are recorded by name so a reviewer can open them.
// Also matches the same helpers passed as route middleware (`router.put(path, authMiddleware, requireServerOwner, …)`).
const HELPER = /\b(?:require|ensure|getMember)[A-Z]\w*(?=\s*[(,])/g;
// Reviewed by hand: id-carrying routes that are deliberately public or check membership by another means.
// Every entry needs a reason; the inventory prints it.
const REVIEWED = new Map([
  // Reviewed 2026-11-25 (Claude) by reading the handlers:
  ['servers/core.ts POST /:sid/join', 'joining is for non-members by design; the shared join service refuses banned users (403 BANNED) and invite-only servers (403 INVITE_REQUIRED)'],
  ['discover.ts POST /:serverId/join', 'joinDiscoverableServer: private and invite-only servers answer 404, banned users 403'],
  ['boosts.ts PATCH /:sid/vanity', 'owner check inside Boosts.mutateVanityAtomic (returns forbidden -> 403 for non-owners)'],
  ['boosts.ts DELETE /:sid/boosts', 'removes only the caller\'s own boost (removeBoost(sid, me.id)); the response is the public boost count/tier'],
  ['notificationPrefs.ts DELETE /:channelId', 'deletes only the caller\'s own preference (deletePref(user.id, channelId)); returns nothing about the channel'],
  // Fixed 2026-11-25: these answered for ANY channel id with the channel name. Now publicPodcastFeed() answers only for
  // channels that published an episode or saved podcast settings (tests/podcast-feed-optin.test.ts).
  ['podcast.ts GET /:channelId/rss', 'public podcast feed by design, only for channels that opted in (publicPodcastFeed)'],
  ['podcast.ts GET /:channelId/feed.json', 'public podcast feed by design, only for channels that opted in (publicPodcastFeed)'],
]);

function routeFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...routeFiles(full));
    else if (e.name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

export function inventory(files = routeFiles(routesDir)) {
  const rows = [];
  for (const file of files) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    const rel = path.relative(routesDir, file).split(path.sep).join('/');
    const routerLevel = CHECKS.filter(([, re]) => new RegExp(`router\\.use\\([^)]*${re.source}`).test(src)).map(([n]) => n);
    const re = /router\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]+)\2/g;
    const starts = [];
    let m;
    while ((m = re.exec(src)) !== null) starts.push({ at: m.index, method: m[1].toUpperCase(), route: m[3] });
    starts.forEach((s, i) => {
      if (!/:(sid|serverId|cid|channelId)\b/.test(s.route)) return;
      const body = src.slice(s.at, i + 1 < starts.length ? starts[i + 1].at : src.length);
      const helpers = [...body.matchAll(HELPER)].map((h) => h[0]);
      const found = [...new Set([...routerLevel, ...CHECKS.filter(([, r]) => r.test(body)).map(([n]) => n), ...helpers])];
      const key = `${rel} ${s.method} ${s.route}`;
      rows.push({ file: rel, method: s.method, route: s.route, checks: found, reviewed: REVIEWED.get(key) ?? null });
    });
  }
  return rows;
}

// Body/query identifiers: `req.body.channelId`, `const { serverId } = req.body`, `req.query.channelId`, …
const BODY_QUERY_ID = /req\.(?:body|query)(?:\??\.(?:serverId|channelId|sid|cid)\b|\[['"](?:serverId|channelId)['"]\])|\{[^}]*\b(?:serverId|channelId)\b[^}]*\}\s*=\s*(?:req\.(?:body|query)|\(req\.(?:body|query)\b)/;
const REVIEWED_BODY = new Map([
  // Reviewed 2026-11-25 (Claude) by reading the handlers:
  ['webhooks.ts GET /:webhookId', 'authenticated by the webhook token (timing-safe compare) bound to its channel; wrong id/token -> one 401'],
  ['federation/peers.ts POST /join-remote', 'serverId is an id on the REMOTE instance; no local community data is read; the outbound fetch uses fetchT (SSRF guard on every hop)'],
]);
// Additional authorisers that appear on body/query routes (scoping by the caller's own memberships counts as a check).
const BODY_CHECKS = [
  ['Members.findByUser', /Members\.findByUser\s*\(/],
  ['getAuthorized*', /\bgetAuthorized\w*\s*\(/],
  ['*Viewable*', /\b\w*[vV]iewable\w*\s*\(/],
];

/** HTTP routes WITHOUT an id in the path whose handler reads a community/channel id from the body or query. */
export function bodyQueryInventory(files = routeFiles(routesDir)) {
  const rows = [];
  for (const file of files) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    const rel = path.relative(routesDir, file).split(path.sep).join('/');
    const re = /router\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]+)\2/g;
    const starts = [];
    let m;
    while ((m = re.exec(src)) !== null) starts.push({ at: m.index, method: m[1].toUpperCase(), route: m[3] });
    starts.forEach((s, i) => {
      if (/:(sid|serverId|cid|channelId)\b/.test(s.route)) return; // covered by inventory()
      const body = src.slice(s.at, i + 1 < starts.length ? starts[i + 1].at : src.length);
      if (!BODY_QUERY_ID.test(body)) return;
      const helpers = [...body.matchAll(HELPER)].map((h) => h[0]);
      const found = [...new Set([...CHECKS, ...BODY_CHECKS].filter(([, r]) => r.test(body)).map(([n]) => n).concat(helpers))];
      rows.push({ file: rel, method: s.method, route: s.route, checks: found, reviewed: REVIEWED_BODY.get(`${rel} ${s.method} ${s.route}`) ?? null });
    });
  }
  return rows;
}

// ── Mount-aware inventory (2026-12-20) ───────────────────────────────────────────────────────────────────────
// inventory() only sees community ids written literally in the route string. Many community-scoped routes get
// the community id from the router mount (e.g. `mountApi('/servers/:sid/soundboard', soundboardRouter)` +
// `router.patch('/:soundId', …)`), or carry a resource id (`:threadId`, `:pid`, `:vmId`, message `:id`) resolved
// to its community inside the handler. Both groups are inventoried here so a new route cannot hide behind a
// mount prefix or a resource lookup.
const COMMUNITY_ROUTE = /:(sid|serverId|cid|channelId)\b/;
const COMMUNITY_MOUNT = /\/(?:servers|channels)\/:(?:sid|serverId|cid|channelId|id)\b/;
// Additional authorisers that appear on mount-scoped / resource-scoped handlers.
const EXTRA_CHECKS = [
  ['canModerateReport', /\bcanModerateReport\s*\(/],
  ['Members.findByUser', /Members\.findByUser\s*\(/],
  ['channelPermissions', /\bchannelPermissions\s*\(/],
  ['channelPerms', /\bchannelPerms\s*\(/],
  ['memberCheck', /\bmemberCheck\s*\(/],
  ['canReadThread', /\bcanReadThread\s*\(/],
  ['canSeePoll', /\bcanSeePoll\s*\(/],
  ['authorizeVoiceRead', /\bauthorizeVoiceRead\s*\(/],
  ['checkMod', /\bcheckMod\s*\(/],
  ['deleteChannelMessage', /\bdeleteChannelMessage\s*\(/],
  ['editChannelMessage', /\beditChannelMessage\s*\(/],
];
// Routes whose own path carries a resource id that is resolved to a community inside the handler. The router is
// mounted outside a community prefix, so COMMUNITY_MOUNT cannot see them. Keyed by route file.
const RESOURCE_SCOPED = new Map([
  ['threads.ts', { match: /^\/:threadId(?:\/|$)/, reason: ':threadId resolves to a thread; memberCheck()/canReadThread() or channelPermissions()+hasPermission authorise its server and channel' }],
  ['polls.ts', { match: /^\/:pid(?:\/|$)/, reason: ':pid resolves to a poll; canSeePoll() (and channelPerms()+hasPermission for close/delete) authorise its channel' }],
  ['messages.ts', { match: /^\/:id(?:\/|$)/, reason: ':id resolves to a message; deleteChannelMessage()/editChannelMessage() or requireChannelVisible()+resolvePermissions()+hasPermission authorise its channel' }],
  ['voicemsg.ts', { match: /^\/(?:by-message\/:messageId|:vmId(?:\/|$))/, reason: ':vmId/:messageId resolves to a voice message; authorizeVoiceRead() resolves the channel and its permissions' }],
  ['bridge.ts', { match: /^\/:id$/, reason: ':id resolves to a bridge; the handler resolves permissions on both the source and target channels' }],
  ['podcast.ts', { match: /^\/embed\/:episodeId$/, reason: 'public embed by design: answers only for a published episode whose channel is publicly viewable' }],
]);
// Mount/resource-scoped routes reviewed by hand because no regex-recognised check applies.
const REVIEWED_OBJECT = new Map([
  // Reviewed 2026-12-20 (Claude) by reading the handlers:
  ['servers/og-image.ts GET /', 'public OG image by design: answers only when the server is discoverable or the caller holds a valid invite/vanity capability (hasPrivatePreviewCapability); otherwise 404'],
  ['podcast.ts GET /embed/:episodeId', 'public embed by design: answers only for a published episode whose channel is publicly viewable'],
]);

function resolveModule(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const cand of [base, `${base}.ts`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  return null;
}

function parseImports(src, file) {
  const out = new Map();
  const re = /import\s+(?:type\s+)?(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*(['"])([^'"]+)\3/g;
  for (const m of src.matchAll(re)) {
    const resolved = resolveModule(file, m[4]);
    if (!resolved) continue;
    if (m[1]) out.set(m[1], resolved);
    if (m[2]) {
      for (const part of m[2].split(',')) {
        const name = part.replace(/\btype\s+/, '').trim().split(/\s+as\s+/).pop();
        if (name) out.set(name.trim(), resolved);
      }
    }
  }
  return out;
}

function collectRoutes(src) {
  const re = /router\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]+)\2/g;
  const starts = [];
  let m;
  while ((m = re.exec(src)) !== null) starts.push({ at: m.index, method: m[1].toUpperCase(), route: m[3] });
  return starts.map((s, i) => ({ ...s, body: src.slice(s.at, i + 1 < starts.length ? starts[i + 1].at : src.length) }));
}

function joinMount(prefix, sub) {
  const base = !prefix || prefix === '/' ? '' : prefix.replace(/\/+$/, '');
  const tail = !sub || sub === '/' ? '' : (sub.startsWith('/') ? sub : `/${sub}`);
  return `${base}${tail}` || '/';
}

function objectChecks(body) {
  const helpers = [...body.matchAll(HELPER)].map((h) => h[0]);
  return [...new Set([...CHECKS, ...EXTRA_CHECKS].filter(([, r]) => r.test(body)).map(([n]) => n).concat(helpers))];
}

/** Routes under a community-scoped mount prefix whose own route string carries no community id. */
export function mountScopedInventory(
  setupFile = path.join(root, 'server', 'app', 'setupRoutes.ts'),
  dir = routesDir,
  knownBodyRoutes = new Set(bodyQueryInventory().map((r) => `${r.file} ${r.method} ${r.route}`)),
) {
  if (!fs.existsSync(setupFile)) return [];
  const setup = stripComments(fs.readFileSync(setupFile, 'utf8'));
  const bindings = parseImports(setup, setupFile);
  const mounts = [];
  for (const m of setup.matchAll(/mountApi\(\s*(['"])([^'"]*)\1\s*,\s*([\w$]+)\s*\)/g)) mounts.push({ prefix: m[2], ident: m[3] });
  for (const m of setup.matchAll(/app\.use\(\s*(['"])(\/[^'"]*)\1\s*,\s*([\w$]+)\s*\)/g)) mounts.push({ prefix: m[2], ident: m[3] });
  const rows = [];
  const visited = new Set();
  const walk = (file, prefix, depth) => {
    if (!file || depth > 5) return;
    const fileKey = `${file}|${prefix}`;
    if (visited.has(fileKey)) return;
    visited.add(fileKey);
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    const rel = path.relative(dir, file).split(path.sep).join('/');
    if (COMMUNITY_MOUNT.test(prefix)) {
      for (const s of collectRoutes(src)) {
        if (COMMUNITY_ROUTE.test(s.route)) continue; // inventory() covers routes that name the community id
        const key = `${rel} ${s.method} ${s.route}`;
        if (knownBodyRoutes.has(key)) continue; // bodyQueryInventory() already lists it
        rows.push({
          file: rel, method: s.method, route: s.route, mount: prefix, path: joinMount(prefix, s.route),
          checks: objectChecks(s.body), reviewed: REVIEWED_OBJECT.get(key) ?? null,
        });
      }
    }
    const fileBindings = parseImports(src, file);
    for (const n of src.matchAll(/router\.use\(\s*(['"])([^'"]+)\1\s*,\s*([\w$]+)\s*\)/g)) {
      const sub = fileBindings.get(n[3]);
      if (sub) walk(sub, joinMount(prefix, n[2]), depth + 1);
    }
  };
  for (const m of mounts) {
    const file = bindings.get(m.ident);
    if (file) walk(file, m.prefix || '/', 0);
  }
  rows.sort((a, b) => a.file.localeCompare(b.file) || a.method.localeCompare(b.method) || a.route.localeCompare(b.route));
  return rows;
}

/** Routes on a resource id (`:threadId`, `:pid`, …) outside a community mount, resolved to their community in-handler. */
export function resourceScopedInventory(files = routeFiles(routesDir)) {
  const rows = [];
  for (const file of files) {
    const rel = path.relative(routesDir, file).split(path.sep).join('/');
    const spec = RESOURCE_SCOPED.get(rel);
    if (!spec) continue;
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    for (const s of collectRoutes(src)) {
      if (!spec.match.test(s.route)) continue;
      if (COMMUNITY_ROUTE.test(s.route)) continue;
      rows.push({
        file: rel, method: s.method, route: s.route, scope: spec.reason,
        checks: objectChecks(s.body), reviewed: REVIEWED_OBJECT.get(`${rel} ${s.method} ${s.route}`) ?? null,
      });
    }
  }
  return rows;
}

const socketDir = path.join(root, 'server', 'socket');
// Socket handlers authorise through named gates, or act only on a room the socket already joined through one.
const SOCKET_GATE = /\b_?(?:may[A-Z]\w*|\w*[aA]ccess|authorize\w*|joined|isInRoom|inRoom|stillIn[A-Z]\w*Room|in[A-Z]\w*Room)(?=\s*\()|\w*[sS]ocket\.rooms\.has(?=\()|===\s*user\._id|user\._id\s*===|\b\w*[aA]llowed(?=\s*\()|socketId\s*===\s*socket\.id|\buserId\s*===\s*userId\b|[!=]==\s*user\._id|\b(?:is[A-Z]\w*(?:Participant|Speaker)|canManage\w*|liveVoiceChannel|loadVisible)(?=\s*\()|[pP]eer\.channelId\s*[!=]==\s*channelId/g;
/** Blanks block and line comments (keeping offsets) so commented-out code is never inventoried. */
export function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, lead) => lead + ' '.repeat(m.length - lead.length));
}
// Socket events reviewed by hand. Key: `<file> <event>`.
const REVIEWED_SOCKET = new Map([
  // Reviewed 2026-11-25 (Claude) by reading the handlers:
  ['handlers/members.ts channels:watch', 'watchServerChannels(): Members.findOne + canViewChannel per channel before joining any watch room'],
  ['handlers/channelE2EEHandlers.ts channel:e2ee:status', 'fixed "disabled" answer (E2EE off); echoes only the caller\'s own channelId, reads nothing'],
  // Own-state cleanup: these only remove THIS socket from rooms/sessions it holds; nothing is read or sent to others
  // beyond the normal "user left" notice to rooms the socket was already in.
  ['handlers/activities.ts activity:leave', 'leaveJoinedChannel(): only channels in this socket\'s joinedActivityChannels set'],
  ['handlers/activities.ts disconnect', 'leaves only this socket\'s joinedActivityChannels'],
  ['handlers/activities/draw-together.ts disconnect', 'leaves only this socket\'s joinedCanvasChannels'],
  ['handlers/activities/watch-together.ts disconnect', 'leaves only this socket\'s joinedWatchChannels'],
  ['handlers/canvas.ts canvas:leave', 'socket.leave of its own canvas room; no read, no broadcast'],
  ['handlers/discover.ts discover:unsubscribe', 'socket.leave of the public discover room'],
  ['handlers/infra.ts status:update', 'updates the caller\'s own presence (fixed status enum; hidden users stay offline)'],
  ['handlers/mediasoup/index.ts sfu:leave', 'acts on sfuPeers.get(socket.id), this socket\'s own peer; with no peer only detaches its own activities'],
  ['handlers/mediasoup/index.ts disconnect', 'acts on sfuPeers.get(socket.id) only'],
  ['handlers/stage-video-grid.ts stage:video-leave', '_removePeerFromGrid(socket.id, …) removes only this socket'],
  ['handlers/stage-video-grid.ts sfu:leave', '_removePeerFromGrid(socket.id, …) removes only this socket'],
  ['handlers/stage-video-grid.ts disconnect', 'removes this socket from grids where room.peers.has(socket.id)'],
  ['handlers/stage.ts disconnect', 'removeUserFromRoom(channelId, user._id, socket.id) for this socket\'s own stage rooms'],
  ['handlers/social-world.ts disconnect', 'gives up this socket\'s own game seat and leaves only the worlds in its joined set'],
  ['handlers/voice.ts voice:leave', 'leaves this socket\'s own live voice channel'],
  // Delegated: the handler passes the actor to a service that authorises.
  ['handlers/mediasoup/index.ts sfu:join', 'sfuJoinHandler(): authorizeMediaRoom(channelId, serverId) before the peer is admitted'],
  ['handlers/mediasoup/index.ts sfu:group-join', 'same sfuJoinHandler() path as sfu:join'],
  ['handlers/messages-edit.ts message:edit', 'editChannelMessage(): loadVisible(actor) then author-only; refusals collapse to MUTATION_REJECTED (no oracle)'],
  ['handlers/messages-edit.ts message:delete', 'deleteChannelMessage(): loadVisible(actor) then author or MANAGE_MESSAGES; uniform MUTATION_REJECTED'],
]);

/** Socket.IO events whose handler reads a community/channel id from the client payload. */
export function socketInventory(files = routeFiles(socketDir).filter((f) => !/\.bak-/.test(f))) {
  const rows = [];
  for (const file of files) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    const rel = path.relative(socketDir, file).split(path.sep).join('/');
    // Events registered through a local wrapper (`onWorld('world:move', …)`) count too, with the gates of the wrapper.
    const re = /(?:socket\.on|\b(on[A-Z]\w*))(?:<[^>()]*>)?\(\s*(['"`])([^'"`]+)\2/g;
    const wrappers = new Map([...src.matchAll(/^([ \t]*)(?:export\s+)?(?:const|function)\s+(on[A-Z]\w*)\b/gm)].map((d) => {
      const rest = src.slice(d.index);
      const end = rest.search(new RegExp(`\\n${d[1]}\\}`));
      return [d[2], end < 0 ? '' : rest.slice(0, end)];
    }));
    const starts = [];
    let m;
    while ((m = re.exec(src)) !== null) starts.push({ at: m.index, event: m[3], gates: wrappers.get(m[1]) ?? '' });
    starts.forEach((s, i) => {
      const body = s.gates + src.slice(s.at, i + 1 < starts.length ? starts[i + 1].at : src.length);
      if (!/\b(channelId|serverId|sid|cid)\b/.test(body)) return;
      const helpers = [...body.matchAll(HELPER), ...body.matchAll(SOCKET_GATE)].map((h) => h[0].replace(/\($/, ''));
      const found = [...new Set([...CHECKS.filter(([, r]) => r.test(body)).map(([n]) => n), ...helpers])];
      rows.push({ file: rel, event: s.event, checks: found, reviewed: REVIEWED_SOCKET.get(`${rel} ${s.event}`) ?? null });
    });
  }
  return rows;
}

// ── Room joins vs. membership revocation (2026-11-25) ──────────────────────────────────────────────────────
// A socket only receives broadcasts for rooms it has joined. When a member is kicked, banned or leaves,
// server/lib/liveMembership.ts evictUserFromServerRooms removes the user's open sockets from `server:<id>`,
// `thread:<id>` of that server, and every room whose prefix is in CHANNEL_SCOPED_PREFIXES for that server's
// channels. This inventory lists every room a server socket can join and requires each prefix to be either
// evicted there (read from that source file, so the list cannot drift) or explicitly not owned by a community.
const NOT_SERVER_OWNED = new Map([
  ['user', 'the account itself (personal notifications), never tied to one community'],
  ['dm', 'direct conversation: participants only, joined after a participant check'],
  ['gdm', 'group DM: removed with socketsLeave when the member leaves the group (routes/groupDm.ts)'],
  ['gdm:voice', 'group DM call: same lifecycle as gdm'],
  ['session', 'one signed-in session of the account: only for closing its sockets when it is ended (lib/sessionRevocation.ts)'],
  ['bot', 'one bot connection, its own identity'],
  ['discover', 'public discovery feed: public data only'],
]);
// Join sites whose room argument is a variable the scanner cannot resolve. Key: `<file> <argument>`.
const REVIEWED_JOIN = new Map([
  ['lib/channelActivity.ts room', 'watch: rooms built by watchRoom() only for channels canViewChannel allows'],
]);

export function evictedRoomPrefixes(src = fs.readFileSync(path.join(root, 'server', 'lib', 'liveMembership.ts'), 'utf8')) {
  const set = src.match(/CHANNEL_SCOPED_PREFIXES\s*=\s*new Set\(\[([^\]]*)\]/);
  const out = new Set(set ? [...set[1].matchAll(/['"]([a-z][a-z0-9-]*)['"]/g)].map((m) => m[1]) : []);
  if (src.includes('room === `server:${serverId}`')) out.add('server');
  if (src.includes("prefix === 'thread'")) out.add('thread');
  return out;
}

function serverSourceFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/^(tests?|__tests__|node_modules|dist)$/.test(e.name)) out.push(...serverSourceFiles(full)); }
    else if (e.name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(e.name) && !/\.bak-/.test(e.name)) out.push(full);
  }
  return out.sort();
}

const PREFIX = String.raw`([a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)*):`;
const QUOTE = "[`'\"]";
const HELPER_ROOM = new RegExp(String.raw`(?:function\s+(\w+)\s*\([^)]*\)\s*(?::\s*\w+\s*)?\{\s*return\s*|const\s+(\w+)\s*=\s*\([^)]*\)\s*(?::\s*\w+\s*)?=>\s*)` + QUOTE + PREFIX, 'g');
const CONST_ROOM = new RegExp(String.raw`(?:const|let)\s+(\w+)\s*=\s*` + QUOTE + PREFIX, 'g');
const LITERAL_ROOM = new RegExp('^' + QUOTE + PREFIX);
const JOIN_SITE = /(?:\b(\w+)|\))\??\.(join|socketsJoin)\??\.?\(\s*([^)]{0,80})/g;

const IMPORT_SITE = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"](\.[^'"]*)['"]/g;

function helperRooms(src) {
  return [...src.matchAll(HELPER_ROOM)].map((m) => [m[1] || m[2], m[3]]);
}

// A room-building helper may live in another file of the server: follow the import to where it is written.
function importedHelperRooms(src, file) {
  const out = [];
  for (const [, names, from] of src.matchAll(IMPORT_SITE)) {
    const base = path.resolve(path.dirname(file), from);
    const source = [`${base}.ts`, path.join(base, 'index.ts')].find((f) => fs.existsSync(f));
    if (!source) continue;
    const there = new Map(helperRooms(stripComments(fs.readFileSync(source, 'utf8'))));
    for (const name of names.split(',')) {
      const [original, local = original] = name.trim().split(/\s+as\s+/);
      if (there.has(original)) out.push([local, there.get(original)]);
    }
  }
  return out;
}

export function roomJoinInventory(
  files = ['socket', 'routes', 'lib', 'app'].map((d) => path.join(root, 'server', d)).filter((d) => fs.existsSync(d)).flatMap(serverSourceFiles),
  evicted = evictedRoomPrefixes(),
) {
  const rows = [];
  for (const file of files) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    const rel = path.relative(path.join(root, 'server'), file).split(path.sep).join('/');
    const helpers = new Map([...importedHelperRooms(src, file), ...helperRooms(src)]);
    const consts = new Map([...src.matchAll(CONST_ROOM)].map((m) => [m[1], m[2]]));
    for (const m of src.matchAll(JOIN_SITE)) {
      if (m[2] === 'join' && !/socket$|^s$/i.test(m[1] ?? '')) continue; // path.join, array.join
      const arg = m[3].trim();
      let prefix = arg.match(LITERAL_ROOM)?.[1] ?? null;
      const call = arg.match(/^(\w+)\(/);
      if (!prefix && call && helpers.has(call[1])) prefix = helpers.get(call[1]);
      const id = arg.match(/^(\w+)\s*$/);
      if (!prefix && id && consts.has(id[1])) prefix = consts.get(id[1]);
      const reviewed = prefix ? null : REVIEWED_JOIN.get(`${rel} ${arg}`) ?? null;
      const status = !prefix ? (reviewed ? 'reviewed' : 'UNRESOLVED')
        : evicted.has(prefix) ? 'evicted' : NOT_SERVER_OWNED.has(prefix) ? 'not-server-owned' : 'OPEN';
      rows.push({ file: rel, arg: arg.replace(/\s+/g, ' ').slice(0, 60), prefix, status, reason: reviewed ?? (prefix ? NOT_SERVER_OWNED.get(prefix) ?? null : null) });
    }
  }
  return rows;
}

function render(rows) {
  const missing = rows.filter((r) => r.checks.length === 0 && !r.reviewed);
  const lines = [
    '# Tenant-isolation inventory (X-P9-I)',
    '',
    `Generated by \`node scripts/tenant-isolation-inventory.mjs\`. ${rows.length} routes carry a community id; ` +
      `${rows.length - missing.length} have a recognised membership/permission check or a reviewed reason; ` +
      `${missing.length} have NO recognised check.`,
    '',
    'Static evidence only: a listed check proves the code calls it, not that it is correct or reached on every path. ' +
      'NO_CHECK_FOUND is a review item, not a vulnerability verdict.',
    '',
    '| File | Method | Route | Checks found |',
    '|---|---|---|---|',
    ...rows.map((r) => `| ${r.file} | ${r.method} | \`${r.route}\` | ${r.checks.length ? r.checks.join(', ') : r.reviewed ? `reviewed: ${r.reviewed}` : '**NO_CHECK_FOUND**'} |`),
    '',
  ];
  const bodyRows = bodyQueryInventory();
  const sockets = socketInventory();
  const openSockets = sockets.filter((r) => r.checks.length === 0 && !r.reviewed);
  const joins = roomJoinInventory();
  const mounted = mountScopedInventory();
  const missingMounted = mounted.filter((r) => r.checks.length === 0 && !r.reviewed);
  const resource = resourceScopedInventory();
  const missingResource = resource.filter((r) => r.checks.length === 0 && !r.reviewed);
  const checkCell = (r) => (r.checks.length ? r.checks.join(', ') : r.reviewed ? `reviewed: ${r.reviewed}` : '**NO_CHECK_FOUND**');
  lines.push(
    '## Routes whose community id comes from the router mount (added 2026-12-20)',
    '',
    `${mounted.length} routes sit under a community-scoped mount prefix (\`/servers/:sid…\`, \`/channels/:channelId…\`) without ` +
      `naming the community id in their own path: ${mounted.filter((r) => r.checks.length).length} show a recognised check, ` +
      `${mounted.filter((r) => !r.checks.length && r.reviewed).length} carry a written reason, **${missingMounted.length} are open**. ` +
      'Mount prefixes are resolved from server/app/setupRoutes.ts and nested router.use() calls; routes already listed in the ' +
      'sections above (id in path or in body/query) are not repeated here.',
    '',
    '| File | Method | Full path | Checks found |',
    '|---|---|---|---|',
    ...mounted.map((r) => `| ${r.file} | ${r.method} | \`${r.path}\` | ${checkCell(r)} |`),
    '',
    '## Resource-scoped routes mounted outside a community prefix (added 2026-12-20)',
    '',
    `${resource.length} routes take a resource id (\`:threadId\`, \`:pid\`, \`:vmId\`, message \`:id\`, bridge \`:id\`, podcast ` +
      `\`:episodeId\`) and resolve it to its community inside the handler: ${resource.filter((r) => r.checks.length).length} show a ` +
      `recognised check, ${resource.filter((r) => !r.checks.length && r.reviewed).length} carry a written reason, ` +
      `**${missingResource.length} are open**.`,
    '',
    '| File | Method | Route | Resolves through | Checks found |',
    '|---|---|---|---|---|',
    ...resource.map((r) => `| ${r.file} | ${r.method} | \`${r.route}\` | ${r.scope} | ${checkCell(r)} |`),
    '',
  );
  lines.push(
    '## Socket.IO events',
    '',
    `${sockets.length} socket events read a community/channel id from the payload (commented-out code excluded): ` +
      `${sockets.filter((r) => r.checks.length).length} show a recognised gate (named authoriser, room or session-peer test, ` +
      `self-only comparison), ${sockets.filter((r) => !r.checks.length && r.reviewed).length} were read by hand and carry a ` +
      `written reason (own-state cleanup or a call into an authorising service), **${openSockets.length} are open**.`,
    '',
    '| File | Event | Gate found |',
    '|---|---|---|',
    ...sockets.map((r) => `| ${r.file} | \`${r.event}\` | ${r.checks.length ? r.checks.join(', ') : r.reviewed ? `reviewed: ${r.reviewed}` : '**OPEN — review**'} |`),
    '',
    '## Routes taking a community/channel id from the body or query',
    '',
    `${bodyRows.length} routes without an id in the path read one from the body or query: ${bodyRows.filter((r) => r.checks.length).length} show a recognised check (including scoping to the caller's own memberships), ${bodyRows.filter((r) => !r.checks.length && r.reviewed).length} carry a written reason, **${bodyRows.filter((r) => !r.checks.length && !r.reviewed).length} are open**. Detection covers req.body.x, req.query.x and destructuring from them; other forms (casts, helper parsers) can be missed.`,
    '',
    '| File | Method | Route | Checks found |',
    '|---|---|---|---|',
    ...bodyRows.map((r) => `| ${r.file} | ${r.method} | \`${r.route}\` | ${r.checks.length ? r.checks.join(', ') : r.reviewed ? `reviewed: ${r.reviewed}` : '**OPEN — review**'} |`),
    '',
    '## Room joins and membership revocation',
    '',
    `${joins.length} places where a server socket joins a room. Each room prefix is either removed from the user's open sockets ` +
      `on kick/ban/leave (read from server/lib/liveMembership.ts: ${[...evictedRoomPrefixes()].sort().join(', ')}), or is not ` +
      `owned by a community; ${joins.filter((r) => r.status === 'reviewed').length} use a variable read by hand. ` +
      `**${joins.filter((r) => r.status === 'OPEN' || r.status === 'UNRESOLVED').length} are open.** Static evidence: the ` +
      'eviction itself is exercised by the live-membership tests, not by this list.',
    '',
    '| File | Room argument | Prefix | Status |',
    '|---|---|---|---|',
    ...joins.map((r) => `| ${r.file} | \`${r.arg.replace(/\|/g, '\\|')}\` | ${r.prefix ?? '—'} | ${r.status === 'OPEN' || r.status === 'UNRESOLVED' ? `**${r.status}**` : r.status}${r.reason ? `: ${r.reason}` : ''} |`),
    '',
    '## Findings fixed during the review (2026-11-25)',
    '- **Podcast feeds** (`GET /api/podcast/:channelId/rss`, `feed.json`, no login): answered for any channel id with the channel ' +
      'name. Now only for channels that published an episode or saved podcast settings (tests/podcast-feed-optin.test.ts).',
    '- **`activity:join`**: said "no session" before authorising, revealing whether a session existed. Now authorises first ' +
      'and gives one answer (tests/activities-socket-ownership-branches.test.ts).',
    '- **`server:left`**: any authenticated user could make the server recompute and broadcast the member count of any ' +
      'server id. Now only for a server room the socket was actually in (tests/infra-handlers-behavior.test.ts).',
    '',
  );
  return { text: lines.join('\n'), missing, missingMounted, missingResource };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rows = inventory();
  const { text, missing, missingMounted, missingResource } = render(rows);
  const openJoins = roomJoinInventory().filter((r) => r.status === 'OPEN' || r.status === 'UNRESOLVED');
  const openTotal = missing.length + missingMounted.length + missingResource.length + openJoins.length;
  if (process.argv.includes('--check')) {
    for (const r of missing) console.error(`NO_CHECK_FOUND ${r.file} ${r.method} ${r.route}`);
    for (const r of missingMounted) console.error(`NO_CHECK_FOUND[mount] ${r.file} ${r.method} ${r.path}`);
    for (const r of missingResource) console.error(`NO_CHECK_FOUND[resource] ${r.file} ${r.method} ${r.route}`);
    for (const r of openJoins) console.error(`ROOM_JOIN_${r.status} ${r.file} ${r.arg}`);
    console.log(`TENANT_INVENTORY routes=${rows.length} missing=${missing.length} mount_missing=${missingMounted.length} resource_missing=${missingResource.length} open_room_joins=${openJoins.length}`);
    process.exit(openTotal ? 1 : 0);
  }
  fs.writeFileSync(path.join(root, 'docs', 'p7-p10-offline', 'TENANT-ISOLATION-INVENTORY.md'), text);
  console.log(`TENANT_INVENTORY routes=${rows.length} missing=${missing.length} mount_missing=${missingMounted.length} resource_missing=${missingResource.length}`);
  for (const r of missing) console.log(`NO_CHECK_FOUND ${r.file} ${r.method} ${r.route}`);
  for (const r of missingMounted) console.log(`NO_CHECK_FOUND[mount] ${r.file} ${r.method} ${r.path}`);
  for (const r of missingResource) console.log(`NO_CHECK_FOUND[resource] ${r.file} ${r.method} ${r.route}`);
}
