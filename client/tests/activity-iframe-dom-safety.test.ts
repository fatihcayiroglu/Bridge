import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const CLIENT = path.resolve(__dirname, '..');
const read = (name: string) => fs.readFileSync(path.join(CLIENT, 'activities', name, 'index.html'), 'utf8');

describe('standalone activity participant DOM safety', () => {
  it.each(['watch-together', 'draw-together'])('%s escapes participant initials and constrains avatar colors', (name) => {
    const src = read(name);
    expect(src).toMatch(/function safeColor\(value\)/);
    expect(src).toMatch(/\^#\[0-9a-f\]\{3,8\}\$/i);
    expect(src).toMatch(/escHtml\(\(p\.(?:name|displayName)\s*\|\|\s*'\?'\)\[0\]\.toUpperCase\(\)\)/);
    expect(src).not.toMatch(/style="background:\$\{p\.color/);
  });

  it('draw-together also normalizes the cursor CSS custom property', () => {
    const src = read('draw-together');
    expect(src).toContain('--cursor-color:${safeColor(cur.color)}');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// ROUND 9 — OPAK ORIGIN (sandbox) PROTOKOL SÖZLEŞMESİ
//
// KONAK artık iframe'i `sandbox="allow-same-origin"` OLMADAN gömer (bkz.
// activity-host-svelte.test.ts — same-origin içerikte o bayrak izolasyonu
// kendi kendine yenilgiye uğratıyordu). Bunun sonucu olarak sayfa OPAK
// origin'de çalışır: `location.origin` artık "null" DİZGESİDİR. Bu blok,
// sayfaların protokolü opak origin altında DOĞRU kurduğunu kaynak düzeyinde
// doğrular (sayfalar jsdom'da yüklenmez; kural tabanlı sözleşme testi).
// ═════════════════════════════════════════════════════════════════════════════
describe('standalone activity sandbox protocol (Round 9: opak origin uyumu)', () => {
  it.each(['chess', 'draw-together'])('%s embedder origin ini referrer dan türetir; location.origin hedeflemez', (name) => {
    const src = read(name);
    // Gönderim hedefi referrer'dan türetilen origin'dir (tükenemezse '*'
    // fallback — veri oyun durumu verisidir, sır değildir; sunucu CSP
    // frame-ancestors 'self' üçüncü taraf gömmeyi yasaklar).
    expect(src).toMatch(/function bridgeTargetOrigin|document\.referrer/);
    // location.origin opak origin altında "null" dizgesidir — hedef OLAMAZ.
    expect(src).not.toMatch(/postMessage\([^)]*,\s*location\.origin/);
  });

  it.each(['chess', 'draw-together'])('%s gelen mesajda source===parent zorunlu; origin karşılaştırması referrer origin iledir', (name) => {
    const src = read(name);
    expect(src).toMatch(/e\.source !== parent/);
    // location.origin === "null" olduğundan eski karşılaştırma her mesajı
    // düşürürdü (protokol kopar) — kalmamalı:
    expect(src).not.toMatch(/e\.origin !== location\.origin/);
  });
});
