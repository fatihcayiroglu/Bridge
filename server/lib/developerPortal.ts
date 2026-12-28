// server/lib/developerPortal.ts — the public developer portal of an installation (D10-40-01), served at /developers.
//
// One page, made from the same OpenAPI description the server is checked against (server/generated/openapi.json),
// so that it cannot say something the API does not do: how to start, how to sign requests, versions, limits, errors,
// bots and webhooks, the SDK, a sandbox to try things in, and every operation by area with its method and path.
// The interactive reference stays at /api/docs; the raw description at /api/docs/spec.json.
//
// Nothing of the installation goes in but its own address and the version of its API. The page has no script; its
// one style element carries the response's CSP nonce. Every text from the description is escaped.

export interface PortalOperation { method: string; path: string; summary: string; operationId: string; deprecated: boolean; open: boolean }
export interface PortalArea { tag: string; description: string; operations: PortalOperation[] }

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

export const escapeHtml = (v: unknown): string => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** An anchor id from any text: letters, digits and dashes. */
export const anchorOf = (v: string): string => v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x';

/** First line of a text, at most `max` characters, without Markdown emphasis. */
const firstLine = (v: unknown, max = 160): string => {
  const line = String(v ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const plain = line.replace(/\*\*|__|`/g, '');
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
};

type Spec = {
  info?: { version?: unknown };
  tags?: Array<{ name?: unknown; description?: unknown }>;
  paths?: Record<string, Record<string, unknown>>;
  security?: unknown[];
};

/** Every operation grouped by its first tag, areas and operations in a stable order. */
export function areasOf(spec: Spec): PortalArea[] {
  const described = new Map<string, string>();
  for (const t of spec.tags ?? []) if (typeof t?.name === 'string') described.set(t.name, firstLine(t.description, 200));
  const areas = new Map<string, PortalOperation[]>();
  for (const [path, item] of Object.entries(spec.paths ?? {})) {
    for (const method of METHODS) {
      const op = item?.[method] as { tags?: unknown; summary?: unknown; operationId?: unknown; deprecated?: unknown; security?: unknown } | undefined;
      if (!op || typeof op !== 'object') continue;
      const tag = Array.isArray(op.tags) && typeof op.tags[0] === 'string' ? op.tags[0] : 'Other';
      const list = areas.get(tag) ?? [];
      list.push({
        method: method.toUpperCase(), path, summary: firstLine(op.summary, 140),
        operationId: typeof op.operationId === 'string' ? op.operationId : `${method}_${anchorOf(path)}`,
        deprecated: op.deprecated === true,
        // An operation that says `security: []` needs no sign-in.
        open: Array.isArray(op.security) && op.security.length === 0,
      });
      areas.set(tag, list);
    }
  }
  return [...areas.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([tag, operations]) => ({
      tag, description: described.get(tag) ?? '',
      operations: operations.sort((a, b) => a.path.localeCompare(b.path) || METHODS.indexOf(a.method.toLowerCase() as never) - METHODS.indexOf(b.method.toLowerCase() as never)),
    }));
}

/** The address the page shows for this installation: https or http and a host, nothing else; otherwise a placeholder. */
export function baseOf(origin: unknown): string {
  if (typeof origin !== 'string') return 'https://your-bridge.example';
  try {
    const u = new URL(origin);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return 'https://your-bridge.example';
    return u.origin;
  } catch { return 'https://your-bridge.example'; }
}

const STYLE = `
:root{color-scheme:light dark;--fg:#1d2025;--muted:#5c6370;--bg:#fff;--panel:#f4f5f7;--line:#dde0e5;--accent:#1769aa}
@media (prefers-color-scheme:dark){:root{--fg:#e4e6eb;--muted:#a0a6b0;--bg:#16181c;--panel:#1f2227;--line:#2f333a;--accent:#5fb0ff}}
*{box-sizing:border-box}body{margin:0;font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);background:var(--bg)}
a{color:var(--accent)}a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
header,main,footer{max-width:960px;margin:0 auto;padding:0 20px}header{padding-top:32px}
h1{font-size:30px;margin:0 0 6px}h2{margin:40px 0 10px;font-size:22px}h3{margin:22px 0 6px;font-size:17px}
p,li{color:var(--fg)}.muted{color:var(--muted)}
nav ul{display:flex;flex-wrap:wrap;gap:6px 14px;padding:0;list-style:none}
pre,code{font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
pre{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px;overflow-x:auto}
code{background:var(--panel);border-radius:4px;padding:1px 4px}pre code{background:none;padding:0}
table{border-collapse:collapse;width:100%;font-size:14px}td,th{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
.m{font:600 12px ui-monospace,monospace;padding:2px 6px;border-radius:4px;background:var(--panel);border:1px solid var(--line)}
.tag{font-size:12px;color:var(--muted)}details{border-top:1px solid var(--line);padding:6px 0}summary{cursor:pointer;font-weight:600}
footer{padding:40px 20px;color:var(--muted);font-size:14px}`;

/** The whole page. `nonce` is the response's CSP nonce, `origin` this installation's address. */
export function renderDeveloperPortal(spec: Spec, opts: { origin: unknown; nonce: string }): string {
  const base = baseOf(opts.origin);
  const version = escapeHtml(typeof spec.info?.version === 'string' ? spec.info.version : '');
  const areas = areasOf(spec);
  const count = areas.reduce((n, a) => n + a.operations.length, 0);
  const b = escapeHtml(base);
  const reference = areas.map((area) => `
<details id="${escapeHtml(`area-${anchorOf(area.tag)}`)}"><summary>${escapeHtml(area.tag)} <span class="tag">${area.operations.length}</span></summary>
${area.description ? `<p class="muted">${escapeHtml(area.description)}</p>` : ''}
<table><thead><tr><th scope="col">Method</th><th scope="col">Path</th><th scope="col">What it does</th></tr></thead><tbody>
${area.operations.map((op) => `<tr><td><span class="m">${escapeHtml(op.method)}</span></td><td><a href="/api/docs/#/${encodeURIComponent(area.tag)}/${encodeURIComponent(op.operationId)}"><code>/api/v1${escapeHtml(op.path)}</code></a></td><td>${escapeHtml(op.summary)}${op.open ? ' <span class="tag">no sign-in</span>' : ''}${op.deprecated ? ' <span class="tag">deprecated</span>' : ''}</td></tr>`).join('\n')}
</tbody></table></details>`).join('\n');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bridge for developers</title><meta name="description" content="Build bots, integrations and apps on this Bridge installation.">
<style nonce="${escapeHtml(opts.nonce)}">${STYLE}</style></head>
<body>
<header><h1>Bridge for developers</h1>
<p class="muted">The API of <code>${b}</code>, version ${version}: ${count} operations in ${areas.length} areas.</p>
<nav aria-label="On this page"><ul>
<li><a href="#start">Start</a></li><li><a href="#auth">Signing requests</a></li><li><a href="#versions">Versions</a></li>
<li><a href="#limits">Limits and errors</a></li><li><a href="#bots">Bots</a></li><li><a href="#webhooks">Webhooks</a></li>
<li><a href="#sandbox">Sandbox</a></li><li><a href="#reference">Reference</a></li></ul></nav></header>
<main>
<h2 id="start">Start</h2>
<p>Every request goes to <code>${b}/api/v1</code> and speaks JSON. The whole description is in OpenAPI 3.1 at
<a href="/api/docs/spec.json"><code>/api/docs/spec.json</code></a>; <a href="/api/docs/">/api/docs</a> lets you try each operation.</p>
<pre><code>curl ${b}/api/v1/health</code></pre>

<h2 id="auth">Signing requests</h2>
<h3>As a person</h3>
<p>Sign in with <code>POST /api/v1/login</code>. The answer holds an access token that lasts 15 minutes; send it as
<code>Authorization: Bearer &lt;token&gt;</code>. <code>POST /api/v1/refresh</code> gives a new one from the refresh cookie.
A step that changes the account or its security may ask for fresh proof first: a <code>403</code> with
<code>STEP_UP_REQUIRED</code> and the step it is for.</p>
<h3>As a bot</h3>
<p>The owner of a community makes a bot and sees its token once. Send it as <code>Authorization: Bot &lt;token&gt;</code>.
A bot does only what its scopes and the community's roles let it do.</p>
<pre><code>curl -H "Authorization: Bot $BRIDGE_BOT_TOKEN" ${b}/api/v1/bots/me</code></pre>
<p>Never put a token in a URL, a repository or a client that others can read; take it out and make a new one if it was seen.</p>

<h2 id="versions">Versions</h2>
<p><code>/api/v1</code> is the version to use. The same routes under <code>/api</code> still answer but say
<code>Deprecation: true</code> and point to <code>/api/v1</code> in a <code>Link</code> header. What changes in each release is in the
repository's <code>CHANGELOG.md</code>.</p>

<h2 id="limits">Limits and errors</h2>
<p>Each answer says how much is left: <code>X-RateLimit-Limit</code>, <code>X-RateLimit-Remaining</code> and
<code>X-RateLimit-Reset</code> (seconds since 1970). Over the limit the answer is <code>429</code> with <code>Retry-After</code>
in seconds: wait that long, then try once more.</p>
<p>An error is JSON with <code>error</code> and often <code>code</code>; where there is a code, a program goes by it, not by
the words.
<code>401</code> means sign in again, <code>403</code> not allowed, <code>404</code> not there or not yours to see, <code>409</code>
a conflict with the state, <code>503</code> a part that is not available right now.</p>

<h2 id="bots">Bots</h2>
<p>The <code>bridge-bot-sdk</code> package (in the repository's <code>bot-sdk/</code>) connects, receives events and answers commands:</p>
<pre><code>const { BridgeBot } = require(&#39;bridge-bot-sdk&#39;);
const bot = new BridgeBot({ token: process.env.BRIDGE_BOT_TOKEN, serverUrl: '${b}' });
bot.command('ping', { description: 'Answers pong', handler: async (ctx) =&gt; ctx.reply('pong') });
await bot.connect();</code></pre>
<p>In Rust, the <code>bridge-bot</code> crate (the repository's <code>rust/bridge-bot/</code>) does the same, and checks outgoing
webhooks too:</p>
<pre><code>let bot = bridge_bot::Bot::new("${b}", token)?;
bot.register_commands(&amp;[bridge_bot::Command::new("ping", "Answers pong")]).await?;
let mut events = bot.connect().await?;
while let Some(event) = events.next().await {
    if let bridge_bot::BotEvent::Command(call) = event {
        bot.reply(&amp;call.message_id, "pong").await?;
    }
}</code></pre>

<h2 id="webhooks">Webhooks</h2>
<p><strong>Incoming:</strong> a channel's webhook posts a message from outside with its address and secret, no account needed.
<strong>Outgoing:</strong> a community can send its events to an address of yours. Each delivery is signed:
<code>X-Bridge-Signature: sha256=&lt;hex&gt;</code> is the HMAC-SHA256 of the raw body with the webhook's secret. Compare it in
constant time before you trust the body (<code>bridge_bot::webhook::Verifier</code> does, with the time and a replay).</p>

<h2 id="sandbox">Sandbox</h2>
<p>Try things on an installation of your own, never on one where people talk. In a checkout of the repository, after
<code>npm run build</code>, <code>npm run sandbox</code> starts one on this computer with its own database, Redis and files,
fills it with two made-up people, a community and a bot, and prints their sign-ins and the bot's token. It listens on
127.0.0.1 only. Ctrl-C stops it and deletes everything; <code>--keep</code> keeps the data.</p>
<pre><code>npm run build
npm run sandbox</code></pre>

<h2 id="reference">Reference</h2>
<p class="muted">Every operation, by area. Paths are under <code>${b}/api/v1</code>; a link opens it in the interactive reference.</p>
${reference}
</main>
<footer>Made from the API description of this installation. Version ${version}.</footer>
</body></html>`;
}
