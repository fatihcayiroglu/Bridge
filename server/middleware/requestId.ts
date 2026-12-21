// server/middleware/requestId.ts
//
// ════════════════════════════════════════════════════════════════════════════
// KORELASYON KİMLİĞİ MIDDLEWARE'İ
// ════════════════════════════════════════════════════════════════════════════
// Zincirin EN BAŞINA takılır. Buradan sonraki her şey — kimlik doğrulama,
// depo/veritabanı çağrıları, Redis, dış sağlayıcılar, hata işleyicisi —
// aynı `requestId` altında günlüklenir.
//
// Kimlik yanıt başlığında da geri verilir (`X-Request-Id`). Bunun pratik bir
// karşılığı vardır: bir kullanıcı "şu an hata aldım" dediğinde, tarayıcı ağ
// sekmesinden okunan tek bir değerle sunucu günlüğündeki TAM istek bulunur.
// Destek akışında "hangi istek?" sorusunu ortadan kaldırır.
//
// ── NEDEN `res.setHeader` ÇAĞRI ANINDA ──────────────────────────────────────
// Başlık, yanıt gövdesi yazılmadan ÖNCE ayarlanmalıdır. Bir sonraki
// middleware erken yanıt döndürebileceği (hız sınırı, CSRF, IP yasağı) için
// başlık hemen burada yazılır — sonraki bir `finish` kancasında değil.
import type { NextFunction, Request, Response } from 'express';
import { adoptRequestId, runWithRequestContext, type RequestContext } from '../lib/requestContext';
import { TRACEPARENT_HEADER, adoptTraceContext, formatTraceparent } from '../lib/traceContext';

export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * W3C trace context is OFF unless `BRIDGE_TRACE_CONTEXT=1`. Off (the default):
 * no `traceparent` header is read or written and log lines are unchanged.
 * Read per request so an operator's change needs no code path of its own; the
 * cost is one environment lookup.
 */
export function traceContextEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BRIDGE_TRACE_CONTEXT === '1';
}

/**
 * İsteği bir korelasyon bağlamı içinde çalıştırır.
 *
 * Ters vekilin ürettiği kimlik (katı biçime uyuyorsa) benimsenir; böylece vekil
 * erişim günlüğü ile uygulama günlüğü aynı değerle birleştirilebilir. Uymayan
 * veya istemci uydurması bir başlık sessizce yok sayılır ve yenisi üretilir.
 */
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const requestId = adoptRequestId(req.headers[REQUEST_ID_HEADER]);

  // İstek nesnesine de yazılır: bağlamı okuyamayan (veya senkron çalışan)
  // yerler için kaçış kapısı.
  (req as Request & { requestId?: string }).requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const context: RequestContext = { requestId };
  if (traceContextEnabled()) {
    // An inbound header is adopted only if it is well formed; the caller's
    // sampling flag is not trusted. The response names THIS hop's span, so a
    // caller can attach its own child spans to it.
    const trace = adoptTraceContext(req.headers[TRACEPARENT_HEADER]);
    context.trace = trace;
    res.setHeader('traceparent', formatTraceparent(trace));
  }

  runWithRequestContext(context, () => next());
}
