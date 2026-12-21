// server/lib/telemetry.ts
// OpenTelemetry tracer + Sentry entegrasyonu
//
// External secrets are hydrated by server/index.ts first; server/runtime.ts
// imports telemetry before the rest of the production runtime graph.
//
// OTel SDK'yı diğer modüllerden ÖNCE init etmek zorunludur (auto-instrumentation için).

import logger from './logger';
import { tryRequire } from './_optional-require';
import { envSafeNumber } from './envNumbers';
import { BRIDGE_VERSION } from './version';

// ── Tip tanımları (opsiyonel bağımlılıklar için) ────────────────────────────

type OtelSDK = {
  start(): void;
  shutdown(): Promise<void>;
};

type NodeSDKModule = { NodeSDK: new (opts: Record<string, unknown>) => OtelSDK };
type OTLPExporterModule = { OTLPTraceExporter: new (opts: Record<string, unknown>) => unknown };
type ResourceModule = { Resource: new (attrs: Record<string, string>) => unknown };
type SemConvModule = Record<string, string>;
type AutoInstrModule = { getNodeAutoInstrumentations: (cfg?: Record<string, unknown>) => unknown[] };
type OtelApiModule = {
  trace: {
    getTracer(name: string): {
      startSpan(name: string, opts?: Record<string, unknown>): {
        setAttributes(a: Record<string, string>): void;
        end(): void;
      };
    };
  };
};
type SentryModule = {
  init(opts: Record<string, unknown>): void;
  captureException(err: unknown): void;
  flush?(timeout?: number): Promise<boolean>;
};

// ── Ortam değişkenleri ──────────────────────────────────────────────────────

const OTEL_ENABLED   = process.env.OTEL_ENABLED !== 'false' && !!process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
const SENTRY_ENABLED = !!process.env.SENTRY_DSN;
const SERVICE_NAME   = process.env.OTEL_SERVICE_NAME || 'bridge';
const SERVICE_VERSION = BRIDGE_VERSION;
const ENVIRONMENT    = process.env.NODE_ENV || 'development';

// ── B3 telemetry privacy (P7) ─────────────────────────────────────────────────
// Both integrations are opt-in (SENTRY_DSN / OTEL_EXPORTER_OTLP_ENDPOINT) and their
// packages are optional. When an operator enables them, only diagnostic structure
// may leave the process: no client address, user agent, header values, query
// strings (tokens travel there, e.g. /uploads?...), cookies, bodies or user records.
// tests/telemetry-privacy.test.ts drives the real Sentry.init / NodeSDK wiring.

/** Drops `?query` and `#fragment`; keeps scheme, host and path. Non-strings pass through. */
export function stripUrlQuery(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const cut = value.search(/[?#]/);
  return cut === -1 ? value : value.slice(0, cut);
}

type TelemetryRecord = Record<string, unknown>;
const isRecord = (v: unknown): v is TelemetryRecord => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Sentry `beforeSend`: allow-list. request → { method, url without query } only;
 * user (holds ip_address) and extra are removed; breadcrumbs keep structure only.
 */
export function scrubSentryEvent<T extends TelemetryRecord>(event: T): T {
  const out: TelemetryRecord = { ...event };
  if (isRecord(event.request)) {
    const req = event.request;
    out.request = {
      ...(typeof req.method === 'string' ? { method: req.method } : {}),
      ...(typeof req.url === 'string' ? { url: stripUrlQuery(req.url) } : {}),
    };
  }
  delete out.user;
  delete out.extra;
  if (Array.isArray(event.breadcrumbs)) {
    out.breadcrumbs = event.breadcrumbs.filter(isRecord).map((b) => {
      const data = isRecord(b.data) ? b.data : {};
      const keptData: TelemetryRecord = {};
      if (typeof data.method === 'string') keptData.method = data.method;
      if (typeof data.status_code === 'number') keptData.status_code = data.status_code;
      if (typeof data.url === 'string') keptData.url = stripUrlQuery(data.url);
      return {
        ...(typeof b.category === 'string' ? { category: b.category } : {}),
        ...(typeof b.level === 'string' ? { level: b.level } : {}),
        ...(typeof b.type === 'string' ? { type: b.type } : {}),
        ...(typeof b.timestamp === 'number' ? { timestamp: b.timestamp } : {}),
        ...(Object.keys(keptData).length ? { data: keptData } : {}),
      };
    });
  }
  return out as T;
}

const DROPPED_SPAN_ATTRIBUTES = new Set([
  'http.user_agent', 'user_agent.original', 'http.client_ip', 'client.address', 'client.port',
  'net.peer.ip', 'net.peer.port', 'net.sock.peer.addr', 'net.sock.peer.port',
  'network.peer.address', 'network.peer.port', 'url.query',
]);
const DROPPED_SPAN_ATTRIBUTE_PREFIXES = ['http.request.header.', 'http.response.header.', 'enduser.'];
const QUERY_BEARING_SPAN_ATTRIBUTES = new Set(['http.url', 'http.target', 'url.full']);

/** Span attributes with addresses, user agents, header values and queries removed. */
export function sanitizeSpanAttributes(attributes: unknown): TelemetryRecord {
  if (!isRecord(attributes)) return {};
  const out: TelemetryRecord = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (DROPPED_SPAN_ATTRIBUTES.has(key)) continue;
    if (DROPPED_SPAN_ATTRIBUTE_PREFIXES.some((p) => key.startsWith(p))) continue;
    out[key] = QUERY_BEARING_SPAN_ATTRIBUTES.has(key) ? stripUrlQuery(value) : value;
  }
  return out;
}

type SpanExporterLike = {
  export(spans: unknown[], resultCallback: (result: unknown) => void): void;
  shutdown(): Promise<void>;
  forceFlush?(): Promise<void>;
};

/** Wraps the trace exporter: every exported span is seen through sanitized attributes. */
export function privacyFilteringExporter(inner: SpanExporterLike): SpanExporterLike {
  return {
    export(spans, resultCallback) {
      const filtered = spans.map((span) => (isRecord(span)
        ? new Proxy(span, {
          // Read from the real span (not the proxy) so getters and methods keep their own `this`.
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (prop === 'attributes') return sanitizeSpanAttributes(value);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        })
        : span));
      inner.export(filtered, resultCallback);
    },
    shutdown: () => inner.shutdown(),
    ...(typeof inner.forceFlush === 'function' ? { forceFlush: () => inner.forceFlush!() } : {}),
  };
}

// ── OTel başlatma ───────────────────────────────────────────────────────────

let sdk: OtelSDK | null = null;
let sentrySdk: SentryModule | null = null;

function initOpenTelemetry(): void {
  if (!OTEL_ENABLED) {
    logger.info({ otel: false }, 'OTel devre dışı (OTEL_EXPORTER_OTLP_ENDPOINT tanımlı değil)');
    return;
  }

  const nodeSdkMod   = tryRequire<NodeSDKModule>('@opentelemetry/sdk-node');
  const exporterMod  = tryRequire<OTLPExporterModule>('@opentelemetry/exporter-trace-otlp-http');
  const resourceMod  = tryRequire<ResourceModule>('@opentelemetry/resources');
  const semConvMod   = tryRequire<SemConvModule>('@opentelemetry/semantic-conventions');
  const autoInstMod  = tryRequire<AutoInstrModule>('@opentelemetry/auto-instrumentations-node');

  if (!nodeSdkMod || !exporterMod || !resourceMod || !semConvMod || !autoInstMod) {
    logger.warn({ otel: false }, 'OTel paketleri eksik — tracing devre dışı');
    return;
  }

  try {
    const { NodeSDK }                = nodeSdkMod;
    const { OTLPTraceExporter }      = exporterMod;
    const { Resource }               = resourceMod;
    const { SEMRESATTRS_SERVICE_NAME, SEMRESATTRS_SERVICE_VERSION } = semConvMod;
    // OpenTelemetry bu sabitleri surumden surume yeniden adlandirdi. Modul
    // bunlari vermiyorsa hesaplanan anahtar `undefined` olur ve kaynak
    // (resource) SESSIZCE bozulur. Kanonik oznitelik adlarina duserek hem
    // tip guvenligi hem de calisma zamani dayanikliligi saglanir.
    const serviceNameKey =
      typeof SEMRESATTRS_SERVICE_NAME === 'string' ? SEMRESATTRS_SERVICE_NAME : 'service.name';
    const serviceVersionKey =
      typeof SEMRESATTRS_SERVICE_VERSION === 'string' ? SEMRESATTRS_SERVICE_VERSION : 'service.version';
    const { getNodeAutoInstrumentations } = autoInstMod;

    const exporter = new OTLPTraceExporter({
      url: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      headers: process.env.OTEL_EXPORTER_OTLP_HEADERS
        ? Object.fromEntries(
            process.env.OTEL_EXPORTER_OTLP_HEADERS
              .split(',')
              .map(h => h.trim().split('=') as [string, string])
          )
        : {},
    });

    sdk = new NodeSDK({
      resource: new Resource({
        [serviceNameKey]:    SERVICE_NAME,
        [serviceVersionKey]: SERVICE_VERSION,
        'deployment.environment':      ENVIRONMENT,
      }),
      traceExporter: privacyFilteringExporter(exporter as SpanExporterLike),
      instrumentations: getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false }, // gürültülü
      }),
    });

    sdk.start();

    logger.info(
      { otel: true, endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT, service: SERVICE_NAME },
      'OpenTelemetry başlatıldı'
    );
  } catch (err) {
    logger.warn({ err }, 'OTel başlatma başarısız — tracing devre dışı');
  }
}

// ── Sentry başlatma ─────────────────────────────────────────────────────────

function initSentry(): void {
  if (!SENTRY_ENABLED) {
    logger.info({ sentry: false }, 'Sentry devre dışı (SENTRY_DSN tanımlı değil)');
    return;
  }

  const Sentry = tryRequire<SentryModule>('@sentry/node');
  if (!Sentry) {
    logger.warn({ sentry: false }, '"@sentry/node" paketi yüklü değil — Sentry devre dışı');
    return;
  }

  try {
    Sentry.init({
      dsn:         process.env.SENTRY_DSN,
      environment: ENVIRONMENT,
      release:     process.env.SENTRY_RELEASE?.trim() || `${SERVICE_NAME}@${SERVICE_VERSION}`,
      tracesSampleRate: envSafeNumber('SENTRY_TRACES_SAMPLE_RATE', 0.1, { min: 0, max: 1 }),
      // B3: allow-list (scrubSentryEvent). Request context keeps only method and
      // the URL without its query; cookies, headers, bodies, user records and
      // breadcrumb messages never leave the process.
      beforeSend: scrubSentryEvent,
      // OTel aktifse Sentry trace'lerini OTel üzerinden yönlendir
      integrations: OTEL_ENABLED ? [] : undefined,
    });
    sentrySdk = Sentry;

    logger.info({ sentry: true }, 'Sentry başlatıldı');
  } catch (err) {
    logger.warn({ err }, 'Sentry başlatma başarısız');
  }
}

// ── metrics.ts entegrasyonu ──────────────────────────────────────────────────
//
// metrics.ts Prometheus tabanlı; OTel ile çakışmaz.
// Her ikisi de aynı anda aktif olabilir.
// OTel span'ları otomatik olarak HTTP istek metriklerini de kapsar.

// ── Graceful shutdown ───────────────────────────────────────────────────────

async function shutdownTelemetry(): Promise<void> {
  if (sdk) {
    try {
      await sdk.shutdown();
      logger.info({}, 'OTel SDK kapatıldı');
    } catch (err) {
      logger.warn({ err }, 'OTel SDK kapatma hatası');
    }
  }
  if (sentrySdk?.flush) {
    try {
      await sentrySdk.flush(2_000);
    } catch (err) {
      logger.warn({ err }, 'Sentry flush başarısız');
    }
  }
}

// SIGTERM/SIGINT'te temiz kapat. Jest isolateModules/resetModules gibi
// senaryolarda bu dosya tekrar import edilse bile process listener'ı çoğaltma.
const telemetrySignalHookKey = Symbol.for('bridge.telemetry.signalHookRegistered');
const telemetrySignalState = globalThis as typeof globalThis & { [telemetrySignalHookKey]?: boolean };
if (!telemetrySignalState[telemetrySignalHookKey]) {
  process.on('SIGTERM', () => { shutdownTelemetry().catch(() => {}); });
  process.on('SIGINT',  () => { shutdownTelemetry().catch(() => {}); });
  telemetrySignalState[telemetrySignalHookKey] = true;
}

// ── Init ─────────────────────────────────────────────────────────────────────
// Bu dosya import edildiği anda başlatır.
// server/runtime.ts'de diğer production-runtime import'larından ÖNCE gelmelidir.

initOpenTelemetry();
initSentry();

// Manuel kullanım için export
export { shutdownTelemetry, announceSpan };

/**
 * Basit span oluşturucu — route handler'larda kullanılabilir
 *
 * @example
 *   const span = announceSpan('db.query', { 'db.statement': sql });
 *   try { ... } finally { span.end(); }
 */
function announceSpan(name: string, attributes: Record<string, string> = {}): { end(): void } {
  if (!OTEL_ENABLED) return { end() {} };
  const otelApi = tryRequire<OtelApiModule>('@opentelemetry/api');
  if (!otelApi) return { end() {} };
  try {
    const tracer = otelApi.trace.getTracer(SERVICE_NAME);
    const span   = tracer.startSpan(name);
    span.setAttributes(attributes);
    return span;
  } catch {
    return { end() {} };
  }
}
