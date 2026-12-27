// server/db/postgres/pool.ts
// PostgreSQL bağlantı havuzu — tek kaynak, tüm DB modülleri buradan import eder.
// Pool nesnesi process boyunca tek instance olarak yaşar (singleton).

import { Client, Pool, PoolClient, types, type ClientConfig } from 'pg';
import { parseDatabaseUrls, PrimaryFinder } from './primaryFinder';
import logger from '../../lib/logger';
import { envSafeInt } from '../../lib/envNumbers';

// ── BIGINT (int8) → SAYI (Final21 Faz 19, 19-27) ─────────────────────────────
// node-pg BIGINT'i varsayılan olarak METİN döndürür. Şemadaki BIGINT'ler epoch-ms zaman damgaları
// ve sayaçlardır (kimlikler TEXT'tir; tek BIGSERIAL `sticker_packs.seq` dahili sıralamadır);
// TypeScript tipleri, OpenAPI şeması ve bellek-içi test deposu hepsini SAYI olarak modelliyordu —
// üretim ise metin veriyordu. Ölçülen sonuçlar: kanal geçmişinin geri sayfalaması 400 veriyordu
// (imleç `ts: "1790…"`), konu ve grup DM mesaj saatleri `new Date("1790…")` = "Invalid Date".
// Yalnızca GÜVENLİ tamsayılar dönüştürülür; 2^53 üstü değer metin kalır (hassasiyet kaybı YOK).
const INT8_OID = 20;
export function parseInt8(value: string): number | string {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value;
}
types.setTypeParser(INT8_OID, parseInt8);

// ── SEVERAL REGIONS (primaryFinder.ts) ────────────────────────
// With DATABASE_URLS every new connection goes to the server that takes the writes now. When that changes
// (a promotion in another region), the connections still open to the old one are closed, so that nothing more
// is written there. Without DATABASE_URLS this is not used and DATABASE_URL works as before.
const regionalEndpoints = parseDatabaseUrls(process.env.DATABASE_URLS);
/** Where a connection goes when no server takes writes: a socket that does not exist, so it fails at once. */
const NO_PRIMARY = 'postgresql://bridge@%2Fnonexistent%2Fbridge-no-writable-primary/bridge';
interface RegionalConnection { readonly region: string | null; end(): Promise<void> }
const openClients = new Set<RegionalConnection>();
export const primaryFinder: PrimaryFinder | null = regionalEndpoints
  ? new PrimaryFinder(regionalEndpoints, (from, to, choice) => {
    logger.warn({ event: 'db.primary.changed', from, to, choice }, '[DB] The PostgreSQL server that takes writes changed');
    for (const client of openClients) {
      if (client.region !== to) client.end().catch(() => undefined);
    }
  })
  : null;

/** Made only with several regions, so that one region needs nothing of pg beyond the pool. */
function regionalClient(finder: PrimaryFinder) {
  return class RegionalClient extends Client implements RegionalConnection {
    /** The region this connection was opened to, fixed for its whole life. */
    readonly region: string | null;
    constructor(config: ClientConfig = {}) {
      const region = finder.writeRegion();
      super({ ...config, connectionString: (region && finder.writeUrl()) || NO_PRIMARY });
      this.region = region;
      openClients.add(this);
      this.once('end', () => { openClients.delete(this); });
    }
  };
}

// ── HAVUZ OLUŞTURMA ──────────────────────────────────────────
const pool = new Pool({
  connectionString:        process.env.DATABASE_URL,
  max:                     envSafeInt('PG_POOL_MAX', 20, { min: 1, max: 1_000 }),
  // An idle connection is given back after this long; the PostgreSQL test suite shortens it, because each of its
  // files has a pool of its own and a hundred files would otherwise hold more connections than the server allows.
  idleTimeoutMillis:       envSafeInt('PG_POOL_IDLE_MS', 30_000, { min: 100, max: 600_000 }),
  connectionTimeoutMillis: 5_000,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
  ...(primaryFinder ? { Client: regionalClient(primaryFinder) } : {}),
});

if (primaryFinder) {
  pool.on('remove', (client) => { openClients.delete(client as unknown as RegionalConnection); });
  void primaryFinder.check();
  primaryFinder.start(envSafeInt('BRIDGE_DB_PRIMARY_CHECK_MS', 2_000, { min: 250, max: 60_000 }));
}

pool.on('error', (err: Error) => {
  logger.error({ event: 'db.pool.error', message: err.message }, '[DB] PostgreSQL pool hatası');
});

// ── ÖDÜNÇ ALINMIŞ İSTEMCİ HATASI (P1 çok-düğüm, PG-01) ───────────────────────
// `pool.on('error')` yalnızca BOŞTAKİ istemcileri kapsar: pg-pool, istemci
// ödünç verilirken (`getClient`, işlemler) kendi dinleyicisini kaldırır. Bağlantı
// o sırada beklenmedik biçimde kapanırsa (veritabanı yeniden başlatma, ağ kesintisi,
// pg_terminate_backend) pg istemci üzerinde 'error' yayar; dinleyicisiz 'error'
// olayı TÜM süreci düşürür. Çok-düğüm düzeneğinde ölçüldü: PostgreSQL durdurulunca
// o anda istemci ödünç almış düğüm çöktü, diğer ikisi ayakta kaldı.
// Bu dinleyici yalnızca günlükler: bekleyen sorgu yine çağırana hata olarak döner,
// istemci sorgulanamaz işaretlenir ve pg-pool onu iade sırasında havuzdan atar.
pool.on('connect', (client) => {
  client.on('error', (err: Error) => {
    logger.warn({ event: 'db.client.error', message: err.message }, '[DB] Ödünç alınmış PostgreSQL istemcisi bağlantısını kaybetti');
  });
});

// ── SORGU METRİKLERİ (Final21 Faz 9 — F21-9-01) ──────────────────────────────
// Her yeni istemci bir kez enstrümante edilir; `pool.query` ve işlem
// istemcileri (`getClient`) aynı `client.query` yolundan geçtiği için her sorgu
// tam bir kez sayılır. Metrik modülü tembel yüklenir (içe aktarma döngüsü yok);
// yüklenemezse sorgular etkilenmez.
pool.on('connect', (client) => {
  try {
    const metrics = require('../../middleware/metrics') as {
      instrumentPgClient?: (c: unknown) => void;
    };
    metrics.instrumentPgClient?.(client);
  } catch { /* metrikler yoksa sorgu yolu degismez */ }
});

// ── SAĞLIK KONTROLÜ ──────────────────────────────────────────
export async function checkPoolHealth(): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  const start = Date.now();
  try {
    await pool.query('SELECT 1');
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ── CLIENT ALMA ───────────────────────────────────────────────
// Doğrudan transaction'lar için; normal sorgular için pool.query kullanın.
export async function getClient(): Promise<PoolClient> {
  return pool.connect();
}

export { pool };
export default pool;
