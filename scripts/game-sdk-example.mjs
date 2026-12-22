import { pathToFileURL } from 'node:url';

/** Minimal client for the experimental Bridge Game SDK. */
export function createGameClient(base, token) {
  const origin = new URL(base);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname);
  if ((origin.protocol !== 'https:' && !(local && origin.protocol === 'http:')) ||
      origin.username || origin.password || origin.search || origin.hash) {
    throw new TypeError('Use the Bridge HTTPS URL or a loopback HTTP test instance');
  }
  if (!/^bsdk_[A-Za-z0-9_-]{43}$/.test(token ?? '')) throw new TypeError('A Bridge game grant token is required');

  async function call(method, path, body) {
    const response = await fetch(`${origin.href.replace(/\/$/, '')}/api/v1/sdk/${path}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      const error = new Error(`Bridge Game SDK returned HTTP ${response.status}`);
      error.status = response.status;
      error.retryAfter = response.headers.get('retry-after');
      throw error;
    }
    return response.json();
  }

  return {
    grant: () => call('GET', 'me'),
    setPresence: (presence) => call('PUT', 'presence', presence),
    clearPresence: () => call('DELETE', 'presence'),
    voice: () => call('GET', 'voice'),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const client = createGameClient(process.env.BRIDGE_SDK_URL, process.env.BRIDGE_SDK_TOKEN);
    const result = process.argv[2] === 'clear' ? await client.clearPresence() :
      process.argv[2] === 'voice' ? await client.voice() :
      process.argv[2] === 'presence' ? await client.setPresence({ state: process.argv[3] ?? 'In a match' }) :
      await client.grant();
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
