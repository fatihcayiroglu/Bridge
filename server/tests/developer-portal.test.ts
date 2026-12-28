// The public developer portal (D10-40-01): made from the server's own API description, every text escaped, no
// script, its style under the response's CSP nonce, and served at /developers by the real app.
process.env.JWT_SECRET      = 'test-jwt-secret-developer-portal'.padEnd(64, 'a');
process.env.REFRESH_SECRET  = 'test-refresh-secret-dev-portal'.padEnd(64, 'b');
process.env.NODE_ENV        = 'test';
process.env.ALLOWED_ORIGINS = 'http://localhost:3000';
process.env.INSTANCE_URL    = 'https://chat.example.org/some/path';
delete process.env.REDIS_URL;

import request from 'supertest';
import { anchorOf, areasOf, baseOf, escapeHtml, renderDeveloperPortal } from '../lib/developerPortal';
import { getSpec } from '../lib/swagger';
import { createApp } from '../app/createApp';

const spec = {
  info: { version: '9.9.9' },
  tags: [{ name: 'Bots', description: '**Bots** and\ntheir tokens' }, { name: 'Unused', description: 'x' }],
  paths: {
    '/bots/{id}': {
      get: { tags: ['Bots'], summary: 'Read a bot', operationId: 'getBot' },
      delete: { tags: ['Bots'], summary: 'Remove <a bot>', deprecated: true },
      parameters: [],
    },
    '/health': { get: { summary: 'Is it up', security: [] } },
    '/a': { post: { tags: ['Bots'], summary: 'x'.repeat(300), operationId: 'postA' } },
  },
};

describe('the portal page', () => {
  test('groups every operation by its first tag, with a stable order and a summary of one short line', () => {
    const areas = areasOf(spec);
    expect(areas.map((a) => a.tag)).toEqual(['Bots', 'Other']);
    expect(areas[0]!.description).toBe('Bots and');
    expect(areas[0]!.operations.map((o) => `${o.method} ${o.path}`)).toEqual(['POST /a', 'GET /bots/{id}', 'DELETE /bots/{id}']);
    expect(areas[0]!.operations[0]!.summary).toHaveLength(140);
    expect(areas[0]!.operations[2]).toMatchObject({ deprecated: true, operationId: 'delete_bots-id' });
    expect(areas[1]!.operations[0]).toMatchObject({ open: true, operationId: 'get_health' });
    expect(areasOf({})).toEqual([]);
  });

  test('says only the address of the installation, and a placeholder for anything that is not one', () => {
    expect(baseOf('https://chat.example.org/x?y=1')).toBe('https://chat.example.org');
    for (const bad of [undefined, '', 'javascript:alert(1)', 'https://u:p@host.example', 'not a url', 7]) expect(baseOf(bad)).toBe('https://your-bridge.example');
    expect(escapeHtml(`<a href="x">'&`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
    expect(anchorOf('  AI & Bots ')).toBe('ai-bots');
    expect(anchorOf('!!!')).toBe('x');
  });

  test('escapes every text, has no script, and puts the nonce on its one style', () => {
    const html = renderDeveloperPortal(spec, { origin: 'https://chat.example.org', nonce: 'n0nce"x' });
    expect(html).not.toMatch(/<script/i);
    expect(html.match(/<style/g)).toHaveLength(1);
    expect(html).toContain('<style nonce="n0nce&quot;x">');
    expect(html).toContain('Remove &lt;a bot&gt;');
    expect(html).not.toContain('<a bot>');
    expect(html).toContain('version 9.9.9: 4 operations in 2 areas');
    expect(html).toContain('<code>/api/v1/bots/{id}</code>');
    expect(html).toContain('href="/api/docs/#/Bots/getBot"');
    expect(html).toContain('no sign-in');
    expect(html).toContain('deprecated');
    expect(html).toContain('curl https://chat.example.org/api/v1/health');
    // Both SDKs, with this installation's address in their examples.
    expect(html).toContain('bridge_bot::Bot::new("https://chat.example.org", token)');
    expect(html).toContain("serverUrl: 'https://chat.example.org'");
  });

  test('the real description gives a page with every operation of the API', () => {
    const real = getSpec();
    const operations = Object.values(real.paths).reduce((n, item) =>
      n + ['get', 'post', 'put', 'patch', 'delete'].filter((m) => (item as Record<string, unknown>)[m]).length, 0);
    const html = renderDeveloperPortal(real as never, { origin: undefined, nonce: 'n' });
    expect(html).toContain(`${operations} operations`);
    expect((html.match(/<tr><td><span class="m">/g) ?? []).length).toBe(operations);
  });
});

describe('GET /developers', () => {
  const app = createApp().app;

  test('is served to anybody, with the response nonce on the style and the installation address in the examples', async () => {
    const res = await request(app).get('/developers').expect(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    const csp = String(res.headers['content-security-policy'] ?? '');
    const nonce = /nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(res.text).toContain(`<style nonce="${nonce}">`);
    expect(res.text).toContain('https://chat.example.org/api/v1');
    expect(res.text).not.toContain('some/path');
    const again = await request(app).get('/developers').expect(200);
    const second = /nonce-([^']+)'/.exec(String(again.headers['content-security-policy'] ?? ''))?.[1];
    expect(second).not.toBe(nonce);
    expect(again.text).toContain(`<style nonce="${second}">`);
  });
});
