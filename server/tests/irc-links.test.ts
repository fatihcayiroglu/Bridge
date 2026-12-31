// D10-05-46: a Bridge server's link to IRC, against a small IRC server of the test's own on loopback: SASL or
// nothing, joining, answering PINGs, flood control, relaying both ways through moderation, and coming back.
import net from 'node:net';

import { IrcConnection } from '../lib/irc/connection';
import type { IrcEnd, IrcLine } from '../lib/irc/connection';
import { backoff, IrcLinks, readConfig } from '../lib/irc/links';
import type { IrcNetwork, IrcSink } from '../lib/irc/links';
import { parse } from '../lib/irc/protocol';

interface FakeOptions {
  account?: { user: string; password: string };
  offerSasl?: boolean;
  takenNicks?: string[];
}

/** An IRC server that speaks just enough of the protocol, and keeps every line it was sent. */
class FakeIrc {
  server: net.Server;
  port = 0;
  lines: string[] = [];
  clients: net.Socket[] = [];
  private nicks = new Map<net.Socket, string>();

  constructor(private readonly options: FakeOptions = {}) {
    this.server = net.createServer((socket) => this.accept(socket));
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  async close(): Promise<void> {
    for (const c of this.clients) c.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  say(text: string): void {
    for (const c of this.clients) c.write(`${text}\r\n`);
  }

  async waitFor(match: (line: string) => boolean, ms = 3000): Promise<string> {
    const started = Date.now();
    for (;;) {
      const found = this.lines.find(match);
      if (found) return found;
      if (Date.now() - started > ms) throw new Error(`no line matched; got:\n${this.lines.join('\n')}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  private accept(socket: net.Socket): void {
    this.clients.push(socket);
    let buffer = '';
    let capDone = false;
    let user = false;
    let welcomed = false;
    const welcome = () => {
      const nick = this.nicks.get(socket);
      if (!welcomed && capDone && user && nick) {
        welcomed = true;
        socket.write(`:irc.test 001 ${nick} :Welcome\r\n`);
      }
    };
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let at: number;
      while ((at = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        this.lines.push(line);
        const m = parse(line);
        if (!m) continue;
        const nick = this.nicks.get(socket) ?? '*';
        switch (m.command) {
          case 'CAP':
            if (m.params[0] === 'LS') socket.write(`:irc.test CAP * LS :multi-prefix${this.options.offerSasl === false ? '' : ' sasl=PLAIN'}\r\n`);
            else if (m.params[0] === 'REQ') socket.write(`:irc.test CAP * ACK :${m.params[1]}\r\n`);
            else if (m.params[0] === 'END') { capDone = true; welcome(); }
            break;
          case 'AUTHENTICATE':
            if (m.params[0] === 'PLAIN') socket.write('AUTHENTICATE +\r\n');
            else {
              const [, u, p] = Buffer.from(m.params[0], 'base64').toString().split('\0');
              const good = this.options.account && u === this.options.account.user && p === this.options.account.password;
              socket.write(good ? `:irc.test 903 ${nick} :SASL authentication successful\r\n` : `:irc.test 904 ${nick} :SASL authentication failed\r\n`);
            }
            break;
          case 'NICK':
            if (this.options.takenNicks?.includes(m.params[0])) socket.write(`:irc.test 433 * ${m.params[0]} :Nickname is already in use\r\n`);
            else { this.nicks.set(socket, m.params[0]); welcome(); }
            break;
          case 'USER':
            user = true;
            welcome();
            break;
          case 'JOIN':
            socket.write(`:${nick}!u@bridge.test JOIN ${m.params[0]}\r\n`);
            break;
          case 'QUIT':
            socket.end();
            break;
          default:
        }
      }
    });
    socket.on('error', () => undefined);
  }
}

const connectTo = (fake: FakeIrc) => net.connect(fake.port, '127.0.0.1');

function ended(connection: IrcConnection): Promise<[IrcEnd, string | undefined]> {
  return new Promise((resolve) => connection.on('ended', (why, detail) => resolve([why, detail])));
}

function registered(connection: IrcConnection): Promise<string> {
  return new Promise((resolve) => connection.on('registered', resolve));
}

function joined(connection: IrcConnection): Promise<string> {
  return new Promise((resolve) => connection.on('joined', resolve));
}

describe('a connection to an IRC network', () => {
  let fake: FakeIrc;
  afterEach(async () => fake && fake.close());

  it('signs in with SASL, then joins its channels', async () => {
    fake = new FakeIrc({ account: { user: 'relay', password: 'secret' } });
    await fake.listen();
    const c = new IrcConnection(connectTo(fake), { nick: 'BridgeRelay', sasl: { user: 'relay', password: 'secret' }, channels: ['#bridge'] });
    expect(await registered(c)).toBe('BridgeRelay');
    expect(await joined(c)).toBe('#bridge');
    expect(c.isJoined('#Bridge')).toBe(true);
    const order = fake.lines.map((l) => l.split(' ')[0] + (l.startsWith('CAP') ? ` ${l.split(' ')[1]}` : ''));
    expect(order.indexOf('AUTHENTICATE')).toBeLessThan(order.indexOf('CAP END'));
    c.quit();
  });

  it('never joins without SASL when an account is given and refused', async () => {
    fake = new FakeIrc({ account: { user: 'relay', password: 'other' } });
    await fake.listen();
    const c = new IrcConnection(connectTo(fake), { nick: 'BridgeRelay', sasl: { user: 'relay', password: 'secret' }, channels: ['#bridge'] });
    const [why] = await ended(c);
    expect(why).toBe('sasl-refused');
    expect(fake.lines.some((l) => l.startsWith('JOIN') || l === 'CAP END')).toBe(false);
  });

  it('never goes on without SASL when the network does not offer it', async () => {
    fake = new FakeIrc({ offerSasl: false });
    await fake.listen();
    const c = new IrcConnection(connectTo(fake), { nick: 'BridgeRelay', sasl: { user: 'relay', password: 'secret' }, channels: ['#bridge'] });
    expect((await ended(c))[0]).toBe('sasl-refused');
  });

  it('takes another nick when its own is taken, and gives up after three', async () => {
    fake = new FakeIrc({ takenNicks: ['relay'] });
    await fake.listen();
    const c = new IrcConnection(connectTo(fake), { nick: 'relay', channels: [] });
    expect(await registered(c)).toBe('relay_');
    c.quit();
    await fake.close();
    fake = new FakeIrc({ takenNicks: ['relay', 'relay_', 'relay__', 'relay___'] });
    await fake.listen();
    const d = new IrcConnection(connectTo(fake), { nick: 'relay', channels: [] });
    expect((await ended(d))[0]).toBe('nick-taken');
  });

  it('answers PING, passes on what is said in its channels and nothing else', async () => {
    fake = new FakeIrc();
    await fake.listen();
    const c = new IrcConnection(connectTo(fake), { nick: 'relay', channels: ['#bridge'] });
    await joined(c);
    const said: IrcLine[] = [];
    c.on('line', (l) => said.push(l));
    fake.say('PING :abc');
    fake.say(':ada!a@h PRIVMSG #bridge :\x02hello\x02 there');
    fake.say(':ada!a@h PRIVMSG #bridge :\x01ACTION waves\x01');
    fake.say(':ada!a@h PRIVMSG #bridge :\x01VERSION\x01');
    fake.say(':ada!a@h PRIVMSG relay :a private word');
    fake.say(':ada!a@h PRIVMSG #elsewhere :not joined');
    fake.say(':relay!u@h PRIVMSG #bridge :its own echo');
    await fake.waitFor((l) => l === 'PONG abc');
    await new Promise((r) => setTimeout(r, 50));
    expect(said).toEqual([
      { channel: '#bridge', nick: 'ada', text: 'hello there', action: false },
      { channel: '#bridge', nick: 'ada', text: 'waves', action: true },
    ]);
    c.quit();
  });

  it('sends no faster than the network allows', async () => {
    fake = new FakeIrc();
    await fake.listen();
    const c = new IrcConnection(connectTo(fake), { nick: 'relay', channels: ['#bridge'], burst: 3, everyMs: 100 });
    await joined(c);
    // The JOIN took one of the three.
    for (let i = 0; i < 8; i += 1) c.say('#bridge', `line ${i}`);
    await new Promise((r) => setTimeout(r, 30));
    const now = fake.lines.filter((l) => l.startsWith('PRIVMSG')).length;
    expect(now).toBeLessThanOrEqual(3);
    expect(c.waitingLines).toBeGreaterThan(0);
    await fake.waitFor((l) => l === 'PRIVMSG #bridge :line 7', 3000);
    expect(c.say('#notjoined', 'x')).toBe(0);
    c.quit();
  });

  it('ends a connection that stays silent after it was asked', async () => {
    fake = new FakeIrc();
    await fake.listen();
    const c = new IrcConnection(connectTo(fake), { nick: 'relay', channels: [], idleMs: 50, answerMs: 50 });
    await registered(c);
    expect((await ended(c))[0]).toBe('silent');
    expect(fake.lines).toContain('PING bridge');
  });

  it('keeps track of its nick and channels, and of what the network says', async () => {
    fake = new FakeIrc();
    await fake.listen();
    const c = new IrcConnection(connectTo(fake), { nick: 'relay', channels: ['#a', '#b'] });
    await registered(c);
    while (!c.isJoined('#b')) await new Promise((r) => setTimeout(r, 10));
    fake.say('PING');
    fake.say(':relay!u@h NICK relay2');
    fake.say(':other!u@h NICK other2');
    fake.say(':irc.test 433 * relay :ignored once registered');
    fake.say(':relay2!u@h PART #a');
    fake.say(':op!u@h KICK #b someone :not us');
    fake.say(':someone!u@h JOIN #b');
    fake.say(':irc.test NOTICE relay2 :hello');
    fake.say('not a line at all');
    await fake.waitFor((l) => l === 'PONG bridge');
    await new Promise((r) => setTimeout(r, 50));
    expect(c.nick).toBe('relay2');
    expect(c.isJoined('#a')).toBe(false);
    expect(c.isJoined('#b')).toBe(true);
    fake.say(':op!u@h KICK #b relay2 :bye');
    await new Promise((r) => setTimeout(r, 50));
    expect(c.isJoined('#b')).toBe(false);
    const end = ended(c);
    fake.say('ERROR :Closing link (K-lined)');
    expect(await end).toEqual(['refused', 'Closing link (K-lined)']);
    // After the end nothing is sent, and a second quit is nothing.
    c.send('PRIVMSG #b :late');
    c.quit();
    expect(fake.lines).not.toContain('PRIVMSG #b :late');
  });

  it('reads a list of capabilities in several lines, and ends a line that never ends', async () => {
    fake = new FakeIrc();
    await fake.listen();
    const socket = connectTo(fake);
    const c = new IrcConnection(socket, { nick: 'relay', channels: [] });
    await registered(c);
    const end = ended(c);
    fake.say(`:irc.test CAP * LS * :one`);
    fake.say(`:irc.test CAP * NAK :sasl`);
    for (const client of fake.clients) client.write('x'.repeat(70 * 1024));
    expect(await end).toEqual(['error', 'line too long']);
  });

  it('refuses a nick or a channel IRC does not take', () => {
    const socket = new net.Socket();
    expect(() => new IrcConnection(socket, { nick: '1bad', channels: [] })).toThrow();
    expect(() => new IrcConnection(socket, { nick: 'ok', channels: ['nochannel'] })).toThrow();
    socket.destroy();
  });
});

describe('the operator\'s configuration', () => {
  const one = (n: Record<string, unknown>, env: Record<string, string> = {}) =>
    readConfig({ BRIDGE_IRC_LINKS: JSON.stringify({ networks: [n] }), ...env });
  const good = { name: 'libera', host: 'irc.libera.chat', nick: 'BridgeRelay', links: [{ serverId: 's1', channelId: 'c1', ircChannel: '#bridge' }] };

  it('is off without it', () => {
    expect(readConfig({})).toEqual([]);
    expect(readConfig({ BRIDGE_IRC_LINKS: '  ' })).toEqual([]);
  });

  it('reads a network, with TLS on 6697 and its password from a variable of its own', () => {
    const [n] = one({ ...good, sasl: { user: 'relay', passwordEnv: 'IRC_PASSWORD' } }, { IRC_PASSWORD: 'secret' });
    expect(n).toEqual({ ...good, port: 6697, sasl: { user: 'relay', password: 'secret' } });
  });

  it('refuses the whole of a configuration that is wrong in any part', () => {
    expect(() => readConfig({ BRIDGE_IRC_LINKS: '{' })).toThrow('not JSON');
    expect(() => readConfig({ BRIDGE_IRC_LINKS: '{}' })).toThrow('no list');
    expect(() => one({ ...good, name: 'Libera Chat' })).toThrow();
    expect(() => readConfig({ BRIDGE_IRC_LINKS: JSON.stringify({ networks: [good, good] }) })).toThrow();
    expect(() => one({ ...good, host: 'localhost' })).toThrow('host');
    expect(() => one({ ...good, port: 70000 })).toThrow('port');
    expect(() => one({ ...good, nick: 'bad nick' })).toThrow('nick');
    expect(() => one({ ...good, sasl: { user: 'relay', passwordEnv: 'MISSING_VAR' } })).toThrow('holds no password');
    expect(() => one({ ...good, sasl: { user: 'relay', password: 'inline' } })).toThrow('SASL');
    expect(() => one({ ...good, links: [] })).toThrow('no links');
    expect(() => one({ ...good, links: [{ serverId: 's', channelId: 'c', ircChannel: 'bridge' }] })).toThrow('not an IRC channel');
    expect(() => one({ ...good, links: [{ serverId: '', channelId: 'c', ircChannel: '#b' }] })).toThrow();
    expect(() => one({ ...good, links: [{ serverId: 's', channelId: 'c', ircChannel: '#a' }, { serverId: 's', channelId: 'c', ircChannel: '#b' }] })).toThrow('twice');
  });

  it('waits longer each time, and a quarter hour after a refused account', () => {
    expect(backoff(0, 'closed')).toBe(5_000);
    expect(backoff(1, 'error')).toBe(10_000);
    expect(backoff(20, 'silent')).toBe(300_000);
    expect(backoff(0, 'sasl-refused')).toBe(900_000);
    expect(backoff(0, 'nick-taken')).toBe(900_000);
  });
});

describe('links between Bridge channels and IRC channels', () => {
  let fake: FakeIrc;
  let links: IrcLinks | null = null;
  afterEach(async () => {
    links?.stop();
    links = null;
    if (fake) await fake.close();
  });

  const network = (port: number): IrcNetwork => ({
    name: 'test', host: 'irc.test', port, nick: 'relay',
    links: [{ serverId: 's1', channelId: 'c1', ircChannel: '#bridge' }],
  });

  function sink(refuse = false, fail = false) {
    const written: Array<Record<string, string>> = [];
    const asked: Array<Record<string, string>> = [];
    const s: IrcSink = {
      refused: async (input) => {
        asked.push(input);
        if (fail) throw new Error('moderation unavailable');
        return refuse;
      },
      write: async (input) => { written.push(input); },
    };
    return { s, written, asked };
  }

  async function up(fakeIrc: FakeIrc, s: IrcSink, logs: string[] = []): Promise<IrcLinks> {
    const l = new IrcLinks([network(fakeIrc.port)], s, { log: (e) => logs.push(e) }, () => connectTo(fakeIrc), () => 20);
    l.start();
    const started = Date.now();
    while (!l.connection('test')?.isJoined('#bridge')) {
      if (Date.now() - started > 3000) throw new Error('never joined');
      await new Promise((r) => setTimeout(r, 10));
    }
    return l;
  }

  it('relays a Bridge message to its IRC channel with the speaker\'s name, and only that', async () => {
    fake = new FakeIrc();
    await fake.listen();
    links = await up(fake, sink().s);
    expect(links.relayOut({ serverId: 's1', channelId: 'c1', userId: 'u1', displayName: 'Ada\r\nQUIT', content: 'hello\nworld', type: 'normal' })).toBe(2);
    await fake.waitFor((l) => l === 'PRIVMSG #bridge :<Ada  QUIT> hello');
    // One word needs no colon in front.
    await fake.waitFor((l) => l === 'PRIVMSG #bridge world');
    // Not what came from IRC, not another channel, not a file or an encrypted message, not an empty one.
    expect(links.relayOut({ serverId: 's1', channelId: 'c1', userId: 'irc:test', content: 'loop' })).toBe(0);
    expect(links.relayOut({ serverId: 's1', channelId: 'c2', userId: 'u1', content: 'other' })).toBe(0);
    expect(links.relayOut({ serverId: 's2', channelId: 'c1', userId: 'u1', content: 'other server' })).toBe(0);
    expect(links.relayOut({ serverId: 's1', channelId: 'c1', userId: 'u1', content: '', type: 'normal' })).toBe(0);
    expect(links.relayOut({ serverId: 's1', channelId: 'c1', userId: 'u1', content: 'x', type: 'e2ee' })).toBe(0);
    expect(links.relayOut({ serverId: 's1', channelId: 'c1', userId: 'u1', content: 'x', type: 'file' })).toBe(0);
  });

  it('writes what is said on IRC into the linked channel, through moderation', async () => {
    fake = new FakeIrc();
    await fake.listen();
    const { s, written, asked } = sink();
    links = await up(fake, s);
    fake.say(':ada!a@h PRIVMSG #bridge :hi from IRC');
    fake.say(':ada!a@h PRIVMSG #bridge :\x01ACTION waves\x01');
    const started = Date.now();
    while (written.length < 2 && Date.now() - started < 3000) await new Promise((r) => setTimeout(r, 10));
    expect(asked[0]).toEqual({ principalId: 'irc:test', serverId: 's1', channelId: 'c1', displayName: 'ada (IRC)', content: 'hi from IRC' });
    expect(written).toEqual([
      { network: 'test', serverId: 's1', channelId: 'c1', nick: 'ada', content: 'hi from IRC' },
      { network: 'test', serverId: 's1', channelId: 'c1', nick: 'ada', content: '*ada waves*' },
    ]);
  });

  it('writes nothing moderation refuses, or when moderation cannot answer', async () => {
    fake = new FakeIrc();
    await fake.listen();
    const refused = sink(true);
    const logs: string[] = [];
    links = await up(fake, refused.s, logs);
    fake.say(':ada!a@h PRIVMSG #bridge :bad words');
    const started = Date.now();
    while (!logs.includes('irc.in.refused') && Date.now() - started < 3000) await new Promise((r) => setTimeout(r, 10));
    expect(refused.written).toEqual([]);
    links.stop();
    await fake.close();

    fake = new FakeIrc();
    await fake.listen();
    const failing = sink(false, true);
    const failLogs: string[] = [];
    links = await up(fake, failing.s, failLogs);
    fake.say(':ada!a@h PRIVMSG #bridge :anything');
    const again = Date.now();
    while (!failLogs.includes('irc.in.failed') && Date.now() - again < 3000) await new Promise((r) => setTimeout(r, 10));
    expect(failing.written).toEqual([]);
  });

  it('connects again when the network drops it, and stops for good when told', async () => {
    fake = new FakeIrc();
    await fake.listen();
    const logs: string[] = [];
    links = await up(fake, sink().s, logs);
    for (const c of fake.clients) c.destroy();
    const started = Date.now();
    while (fake.clients.length < 2 && Date.now() - started < 3000) await new Promise((r) => setTimeout(r, 10));
    expect(fake.clients.length).toBe(2);
    expect(logs).toContain('irc.ended');
    while (!links.connection('test')?.isJoined('#bridge') && Date.now() - started < 3000) await new Promise((r) => setTimeout(r, 10));
    links.stop();
    expect(links.relayOut({ serverId: 's1', channelId: 'c1', userId: 'u1', content: 'after stop' })).toBe(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(fake.clients.length).toBe(2);
  });

  it('retries when the network cannot even be dialled', async () => {
    const logs: Array<[string, Record<string, unknown>]> = [];
    let dials = 0;
    links = new IrcLinks([network(1)], sink().s, { log: (e, d) => logs.push([e, d]) }, () => {
      dials += 1;
      throw new Error('no route');
    }, () => 10);
    links.start();
    await new Promise((r) => setTimeout(r, 80));
    expect(dials).toBeGreaterThan(1);
    expect(logs[0]).toEqual(['irc.ended', expect.objectContaining({ why: 'error', detail: 'no route' })]);
  });
});
