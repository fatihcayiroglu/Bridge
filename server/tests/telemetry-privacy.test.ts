// P7 B3: when an operator enables Sentry or OpenTelemetry, no client address, user agent, header value,
// query string, cookie, body or user record may leave the process. Drives the real Sentry.init / NodeSDK
// wiring of lib/telemetry through injected optional modules (the packages are not dependencies).
process.env.NODE_ENV = 'test';

const originalEnv = { ...process.env };
const signalKey = Symbol.for('bridge.telemetry.signalHookRegistered');
type AnyObj = Record<string, any>;

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  delete (globalThis as AnyObj)[signalKey as any];
}

describe('lib/telemetry privacy filtering (B3)', () => {
  let modules: Map<string, unknown>;
  function loadTelemetry(env: Record<string, string | undefined>) {
    jest.resetModules();
    restoreEnv();
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    modules = new Map();
    jest.doMock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn() } }));
    jest.doMock('../lib/_optional-require', () => ({ tryRequire: (id: string) => modules.get(id) ?? null }));
    jest.spyOn(process, 'on').mockImplementation(() => process as any);
    return () => require('../lib/telemetry') as typeof import('../lib/telemetry');
  }
  afterEach(() => { jest.restoreAllMocks(); jest.resetModules(); restoreEnv(); });

  const sensitiveEvent = () => ({
    event_id: 'e1',
    exception: { values: [{ type: 'Error', value: 'boom' }] },
    request: {
      method: 'GET',
      url: 'https://bridge.example/uploads/a.png?token=media-secret&sig=abc#frag',
      query_string: 'token=media-secret',
      cookies: { sid: 'secret' },
      data: '{"content":"private message"}',
      env: { REMOTE_ADDR: '203.0.113.9' },
      headers: { 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9', 'user-agent': 'UA/1.0', authorization: 'Bearer s', accept: '*/*' },
    },
    user: { id: 'u1', ip_address: '203.0.113.9', email: 'a@example.invalid' },
    extra: { messageContent: 'private message', userId: 'u1' },
    breadcrumbs: [
      { category: 'http', type: 'http', level: 'info', timestamp: 1, message: 'GET /api/dm?with=u2',
        data: { method: 'GET', status_code: 200, url: '/api/messages?cursor=1&token=x', 'http.query': 'token=x' } },
      { category: 'console', level: 'log', timestamp: 2, message: 'user said: private message' },
    ],
  });

  test('Sentry beforeSend keeps only diagnostic structure', () => {
    const requireTelemetry = loadTelemetry({ SENTRY_DSN: 'https://public@example.invalid/1', OTEL_EXPORTER_OTLP_ENDPOINT: undefined });
    const init = jest.fn();
    modules.set('@sentry/node', { init, captureException: jest.fn(), flush: jest.fn().mockResolvedValue(true) });
    requireTelemetry();
    const { beforeSend } = init.mock.calls[0][0] as { beforeSend: (e: AnyObj) => AnyObj };
    const out = beforeSend(sensitiveEvent());
    const text = JSON.stringify(out);
    for (const leak of ['203.0.113.9', 'UA/1.0', 'media-secret', 'token=', 'sid', 'private message', 'a@example.invalid', 'Bearer', 'frag']) {
      expect({ leak, found: text.includes(leak) }).toEqual({ leak, found: false });
    }
    expect(out.request).toEqual({ method: 'GET', url: 'https://bridge.example/uploads/a.png' });
    expect(out).not.toHaveProperty('user');
    expect(out).not.toHaveProperty('extra');
    expect(out.exception).toEqual({ values: [{ type: 'Error', value: 'boom' }] }); // diagnostics survive
    expect(out.breadcrumbs).toEqual([
      { category: 'http', level: 'info', type: 'http', timestamp: 1, data: { method: 'GET', status_code: 200, url: '/api/messages' } },
      { category: 'console', level: 'log', timestamp: 2 },
    ]);
  });

  test('every span exported to OTLP has addresses, user agents, headers and queries removed', async () => {
    const requireTelemetry = loadTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example/v1/traces', SENTRY_DSN: undefined });
    const exported: AnyObj[][] = [];
    const inner = { export: jest.fn((spans: AnyObj[], cb: (r: unknown) => void) => { exported.push(spans.map((s) => ({ name: s.name, attributes: s.attributes }))); cb({ code: 0 }); }),
      shutdown: jest.fn().mockResolvedValue(undefined), forceFlush: jest.fn().mockResolvedValue(undefined) };
    let sdkOpts: AnyObj = {};
    modules.set('@opentelemetry/sdk-node', { NodeSDK: jest.fn().mockImplementation((o) => { sdkOpts = o; return { start: jest.fn(), shutdown: jest.fn().mockResolvedValue(undefined) }; }) });
    modules.set('@opentelemetry/exporter-trace-otlp-http', { OTLPTraceExporter: jest.fn().mockImplementation(() => inner) });
    modules.set('@opentelemetry/resources', { Resource: jest.fn() });
    modules.set('@opentelemetry/semantic-conventions', { SEMRESATTRS_SERVICE_NAME: 'service.name', SEMRESATTRS_SERVICE_VERSION: 'service.version' });
    modules.set('@opentelemetry/auto-instrumentations-node', { getNodeAutoInstrumentations: () => [] });
    requireTelemetry();
    const span = { name: 'GET /uploads/:file', attributes: {
      'http.method': 'GET', 'http.status_code': 200, 'http.route': '/uploads/:file',
      'http.url': 'https://bridge.example/uploads/a.png?token=media-secret', 'http.target': '/uploads/a.png?token=media-secret',
      'url.full': 'https://bridge.example/x?sig=1', 'url.query': 'sig=1',
      'http.user_agent': 'UA/1.0', 'user_agent.original': 'UA/1.0', 'http.client_ip': '203.0.113.9', 'client.address': '203.0.113.9',
      'net.peer.ip': '203.0.113.9', 'net.sock.peer.addr': '203.0.113.9', 'network.peer.address': '203.0.113.9',
      'http.request.header.x_forwarded_for': ['203.0.113.9'], 'http.response.header.set_cookie': ['sid=1'], 'enduser.id': 'u1',
    } };
    const done = jest.fn();
    sdkOpts.traceExporter.export([span], done);
    expect(done).toHaveBeenCalledWith({ code: 0 });
    expect(exported[0][0].attributes).toEqual({
      'http.method': 'GET', 'http.status_code': 200, 'http.route': '/uploads/:file',
      'http.url': 'https://bridge.example/uploads/a.png', 'http.target': '/uploads/a.png', 'url.full': 'https://bridge.example/x',
    });
    expect(span.attributes['http.user_agent']).toBe('UA/1.0'); // the live span is not mutated
    await sdkOpts.traceExporter.shutdown();
    expect(inner.shutdown).toHaveBeenCalled();
  });

  test('class-based spans (private fields, getters, methods) still export through the filter', () => {
    const requireTelemetry = loadTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example/v1/traces', SENTRY_DSN: undefined });
    const seen: AnyObj[] = [];
    const inner = { export: jest.fn((spans: AnyObj[], cb: (r: unknown) => void) => {
      for (const s of spans) seen.push({ ctx: s.spanContext(), name: s.name, attributes: s.attributes });
      cb({ code: 0 });
    }), shutdown: jest.fn().mockResolvedValue(undefined) };
    let sdkOpts: AnyObj = {};
    modules.set('@opentelemetry/sdk-node', { NodeSDK: jest.fn().mockImplementation((o) => { sdkOpts = o; return { start: jest.fn(), shutdown: jest.fn() }; }) });
    modules.set('@opentelemetry/exporter-trace-otlp-http', { OTLPTraceExporter: jest.fn().mockImplementation(() => inner) });
    modules.set('@opentelemetry/resources', { Resource: jest.fn() });
    modules.set('@opentelemetry/semantic-conventions', {});
    modules.set('@opentelemetry/auto-instrumentations-node', { getNodeAutoInstrumentations: () => [] });
    requireTelemetry();
    class RealishSpan {
      #ctx = { traceId: 't1', spanId: 's1' };
      readonly name = 'GET /x';
      private readonly _attributes = { 'http.target': '/x?token=1', 'client.address': '203.0.113.9' };
      get attributes() { return this._attributes; }
      spanContext() { return this.#ctx; }
    }
    const done = jest.fn();
    sdkOpts.traceExporter.export([new RealishSpan()], done);
    expect(done).toHaveBeenCalledWith({ code: 0 });
    expect(seen).toEqual([{ ctx: { traceId: 't1', spanId: 's1' }, name: 'GET /x', attributes: { 'http.target': '/x' } }]);
  });

  test('both integrations stay opt-in: nothing is constructed without their environment', () => {
    const requireTelemetry = loadTelemetry({ SENTRY_DSN: undefined, OTEL_EXPORTER_OTLP_ENDPOINT: undefined });
    const init = jest.fn(); const sdk = jest.fn();
    modules.set('@sentry/node', { init, captureException: jest.fn() });
    modules.set('@opentelemetry/sdk-node', { NodeSDK: sdk });
    requireTelemetry();
    expect(init).not.toHaveBeenCalled();
    expect(sdk).not.toHaveBeenCalled();
  });
});

// Module scope (see telemetry-sentry-behavior.test.ts): avoids global-script name clashes.
export {};
