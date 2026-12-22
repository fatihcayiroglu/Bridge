// client/vitest.config.mts
// Svelte bileşen testleri için Vitest yapılandırması (ESM).

import { defineConfig } from 'vitest/config';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig({
  plugins: [svelte()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./vitest.setup.ts'],
    // ── WINDOWS PARALELLİK SINIRI (Round 8, ölçümlü) ──────────────────────
    // Bu konaktaki ölçüm (Round 7): varsayılan worker sayısı (16 mantıksal
    // CPU / tek soket) altında 353 dosyalık süit İKİ ayrı koşumda FARKLI
    // kümelerde 12 ve 9 test düşürdü — tamamı 5000ms test zaman aşımı ve
    // dosya içi domino etkisiydi; izole/batch koşumda hepsi geçiyordu.
    // `--maxWorkers=4` ile aynı süit 6002/6002, exit 0 (kümülatif transform
    // 388s → 32s). Bu bir zaman aşımı artışı DEĞİL: test semantiği ve
    // varsayılan 5000ms timeout DEĞİŞMEZ; yalnız bu sınıfta makinelerde
    // jsdom+Svelte dönüşüm çekişmesi azaltılır. Anahtar YALNIZ win32'de
    // vardır — Linux CI varsayılan paralelliğini aynen korur.
    ...(process.platform === 'win32' ? { maxWorkers: 4 } : {}),

    // Include patterns relative to project root (client dir)
    // ── DIKKAT: `include` icinde NEGATIF DESEN KULLANMAYIN ──────────────────
    // Burada eskiden `'!js/**/__tests__.skip/**'` vardi. Vitest 4 (tinyglobby)
    // altinda `include` icindeki negatif desen HATA VERMEZ ama KAPSAM
    // TOPLAMAYI TAMAMEN SESSIZCE KAPATIR: her dosya %0 raporlanir — calistigi
    // kanitlanabilen moduller bile.
    //
    // Kusur olculdu: ayni tek testle negatif desen VARKEN %0, YOKKEN %66.66.
    // Testlerin kendisi her iki durumda da gectigi icin bu, aylarca gorunmez
    // kalabilecek bir olcum korlugudur.
    //
    // Negatif desen zaten GEREKSIZDI: asagidaki `exclude` icindeki
    // `'**/*.skip/**'` deseni `__tests__.skip` dizinini zaten kapsiyor.
    include: ['js/core/__tests__/**/*.test.ts', 'js/**/__tests__/**/*.test.ts', 'tests/**/*.test.ts'],
    exclude: ['node_modules', 'dist', '**/*.skip/**', '**/*.node.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: './coverage',

      // ── KAPSAM, BASARISIZLIKTA DA RAPORLANMALIDIR ───────────────────────
      // Vitest'te `reportOnFailure` VARSAYILAN OLARAK false'tur. Yani TEK bir
      // test dosyasi bile duserse kapsam raporu HIC uretilmez; ustelik
      // `coverage/` dizini calisma basinda temizlendigi icin ONCEKI rapor da
      // silinir. Sonuc: kirmizi bir kosuda olcum tamamen KAYBOLUR — tam da
      // kapsamin en cok gerektigi anda.
      //
      // Olculdu: 150 dosyadan 1'i duserken kapsam tablosu basilmadi ve
      // `client/coverage/` olusmadi. Esikler de dolayisiyla uygulanmadi.
      reportOnFailure: true,
      include: [
        'js/**/*.ts',
        'js/**/*.svelte',
      ],
      exclude: [
        'js/**/__tests__/**',
        'tests/**',
        'node_modules/',
        '**/*.test.ts',
        '**/*.d.ts',
      ],
      all: true,
      skipFull: false,

      // ── ESIKLER `thresholds` ALTINDA OLMALI ────────────────────────────
      // Bunlar eskiden `coverage.lines: 60` gibi DUZ anahtarlardi. O bicim
      // Vitest 3'undur; Vitest 4 esikleri YALNIZCA `coverage.thresholds`
      // altinda okur. Duz anahtarlar sessizce YOK SAYILIYORDU — yani yillardir
      // hicbir esik uygulanmiyordu ve kimse fark etmiyordu (kapsam zaten
      // ayri bir hatadan dolayi %0 raporluyordu).
      //
      // Release hedefi tum anlamli client kaynaklarinda S/B/F/L >= 90'dir. Bu
      // esikler olculen mevcut degeri gizlemez veya paydayi kucultmez: hedefe
      // ulasilana kadar coverage komutu bilincli olarak kirmizi kalir. Kapsam
      // yalniz gercek davranis testleriyle yukseltilir.
      thresholds: {
        // RELEASE GATE: bu sayilar dusurulmez.
        // S/F/L esiklerinde olculen kapsama en az bir puan pay birakilir.
        // Branch kapsami henuz ek pay sunmadigi icin minimum %90 korunur.
        statements: 94,
        branches:   90,
        functions:  93,
        lines:      95,
      },
    },
  },
  resolve: {
    // Svelte 5 + Vitest: 'browser' condition olmadan `svelte` paketinin SSR
    // girişi (index-server.js) çözülür ve mount() "not available on the server"
    // hatası verir. environment jsdom olduğu için tarayıcı girişi doğrudur.
    conditions: ['browser'],
    alias: {
      '@': path.resolve(__dirname, 'js'),
    },
  },
});
