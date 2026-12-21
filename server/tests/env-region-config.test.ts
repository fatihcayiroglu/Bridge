// P9: optional regional configuration is checked at startup (lib/env.ts) and can
// only ever produce a warning.
// TEST_PREPARED_NOT_RUN at authoring time (docs/p7-p10-offline/DEFERRED-VALIDATION.md).
// Harness mirrors env-validation.test.ts.
const REGION_KEYS = ['BRIDGE_REGION', 'BRIDGE_REGIONS', 'BRIDGE_RESIDENCY_ZONES'] as const;
// The same variables env-validation.test.ts resets, for the same reason: the
// server suite runs in one process (`--runInBand`) and `tests/setup.js` may load
// `.env.test`, so a value left by the environment or by an earlier test file
// (an origin list, an SSO setting, a malformed limit) could make the PRODUCTION
// cases below exit for a reason that has nothing to do with regional variables.
const BASE_KEYS = [
  'NODE_ENV', 'JWT_SECRET', 'REFRESH_SECRET', 'DATABASE_URL', 'PORT', 'PG_POOL_MAX',
  'MAX_FILE_SIZE_MB', 'MAX_CHANNELS_PER_SERVER', 'MAX_SERVERS_PER_USER', 'CHUNK_SIZE_MB',
  'RL_REGISTER_MAX', 'RL_REGISTER_WIN', 'RL_LOGIN_MAX', 'RL_LOGIN_WIN',
  'WEBAUTHN_RP_ID', 'WEBAUTHN_ORIGIN', 'ALLOWED_ORIGINS',
  'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS',
  'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'LOG_LEVEL', 'REDIS_URL',
  'AP_ENCRYPTION_KEY', 'FEDERATION_SECRET', 'METRICS_SECRET',
  'MAX_WS_PER_IP', 'MAX_UNAUTH_WS_PER_IP', 'MAX_WS_PER_USER',
  'AP_INBOX_GLOBAL_MAX', 'AP_INBOX_PEER_MAX', 'AP_INBOX_BURST_MAX',
  'TRUSTED_PROXY_COUNT', 'INSTANCE_URL',
  'BASE_URL', 'OIDC_ENABLED', 'OIDC_ISSUER', 'OIDC_CLIENT_ID',
  'SAML_ENABLED', 'SAML_ENTRY_POINT', 'SAML_IDP_CERT', 'SAML_IDP_ENTITY_ID',
] as const;
const ORIGINAL = new Map<string, string | undefined>([...REGION_KEYS, ...BASE_KEYS].map((key) => [key, process.env[key]]));

const PRODUCTION: Record<string, string> = {
  NODE_ENV: 'production',
  JWT_SECRET: 'j'.repeat(40),
  REFRESH_SECRET: 'r'.repeat(40),
  DATABASE_URL: 'postgresql://bridge:secret@127.0.0.1:5432/bridge',
  REDIS_URL: 'redis://127.0.0.1:6379',
  AP_ENCRYPTION_KEY: 'a'.repeat(64),
  FEDERATION_SECRET: 'f'.repeat(40),
  METRICS_SECRET: 'm'.repeat(24),
  TRUSTED_PROXY_COUNT: '1',
};
const TEST_MODE: Record<string, string> = {
  NODE_ENV: 'test',
  JWT_SECRET: 'test-jwt-secret-key-do-not-use-in-production',
  REFRESH_SECRET: 'test-refresh-secret-key-do-not-use-in-production-32chars',
};

function loadEnv(values: Record<string, string>) {
  for (const key of [...REGION_KEYS, ...BASE_KEYS]) delete process.env[key];
  Object.assign(process.env, values);
  jest.resetModules();
  let loaded: typeof import('../lib/env') | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    loaded = require('../lib/env');
  });
  return loaded!;
}

describe('lib/env: regional configuration', () => {
  let exitSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  const printed = (spy: jest.SpyInstance) => spy.mock.calls.flat().join('\n');

  beforeEach(() => {
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit called'); }) as never);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The Jest setup already mocks console methods. Spying on an existing
    // mock reuses it, including any warnings from previous cases.
    errorSpy.mockClear();
    warnSpy.mockClear();
  });

  afterEach(() => {
    for (const [key, value] of ORIGINAL) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    jest.restoreAllMocks();
    jest.resetModules();
  });

  it('single-region (no variable set) starts in production exactly as before', () => {
    expect(loadEnv(PRODUCTION).validated).toBe(true);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(printed(errorSpy)).not.toContain('Regional configuration');
  });

  it('a valid regional configuration starts in production', () => {
    const result = loadEnv({
      ...PRODUCTION, BRIDGE_REGION: 'eu-central-1', BRIDGE_REGIONS: 'eu-central-1,us-east-1', BRIDGE_RESIDENCY_ZONES: 'eu=eu-central-1',
    });
    expect(result.validated).toBe(true);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it.each([
    [{ BRIDGE_REGIONS: 'eu-central-1' }, 'BRIDGE_REGION is required'],
    [{ BRIDGE_REGION: 'EU' }, 'not a valid region id'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_REGIONS: 'us' }, 'must include BRIDGE_REGION'],
    [{ BRIDGE_REGION: 'eu', BRIDGE_RESIDENCY_ZONES: 'z1=us' }, 'missing from BRIDGE_REGIONS'],
    [{ BRIDGE_RESIDENCY_ZONES: ';;;' }, 'BRIDGE_REGION is required'],
  ])('production STILL STARTS with the inconsistent configuration %p, and warns', (region, why) => {
    // The safety property of this rule: a regional variable can never take down
    // a deployment. Nothing consumes the configuration yet.
    expect(loadEnv({ ...PRODUCTION, ...region }).validated).toBe(true);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(printed(errorSpy)).not.toContain('Regional configuration');
    expect(printed(warnSpy)).toContain('Regional configuration is invalid and is ignored');
    expect(printed(warnSpy)).toContain(why);
  });

  it('blank regional variables are the same as unset ones', () => {
    loadEnv({ ...PRODUCTION, BRIDGE_REGION: '   ', BRIDGE_REGIONS: '', BRIDGE_RESIDENCY_ZONES: ' ' });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(printed(warnSpy)).not.toContain('Regional configuration');
  });

  it('outside production an invalid configuration is the same warning', () => {
    expect(loadEnv({ ...TEST_MODE, BRIDGE_REGION: 'EU' }).validated).toBe(true);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(printed(warnSpy)).toContain('Regional configuration is invalid and is ignored');
  });

  it('outside production a valid or absent configuration prints no regional warning', () => {
    loadEnv(TEST_MODE);
    loadEnv({ ...TEST_MODE, BRIDGE_REGION: 'eu-central-1' });
    expect(printed(warnSpy)).not.toContain('Regional configuration');
  });
});
