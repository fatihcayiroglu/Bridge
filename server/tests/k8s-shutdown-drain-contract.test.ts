// server/tests/k8s-shutdown-drain-contract.test.ts
//
// X-P9-E: the shipped Kubernetes manifests must use the readiness drain (lib/gracefulShutdown.ts) and give the pod
// enough termination grace for it: terminationGracePeriodSeconds × 1000 > drain + the 10 s close budget
// (runtime.ts createGracefulShutdown timeoutMs default). Otherwise the kubelet SIGKILLs a node mid-close.
// Static checks only: the plain manifest is parsed; the Helm chart is checked as text (no helm binary on this host),
// including the template's own render-time guard.
import fs from 'fs';
import path from 'path';
// js-yaml ships no types here; same typed require as alert-rules-metric-contract.test.ts.
const yaml = require('js-yaml') as { load(src: string): unknown; loadAll(src: string): unknown[] };

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const CLOSE_BUDGET_MS = 10_000;

type Container = { name: string; env?: Array<{ name: string; value?: string }> };
type Deployment = { kind: string; metadata: { name: string }; spec: { template: { spec: { terminationGracePeriodSeconds?: number; containers: Container[] } } } };

describe('k8s/bridge.yaml', () => {
  const docs = yaml.loadAll(read('k8s/bridge.yaml')) as Array<Deployment | null>;
  const deployment = docs.find((d): d is Deployment => d?.kind === 'Deployment')!;
  const pod = deployment.spec.template.spec;
  const bridge = pod.containers.find(c => c.name === 'bridge')!;

  test('sets a readiness drain within the accepted range', () => {
    const drain = bridge.env?.find(e => e.name === 'BRIDGE_SHUTDOWN_READINESS_DRAIN_MS')?.value;
    expect(drain).toMatch(/^\d+$/);
    expect(Number(drain)).toBeGreaterThan(0);
    expect(Number(drain)).toBeLessThanOrEqual(60_000);
  });

  test('termination grace exceeds drain + close budget', () => {
    const drain = Number(bridge.env?.find(e => e.name === 'BRIDGE_SHUTDOWN_READINESS_DRAIN_MS')?.value);
    expect(Number.isSafeInteger(pod.terminationGracePeriodSeconds)).toBe(true);
    expect(pod.terminationGracePeriodSeconds! * 1000).toBeGreaterThan(drain + CLOSE_BUDGET_MS);
  });
});

describe('k8s/helm/bridge', () => {
  const values = yaml.load(read('k8s/helm/bridge/values.yaml')) as {
    terminationGracePeriodSeconds?: number; shutdown?: { readinessDrainMs?: number };
  };
  const template = read('k8s/helm/bridge/templates/deployment.yaml');

  test('values default a drain and a sufficient grace period', () => {
    const drain = values.shutdown?.readinessDrainMs;
    expect(Number.isSafeInteger(drain)).toBe(true);
    expect(drain!).toBeGreaterThan(0);
    expect(drain!).toBeLessThanOrEqual(60_000);
    expect(values.terminationGracePeriodSeconds! * 1000).toBeGreaterThan(drain! + CLOSE_BUDGET_MS);
  });

  test('the template renders both values and refuses an insufficient grace period at render time', () => {
    expect(template).toMatch(/terminationGracePeriodSeconds: \{\{ \.Values\.terminationGracePeriodSeconds \}\}/);
    expect(template).toMatch(/- name: BRIDGE_SHUTDOWN_READINESS_DRAIN_MS\s+value: \{\{ \.Values\.shutdown\.readinessDrainMs \| quote \}\}/);
    expect(template).toMatch(/fail "terminationGracePeriodSeconds must exceed shutdown\.readinessDrainMs \+ 10 s/);
  });
});
