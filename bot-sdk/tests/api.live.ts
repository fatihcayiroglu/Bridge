// bot-sdk/tests/api.live.ts — D10-40-03 against a real server. Not part of the unit run: beside a running server,
//   BRIDGE_DEV_URL=http://127.0.0.1:3000 npx jest --ci --testMatch '**/tests/api.live.ts'
import { BridgeApi } from '../src';

describe('against a real server (BRIDGE_DEV_URL)', () => {
  it('signs up and in, makes a community with a channel, and reads them back', async () => {
    const base = process.env.BRIDGE_DEV_URL;
    if (!base) throw new Error('BRIDGE_DEV_URL must name the live test server');
    const name = `sdk_${Date.now().toString(36)}`;
    const password = `Sdk-${Math.random().toString(36).slice(2)}!9a`;
    const api = new BridgeApi({ baseUrl: base });
    const made = await api.call('register', { body: { username: name, password, birthDate: '1990-01-01' } });
    expect(made).toBeTruthy();
    await api.signIn(name, password);
    const server = (await api.call('createServer', { body: { name: 'SDK' } })) as { _id?: string; id?: string };
    const serverId = String(server._id ?? server.id);
    const mine = (await api.call('listMyServers')) as Array<{ _id?: string; id?: string }>;
    expect(mine.some((s) => String(s._id ?? s.id) === serverId)).toBe(true);
    await api.call('postServersSidChannels', { params: { sid: serverId }, body: { name: 'sdk-kanal', type: 'text' } });
    const channels = (await api.call('getServersSidChannels', { params: { sid: serverId } })) as unknown;
    expect(JSON.stringify(channels)).toContain('sdk-kanal');
    const refused = await new BridgeApi({ baseUrl: base }).call('listMyServers').catch((e: unknown) => e);
    expect(refused).toMatchObject({ status: 401 });
  });
});
