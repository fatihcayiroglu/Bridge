// P10 (2026-12-10): adversarial privacy tests for lib/personalDataFilters.ts. Each case feeds a row or text an
// attacker, a careless client or a future schema change could produce, and checks that only allowlisted, scrubbed
// fields come out.
import {
  exportClientErrorReport, exportFederatedActivity, exportFederatedFollower, exportFederatedMessageReceived,
  exportFederatedReaction, exportNotificationReceived, filteredSelect, readFilteredPersonalData,
  redactDiagnosticText, safePublicUrl, FILTERED_EXPORT_SOURCES,
} from '../lib/personalDataFilters';

describe('redactDiagnosticText', () => {
  const cases: Array<[string, string, string]> = [
    ['JWT', 'failed eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_part-1 here', '[token]'],
    ['bearer header', 'Authorization: Bearer abc.def-ghi', '[redacted]'],
    ['basic credentials', 'Basic dXNlcjpwYXNz', 'Basic [token]'],
    ['URL with query secret', 'GET https://api.example/v1?access_token=s3cr3t failed', '[url]'],
    ['non-http scheme', 'postgres://bridge:pw@db.internal:5432/bridge', '[url]'],
    ['key=value secret', 'refresh_token=abc123; path=/', 'refresh_token=[redacted]'],
    ['JSON secret', '{"password":"hunter2","x":1}', '"password":[redacted]'],
    ['single-quoted key', "{'api_key': 'abc123'}", "'api_key': [redacted]"],
    ['quoted secret', "apiKey: 'k-123'", 'apiKey: [redacted]'],
    ['cookie', 'cookie=connect.sid%3Dabc', 'cookie=[redacted]'],
    ['e-mail', 'user alice@example.org not found', '[email]'],
    ['IPv4', 'connect to 10.20.30.40 refused', '[ip]'],
    ['IPv6', 'from 2001:db8:85a3::8a2e:370:7334', '[ip]'],
    ['unix path', 'at /home/bridge/server/dist/app.js:10:5', '[path]'],
    ['windows path', 'at C:\\Users\\alice\\bridge\\app.js', '[path]'],
    ['long opaque string', 'sess 0123456789abcdef0123456789abcdef01', '[token]'],
  ];
  it.each(cases)('removes a %s', (_name, input, marker) => {
    const out = redactDiagnosticText(input);
    expect(out).toContain(marker);
    for (const secret of ['s3cr3t', 'hunter2', 'k-123', 'abc123', 'alice@', '10.20.30.40', '8a2e', '/home/bridge', 'alice\\bridge',
      'dXNlcjpwYXNz', 'pw@db', 'eyJzdWIi', '0123456789abcdef0123']) {
      expect({ secret, leaked: out.includes(secret) }).toEqual({ secret, leaked: false });
    }
  });

  it('keeps ordinary diagnostic text', () => {
    expect(redactDiagnosticText("TypeError: Cannot read properties of undefined (reading 'map')"))
      .toBe("TypeError: Cannot read properties of undefined (reading 'map')");
  });

  it('drops control characters, bounds the length and refuses non-strings', () => {
    expect(redactDiagnosticText('a\u0000b\u001bc')).toBe('abc');
    // Ordinary words (a single 10,000-character run is an opaque token and becomes "[token]").
    expect(redactDiagnosticText('ab '.repeat(5_000))).toHaveLength(500);
    expect(redactDiagnosticText('x'.repeat(10_000))).toBe('[token]');
    expect(redactDiagnosticText({ toString: () => 'password=x' })).toBe('');
    expect(redactDiagnosticText(null)).toBe('');
  });
});

describe('safePublicUrl', () => {
  it('keeps only scheme, host and path of http(s) URLs', () => {
    expect(safePublicUrl('https://user:pw@remote.example/users/bob?token=1#frag')).toBe('https://remote.example/users/bob');
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'not a url', 42, null, `https://x/${'a'.repeat(3000)}`]) {
      expect(safePublicUrl(bad)).toBeNull();
    }
  });
});

describe('filtered records keep only allowlisted fields', () => {
  it('client error report: no value of IP, user agent, URL, stack, line or user id; unknown source and language refused', () => {
    const out = exportClientErrorReport({ _id: 'e', type: 'x'.repeat(100), message: 'ok', source: 'https://evil/x.js', lang: 'en"><script>',
      ip: '198.51.100.1', user_agent: 'UA', url: 'https://x', stack: 'S', line: 1, col: 2, user_id: 'me', created_at: 'not-a-number',
      has_ip: true, has_stack: 'true' });
    expect(out).toEqual({ id: 'e', type: 'x'.repeat(24), source: 'other', message: 'ok', language: null, createdAt: null, withheld: ['ip'] });
  });

  it('sent activity: only the own note fields, never signatures, keys, @context or unknown fields', () => {
    const out = exportFederatedActivity({ _id: 'a', actorUserId: 'me', type: 'Create', activityId: 'https://h/a', publishedAt: 1,
      claimOwner: 'w', lastError: 'e', activity: { '@context': 'c', signature: 'S', publicKey: 'P', object: {
        id: 'https://h/n', type: 'Note', content: 'mine', attributedTo: 'https://h/u', proof: 'X', to: ['javascript:x', 'as:Public'] } } }, 'me');
    expect(out).toEqual({ id: 'a', direction: 'sent', type: 'Create', activityId: 'https://h/a', noteId: null, publishedAt: 1,
      note: { id: 'https://h/n', type: 'Note', content: 'mine', summary: null, sensitive: false, inReplyTo: null, published: null,
        updated: null, to: ['https://www.w3.org/ns/activitystreams#Public'], cc: [] } });
    // A Delete carries only the object id; a malformed document exports no note.
    expect(exportFederatedActivity({ actorUserId: 'me', activity: { object: 'https://h/n?x=1' } }, 'me').note).toEqual({ id: 'https://h/n' });
    expect(exportFederatedActivity({ actorUserId: 'me', activity: [1, 2] }, 'me').note).toBeNull();
    expect(exportFederatedActivity({ actorUserId: 'me', activity: 'raw' }, 'me').note).toBeNull();
  });

  it('received activity: only who and when; another local user id and the remote document are never exported', () => {
    const out = exportFederatedActivity({ _id: 'r', targetUserId: 'me', actorUserId: 'local-other', actorUrl: 'https://r/u?k=1',
      type: 'Like', activity: { object: { content: 'theirs' } }, createdAt: 3 }, 'me');
    expect(out).toEqual({ id: 'r', direction: 'received', type: 'Like', activityId: null, noteId: null,
      remoteActorUrl: 'https://r/u', receivedAt: 3, withheld: ['activityDocument'] });
  });

  it('follower, reactions and received messages carry no inbox, content, attachments or local ids', () => {
    expect(exportFederatedFollower({ _id: 'f', actorUrl: 'https://r/u', actorInbox: 'https://r/inbox', targetUserId: 'me', createdAt: 1 }))
      .toEqual({ id: 'f', remoteActorUrl: 'https://r/u', activityId: null, accepted: null, followedAt: 1 });
    expect(exportFederatedReaction({ _id: 'l', fromUserId: 'me', targetUserId: 'x', actorUrl: 'https://h/me', objectUrl: 'https://r/n', createdAt: 1 }, 'me'))
      .toEqual({ id: 'l', direction: 'sent', objectUrl: 'https://r/n', activityId: null, createdAt: 1 });
    expect(exportFederatedMessageReceived({ _id: 'm', actorUrl: 'https://r/u', content: 'secret', summary: 's', attachments: ['a'],
      visibility: 'followers', channelId: 'c', createdAt: 2 }))
      .toEqual({ id: 'm', remoteActorUrl: 'https://r/u', noteId: null, inReplyTo: null, visibility: null, published: null,
        receivedAt: 2, withheld: ['content'] });
  });

  it('received notification: no actor, note URL or activity id', () => {
    expect(exportNotificationReceived({ _id: 'n', type: 'dm', read: 'yes', actorId: 'x', actorUrl: 'https://r/u', noteUrl: 'https://r/n',
      activityId: 'https://r/a', dmId: 'd', createdAt: 4, has_actorUrl: true }))
      .toEqual({ id: 'n', type: 'dm', read: false, serverId: null, channelId: null, dmId: 'd', messageId: null, createdAt: 4, withheld: ['actor'] });
  });
});

describe('filtered SQL', () => {
  it('selects only allowlisted columns that exist, and presence flags instead of values', () => {
    const sql = filteredSelect(new Set(['_id', 'type', 'ip', 'stack']), ['_id', 'type', 'message'], ['ip', 'url']);
    expect(sql).toBe('"_id", "type", (nullif(btrim("ip"::text), \'\') IS NOT NULL) AS "has_ip"');
  });

  it('reads nothing from a table without a scope column, and binds the caller id otherwise', async () => {
    const calls: Array<[string, unknown[] | undefined]> = [];
    const p = { query: async <T>(sql: string, params?: unknown[]) => { calls.push([sql, params]); return { rows: [] as T[] }; } };
    const cols: Record<string, string[]> = {
      client_error_events: ['_id', 'type', 'message'],             // no user_id: never queried
      notifications: ['_id', 'userId', 'type', 'actorId'],
      ap_likes: ['_id', 'fromUserId', 'targetUserId', 'objectUrl'],
    };
    const out = await readFilteredPersonalData(p, new Set(Object.keys(cols)), async t => new Set(cols[t] ?? []), "me' OR '1'='1");
    expect(Object.keys(out).sort()).toEqual(FILTERED_EXPORT_SOURCES.map(s => s.key).sort());
    expect(calls.map(([sql]) => sql)).toEqual([
      'SELECT "_id", "fromUserId", "targetUserId", "objectUrl" FROM "ap_likes" WHERE "fromUserId" = $1 OR "targetUserId" = $1 LIMIT 50000',
      'SELECT "_id", "type", (nullif(btrim("actorId"::text), \'\') IS NOT NULL) AS "has_actorId" FROM "notifications" WHERE "userId" = $1 LIMIT 50000',
    ]);
    // The id is a bound parameter, never part of the SQL text.
    for (const [sql, params] of calls) { expect(sql).not.toContain("'1'='1"); expect(params).toEqual(["me' OR '1'='1"]); }
  });
});
