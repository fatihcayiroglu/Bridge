// server/tests/activity-page-serving.test.ts
//
// ════════════════════════════════════════════════════════════════════════════
// ACTIVITY SAYFASI SUNUMU — Round 8 Activities entegrasyonu (sunucu yarısı)
// ════════════════════════════════════════════════════════════════════════════
//
// KAPATILAN KUSUR:
//   1) CSP `frame-src: 'none'` — ActivityHostPanel'in same-origin iframe'i
//      tarayıcı tarafından engelleniyordu; activity başlatılamazdı.
//   2) `client/activities/<id>/index.html` satır içi <script>/<style>
//      blokları taşır; express.static nonce'suz gönderdiği için nonce
//      tabanlı CSP bu blokları ENGELLER — sayfa servis edilir ama
//      çalışmaz (Final20'deki /marketplace kusurunun birebir aynısı).
//
// Bu dosya GERÇEK createApp zinciriyle doğrular:
//   · frame-src artık 'self' (üçüncü taraf gömme hâlâ yasak),
//   · activity sayfası nonce enjekte edilerek gönderilir,
//   · katı kimlik doğrulama (nokta/`..`/boşluk reddi) ve yol sınırlaması,
//   · bilinmeyen activity 404.
//
// HTTP GET yalnız statik sayfayı döndürür; oturum yetkileri socket
// katmanındadır (handlers/activities.ts) — burada test edilmez.

process.env.JWT_SECRET      = 'test-jwt-secret-activity-page'.padEnd(64, 'a');
process.env.REFRESH_SECRET  = 'test-refresh-secret-activity-pg'.padEnd(64, 'b');
process.env.NODE_ENV        = 'test';
process.env.ALLOWED_ORIGINS = 'http://localhost:3000';
delete process.env.REDIS_URL;

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Application } from 'express';
import request from 'supertest';
import { createApp } from '../app/createApp';

const app = createApp().app;

/**
 * Ham HTTP isteği gönderir — node:http istek satırına `path` değerini
 * OLDUĞU GİBİ yazar; supertest/superagent'ın istemci tarafı URL
 * normalizasyonu (`..` çözümü) UYGULANMAZ. Sunucu tarafı dizin kaçışı
 * savunması ancak böyle ölçülür.
 */
async function rawGet(expressApp: Application, rawPath: string): Promise<{ status: number; body: string }> {
  const server = http.createServer(expressApp);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, res => {
        let body = '';
        res.on('data', (c: Buffer) => { body += c.toString('utf-8'); });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end();
    });
  } finally {
    server.close();
  }
}

describe('activity page serving (Round 8)', () => {
  it('CSP frame-src allows same-origin frames but stays otherwise strict', async () => {
    const res = await request(app).get('/activities/chess/index.html');
    expect(res.status).toBe(200);
    const csp = String(res.headers['content-security-policy'] ?? '');
    expect(csp).toContain("frame-src 'self'");
    expect(csp).not.toContain('frame-src *');
    // Üçüncü taraf gömme kasıtlı olarak kapalı kalır (watch-together
    // senkron arka ucu olmadan mount edilmez; YouTube istisnası YOK).
    expect(csp).not.toMatch(/frame-src[^;]*youtube/i);
    // Diğer sıkı direktifler korundu mu?
    expect(csp).toContain("object-src 'none'");
    expect(csp).toMatch(/script-src[^;]*'nonce-/);
    // Round 9: üçüncü taraf siteler HİÇBİR Bridge sayfasını gömemez.
    // Sayfalar sandbox'lı OPAK origin'de çalıştığından gönderim hedefi
    // referrer origin'i (fallback '*') olur; frame-ancestors 'self' kötü
    // niyetli gömücünün sayfamızı yüklemesini tarayıcı düzeyinde yasaklar
    // (clickjacking sertleştirmesi de aynı direktiften gelir).
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toMatch(/frame-ancestors[^;]*\*/);
  });

  it('injects a CSP nonce into inline <script> and <style> blocks', async () => {
    const res = await request(app).get('/activities/chess/index.html');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');

    const csp = String(res.headers['content-security-policy'] ?? '');
    const nonceMatch = csp.match(/'nonce-([A-Za-z0-9_-]+)'/);
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch![1];

    // Sunucu nonce'u enjekte etti: sayfadaki satır içi bloklar bu nonce'u
    // taşımalı (express.static ham dosyayı gönderseydi nonce OLMAZDI).
    expect(res.text).toMatch(new RegExp(`<script[^>]*nonce="${nonce}"`));
    expect(res.text).toMatch(new RegExp(`<style[^>]*nonce="${nonce}"`));
    // Ve nonce'suz satır içi script kalmamalı:
    expect(res.text).not.toMatch(/<script(?![^>]*nonce=)[^>]*>/);
  });

  it('serves draw-together page with the same nonce contract', async () => {
    const res = await request(app).get('/activities/draw-together/index.html');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/<script[^>]*nonce="/);
  });

  it('rejects malformed activity ids (no traversal, no extension, no spaces)', async () => {
    // NOT: supertest/superagent URL'yi istemci tarafında normalize eder
    // (`..` ve `%2E%2E` içeren yollar `/index.html`'ye düşer) — yani supertest
    // ile dizin kaçışı denemesi rotaya HİÇ ulaşmaz. Sunucunun KENDİ
    // savunmasını ölçmek için kaçış vakaları ham HTTP isteğiyle
    // (node:http, normalizasyon yok) gönderilir.
    for (const p of [
      '/activities/chess.js/index.html',   // uzantı
      '/activities/Chess/index.html',      // büyük harf
      '/activities/a%20b/index.html',      // boşluk
      '/activities//index.html',           // boş parametre
    ]) {
      const res = await request(app).get(p);
      expect(res.status).toBe(404);
    }

    // Ham soket: tarayıcı/test kütüphanesi normalizasyonu DEVRE DIŞI.
    for (const raw of [
      '/activities/../index.html',                       // ham `..` param
      '/activities/chess%2e%2e%2f%2e%2e/index.html',     // kodlanmış `../..`
      '/activities/%2e%2e%2f%2e%2e%2fserver/index.html', // kök dışına kaçış
    ]) {
      const res = await rawGet(app, raw);
      // Sunucu bu istekleri 404 ile sonlandırmalı; kimlik regex'i
      // (`^[a-z0-9][a-z0-9-]*$`) param değeri `..` / `chess../..` olduğu
      // için reddeder ve yol çözümüne hiç geçilmez.
      expect(res.status).toBe(404);
      expect(res.body).not.toMatch(/<html/i);
    }
  });

  it('returns 404 for an unknown but well-formed activity id', async () => {
    const res = await request(app).get('/activities/does-not-exist/index.html');
    expect(res.status).toBe(404);
  });

  it('sends the page with no-store cache semantics (nonce must not be cached)', async () => {
    const res = await request(app).get('/activities/chess/index.html');
    expect(res.status).toBe(200);
    const cache = String(res.headers['cache-control'] ?? '');
    expect(cache).toContain('no-store');
  });
});
