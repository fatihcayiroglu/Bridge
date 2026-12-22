/**
 * P9: circuit-breaker guard for outbound calls to a named dependency.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P9-STATUS.md).
 * OFF unless `BRIDGE_OUTBOUND_BREAKER=1`. Off (the default) this is exactly
 * `fetchT(url, options)`: same call, same result, same errors.
 *
 * On, each dependency name gets one `CircuitBreaker` (lib/resilience.ts):
 *   - a thrown error (timeout, connection failure) or an HTTP 5xx counts as a
 *     failure; the 5xx response is still returned to the caller unchanged;
 *   - an `SSRFError` never counts: it is this server refusing a destination, not
 *     the dependency failing, and it must not open a circuit;
 *   - while the circuit is open the call is refused with `CircuitOpenError`
 *     before any network activity. Callers already handle a thrown fetch error
 *     (a timeout looks the same to them); nothing is fabricated in its place.
 *
 * The breaker state is per process. It is not shared between nodes.
 */
import { fetchT, type FetchOptions } from './fetch';
// Imported from its origin (fetch.ts only re-exports it) so the class is real even where fetch.ts is mocked.
import { SSRFError } from './ssrfGuard';
import { CircuitBreaker, type CircuitSnapshot } from './resilience';

const FAILURE_THRESHOLD = 5;
const OPEN_MS = 10_000;
const MAX_OPEN_MS = 5 * 60_000;
const DEPENDENCY = /^[a-z][a-z0-9-]{0,47}$/;

/** Carries a 5xx response out of `execute` so it counts as a failure but is still returned. */
class UpstreamStatus extends Error {
  constructor(readonly response: Response) {
    super('upstream 5xx');
  }
}

const breakers = new Map<string, CircuitBreaker>();

export function outboundBreakerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BRIDGE_OUTBOUND_BREAKER === '1';
}

function breakerFor(dependency: string): CircuitBreaker {
  let breaker = breakers.get(dependency);
  if (!breaker) {
    breaker = new CircuitBreaker({
      name: dependency,
      failureThreshold: FAILURE_THRESHOLD,
      openMs: OPEN_MS,
      maxOpenMs: MAX_OPEN_MS,
      isFailure: (error) => !(error instanceof SSRFError),
    });
    breakers.set(dependency, breaker);
  }
  return breaker;
}

export async function guardedFetch(dependency: string, url: string | URL, options: FetchOptions = {}): Promise<Response> {
  if (!DEPENDENCY.test(dependency)) throw new TypeError('Invalid outbound dependency name');
  if (!outboundBreakerEnabled()) return fetchT(url, options);
  try {
    return await breakerFor(dependency).execute(async () => {
      const response = await fetchT(url, options);
      if (response.status >= 500) throw new UpstreamStatus(response);
      return response;
    });
  } catch (error) {
    if (error instanceof UpstreamStatus) return error.response;
    throw error;
  }
}

/** Current breaker states, for health reporting and tests. Names only; no URLs. */
export function outboundBreakerSnapshots(): CircuitSnapshot[] {
  return [...breakers.values()].map((breaker) => breaker.snapshot());
}

export function _resetOutboundBreakersForTest(): void {
  breakers.clear();
}
