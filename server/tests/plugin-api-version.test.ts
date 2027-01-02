// X-P8-F / P8-08 — plugin API versioning. A manifest states which Bridge plugin API it was written
// against (`bridgeApi`, a positive integer). The host loads only versions it implements, so a plugin
// built for a future or withdrawn contract is refused before any of its code or WASM runs.
// Manifests written before versioning existed carry no field and keep loading as version 1.
import {
  PLUGIN_API_VERSION_MAX, PLUGIN_API_VERSION_MIN, checkPluginApiVersion, pluginApiVersion,
} from '../plugins/apiVersion';
import { isAllowed, validateManifest } from '../plugins/allowlist';

const base = { id: 'versioned', name: 'Versioned', version: '1.0.0' };

describe('plugin API version negotiation', () => {
  test('the host implements exactly the stable range 1..1 today', () => {
    expect(PLUGIN_API_VERSION_MIN).toBe(1);
    expect(PLUGIN_API_VERSION_MAX).toBe(1);
  });

  test('a manifest without bridgeApi is a legacy version 1 manifest and still loads', () => {
    expect(pluginApiVersion(base)).toBe(1);
    expect(checkPluginApiVersion(base)).toEqual({ ok: true, version: 1 });
    expect(validateManifest(base)).toEqual({ ok: true, reasons: [] });
  });

  test('an explicitly supported version is accepted and reported', () => {
    const meta = { ...base, bridgeApi: 1 };
    expect(pluginApiVersion(meta)).toBe(1);
    expect(checkPluginApiVersion(meta)).toEqual({ ok: true, version: 1 });
    expect(isAllowed(meta)).toBe(true);
  });

  test('a newer contract is refused with a reason that names the supported range', () => {
    const meta = { ...base, bridgeApi: 2 };
    const verdict = checkPluginApiVersion(meta);
    expect(verdict.ok).toBe(false);
    expect(verdict).toMatchObject({ reason: expect.stringContaining('1..1') });
    expect(pluginApiVersion(meta)).toBeNull();
    const result = validateManifest(meta);
    expect(result.ok).toBe(false);
    expect(result.reasons).toEqual([expect.stringContaining('bridgeApi')]);
    const warn = jest.fn();
    expect(isAllowed(meta, { warn })).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['zero', 0], ['negative', -1], ['fraction', 1.5], ['string', '1'], ['null', null], ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY], ['array', [1]], ['object', { major: 1 }], ['boolean', true],
    ['symbol', Symbol('api')],
  ])('a malformed bridgeApi (%s) is refused rather than defaulted', (_label, bridgeApi) => {
    const meta = { ...base, bridgeApi };
    expect(checkPluginApiVersion(meta)).toMatchObject({ ok: false, reason: expect.stringContaining('bridgeApi') });
    expect(pluginApiVersion(meta)).toBeNull();
    expect(validateManifest(meta).ok).toBe(false);
  });

  test('version refusal is reported alongside unrelated manifest problems', () => {
    const result = validateManifest({ ...base, bridgeApi: 7, permissions: ['admin:write'] });
    expect(result.ok).toBe(false);
    expect(result.reasons).toHaveLength(2);
    expect(result.reasons.some((r) => r.includes('bridgeApi'))).toBe(true);
    expect(result.reasons.some((r) => r.includes('admin:write'))).toBe(true);
  });

  test.each([
    ['legacy omitted', undefined, true, 1],
    ['v1 exact', 1, true, 1],
    ['v2 future', 2, false, null],
    ['v3 future', 3, false, null],
    ['v10 future', 10, false, null],
    ['MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER, false, null],
    ['MIN_SAFE_INTEGER', Number.MIN_SAFE_INTEGER, false, null],
  ])('compatibility matrix: %s (bridgeApi=%p) -> ok=%s', (_label, bridgeApi, expectedOk, expectedVersion) => {
    const meta = bridgeApi === undefined ? { ...base } : { ...base, bridgeApi };
    const verdict = checkPluginApiVersion(meta);
    expect(verdict.ok).toBe(expectedOk);
    expect(pluginApiVersion(meta)).toBe(expectedVersion);
    expect(validateManifest(meta).ok).toBe(expectedOk);
    expect(isAllowed(meta)).toBe(expectedOk);
  });
});
