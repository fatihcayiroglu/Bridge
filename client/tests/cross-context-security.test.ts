import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const CLIENT = path.resolve(__dirname, '..');
const read = (...parts: string[]) => fs.readFileSync(path.join(CLIENT, ...parts), 'utf8');

describe('cross-context security boundaries', () => {
  // watch-together hâlâ same-origin sözleşmesiyle taşınır (mount edilmez;
  // konak onu açmaz). chess / draw-together Round 9'da OPAK origin'e
  // geçti: konak sandbox="allow-scripts" (allow-same-origin YOK) ile gömer,
  // sayfa location.origin === "null" altında çalışır. Güvenlik sınırı
  // origin karşılaştırmasından KAYNAK KİMLİĞİNE (e.source === parent)
  // taşındı; gönderim hedefi embedder origin'inin document.referrer'dan
  // türetilmişidir (referrer tükenemezse '*' — veri oyun verisidir, sır
  // değildir; sunucu CSP frame-ancestors 'self' kötü niyetli gömmeyi
  // tarayıcı düzeyinde yasaklar).
  it('watch-together accepts Bridge control messages only from its same-origin parent', () => {
    const src = read('activities', 'watch-together', 'index.html');
    expect(src).toContain('if (e.source !== parent || e.origin !== location.origin) return;');
    expect(src).toContain('parent.postMessage(message, location.origin);');
    expect(src).not.toMatch(/parent\.postMessage\([^;]*,\s*['"]\*['"]\s*\)/s);
  });

  it.each(['chess', 'draw-together'])(
    '%s accepts Bridge control messages only from its embedder parent (opak origin, Round 9)',
    (activity) => {
      const src = read('activities', activity, 'index.html');
      // 1) KAYNAK KİMLİĞİ — mesaj YALNIZ parent penceresinden:
      expect(src).toContain('if (e.source !== parent) return;');
      // 2) Origin karşılaştırması artık location.origin İLE YAPILMAZ
      //    (opak origin altında o "null" dizgesidir ve her mesajı düşürürdü):
      expect(src).not.toMatch(/e\.origin !== location\.origin/);
      // 3) Gönderim hedefi referrer'dan türetilen origin'dir; koşullu
      //    '*' fallback koşulludur (referrer tükenemezse) — koşulsuz sabit
      //    '*' DEĞİL:
      expect(src).toContain('function bridgeTargetOrigin()');
      expect(src).toContain('parent.postMessage(message, bridgeTargetOrigin());');
      expect(src).not.toMatch(/parent\.postMessage\([^;]*,\s*['"]\*['"]\s*\)/s);
    },
  );

  it('service worker constrains notification navigation and never owns credential-bearing outbox replay', () => {
    const src = read('sw.ts');
    expect(src).toContain('url.origin !== worker.location.origin');
    expect(src).toContain("url.protocol !== 'http:' && url.protocol !== 'https:'");
    expect(src).not.toContain('safeSameOriginUrl(data.url, { apiOnly: true })');
    expect(src).not.toContain('bridge-outbox');
    expect(src).toContain("syncEvent.tag === LOCAL_FIRST_SYNC_TAG");
    expect(src).toContain("client.postMessage({ type: 'SW_LOCAL_FIRST_REPLAY', reason })");
    expect(src).not.toMatch(/url:\s*data\.url\b/);
  });

  it("marks the service worker's answer to a failed API fetch so the page can tell it from a server 503", () => {
    const src = read('sw.ts');
    const start = src.indexOf("if (url.pathname.startsWith('/api/')) {");
    const offline = src.slice(start, src.indexOf('caches.match(event.request)', start));
    expect(offline).toContain("JSON.stringify({ error: 'offline'");
    expect(offline).toContain("headers:    { 'Content-Type': 'application/json', 'X-Bridge-Offline': '1' }");
    expect(read('js', 'core', 'api-error.ts')).toContain("response.headers.get('X-Bridge-Offline') === '1'");
  });

  it('keeps no address of a page that may carry a secret, such as the link of a reset mail', () => {
    const src = read('sw.ts');
    expect(src).toContain("const secret = event.request.mode === 'navigate' && url.search !== '';");
    expect(src).toContain("if (response.status === 200 && response.type === 'basic' && !secret) {");
  });

  it('keeps a network-first copy of the Socket.IO client script only, never of the transport', () => {
    const src = read('sw.ts');
    const block = src.slice(src.indexOf("url.pathname === '/socket.io/socket.io.js'"), src.indexOf("if (url.pathname.startsWith('/socket.io/')) return;"));
    expect(block).toContain('event.respondWith(fetch(event.request).then(');
    expect(block).toContain('.catch(async (): Promise<Response> => (await caches.match(event.request))');
    expect(src.indexOf("url.pathname === '/socket.io/socket.io.js'"))
      .toBeLessThan(src.indexOf("if (url.pathname.startsWith('/socket.io/')) return;"));
  });

  it('built service-worker runtime ignores legacy outbox injection and wakes only page replay owners', async () => {
    const runtime = read('sw.js');
    const handlers = new Map<string, (event: any) => void>();
    const opened: string[] = [];
    const clientMessages: unknown[] = [];
    let databaseOpens = 0;
    let windowClients: Array<{ postMessage(message: unknown): void }> = [];

    const indexedDB = {
      open: () => {
        databaseOpens++;
        const request: any = {};
        queueMicrotask(() => request.onerror?.());
        return request;
      },
    };
    const worker = {
      location: { origin: 'https://bridge.test' },
      addEventListener: (type: string, handler: (event: any) => void) => handlers.set(type, handler),
      clients: {
        matchAll: async () => windowClients,
        openWindow: async (url: string) => { opened.push(url); return null; },
        claim: async () => undefined,
      },
      registration: {
        getNotifications: async () => [],
        showNotification: async () => undefined,
      },
      skipWaiting: async () => undefined,
    };

    vm.runInNewContext(runtime, {
      self: worker,
      URL,
      indexedDB,
      queueMicrotask,
      setTimeout,
      clearTimeout,
    });

    const message = handlers.get('message');
    expect(message).toBeTypeOf('function');
    message?.({
      data: {
        type: 'OUTBOX_ADD',
        url: 'https://bridge.test/api/messages',
        body: { content: 'must not be queued' },
        token: 'secret',
      },
    });
    for (let i = 0; i < 3; i++) await Promise.resolve();
    expect(databaseOpens).toBe(0);

    const sync = handlers.get('sync');
    expect(sync).toBeTypeOf('function');
    windowClients = [{ postMessage: (value: unknown) => { clientMessages.push(value); } }];
    let completion: Promise<unknown> = Promise.resolve();
    sync?.({
      tag: 'bridge-local-first-replay',
      waitUntil: (value: Promise<unknown>) => { completion = value; },
    });
    await completion;
    expect(clientMessages).toContainEqual({
      type: 'SW_LOCAL_FIRST_REPLAY',
      reason: 'background-sync',
    });

    windowClients = [];
    const notificationClick = handlers.get('notificationclick');
    expect(notificationClick).toBeTypeOf('function');
    const click = async (url: string): Promise<void> => {
      let clickCompletion: Promise<unknown> = Promise.resolve();
      notificationClick?.({
        action: '',
        notification: { data: { url }, close: () => undefined },
        waitUntil: (value: Promise<unknown>) => { clickCompletion = value; },
      });
      await clickCompletion;
    };
    await click('https://evil.example/phish');
    await click('https://bridge.test/channels/one?focus=2#message');
    expect(opened).toEqual(['/', '/channels/one?focus=2#message']);
  });

  it.each(['index.html', 'index.dist.html'])(
    '%s revalidates service-worker notification URLs before navigation',
    (name) => {
      const src = read(name);
      expect(src).toContain("target.origin !== window.location.origin");
      expect(src).toContain("target.protocol !== 'http:' && target.protocol !== 'https:'");
      expect(src).not.toContain('window.location.href = e.data.url');
    },
  );
});
