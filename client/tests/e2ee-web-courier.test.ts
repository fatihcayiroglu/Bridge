// The courier of encrypted conversations in the web client, over a delivery service with the server's rules and
// devices with the module's rules (tests/helpers/e2ee-world.ts). The real module runs the same courier in the Rust job.
import { describe, expect, it } from 'vitest';
import { Courier, PostError, pairOf, type CourierEvents, type Line, type Standing, type Trouble } from '../js/core/e2ee/courier.ts';
import { DeliveryService, FakeDevice } from './helpers/e2ee-world.ts';
import { E2eeError } from '../js/core/e2ee/device.ts';

const DM = 'ada_bora';

class Seen implements CourierEvents {
  said: Array<{ conversation: string; lines: Line[]; tone: string }> = [];
  stood: Array<[string, Standing]> = [];
  troubles: Trouble[] = [];
  failures: Array<[string, string, string]> = [];
  plains: Array<[string, string, string]> = [];
  lines(conversation: string, lines: Line[], tone: string) { this.said.push({ conversation, lines, tone }); }
  standing(conversation: string, standing: Standing) { this.stood.push([conversation, standing]); }
  trouble(kind: Trouble) { this.troubles.push(kind); }
  failed(conversation: string, nonce: string, why: string) { this.failures.push([conversation, nonce, why]); }
  plain(conversation: string, text: string, nonce: string) { this.plains.push([conversation, text, nonce]); }
  last() { return this.stood.at(-1)?.[1]; }
  texts() { return this.said.flatMap((s) => s.lines).filter((l) => l.entry.state === 'said').map((l) => l.entry.text); }
}

function person(server: DeliveryService, user: string, now = () => 0) {
  const device = new FakeDevice(user);
  const seen = new Seen();
  const courier = new Courier(device, server.as(user, device.id.device), device.id, seen, now);
  return { device, seen, courier };
}

async function pair(server = new DeliveryService()) {
  server.room(DM, ['ada', 'bora']);
  const ada = person(server, 'ada');
  const bora = person(server, 'bora');
  for (const one of [ada, bora]) {
    expect(await one.courier.register()).toBe(true);
    one.courier.know(DM, true);
  }
  await ada.courier.begin(DM);
  await bora.courier.settle(DM);
  return { server, ada, bora };
}

const texts = async (one: ReturnType<typeof person>) => (await one.courier.page(DM, null)).filter((l) => l.entry.state === 'said').map((l) => l.entry.text);

describe('an encrypted direct conversation', () => {
  it('is begun by one, joined by the other, and carries messages both ways', async () => {
    const { server, ada, bora } = await pair();
    expect(ada.seen.last()).toBe('active');
    expect(bora.seen.last()).toBe('active');
    expect(server.conversations.get(DM)!.state).toMatchObject({ epoch: 1 });
    await ada.courier.send(DM, 'hello', 'n1');
    await bora.courier.settle(DM);
    expect(bora.seen.texts()).toEqual(['hello']);
    expect(bora.seen.said.at(-1)!.tone).toBe('news');
    await bora.courier.send(DM, 'and back', 'n2');
    await ada.courier.settle(DM);
    expect(await texts(ada)).toEqual(['hello', 'and back']);
    // What the server keeps names no word of it.
    expect(JSON.stringify(server.conversations.get(DM)!.log.map((l) => l.position))).not.toContain('hello');
    expect(pairOf(DM, true)).toEqual(['ada', 'bora']);
    expect(pairOf('g1', false)).toBeNull();
  });

  it('is edited and deleted by its sender', async () => {
    const { ada, bora } = await pair();
    await ada.courier.send(DM, 'typo', 'n1');
    const [line] = (await ada.courier.page(DM, null)).filter((l) => l.entry.state === 'said');
    await ada.courier.edit(DM, line!.entry.id, 'fixed');
    await bora.courier.settle(DM);
    expect(await texts(bora)).toEqual(['fixed']);
    await ada.courier.remove(DM, line!.entry.id);
    await bora.courier.settle(DM);
    expect(await texts(bora)).toEqual([]);
    ada.device.breakOnce.add('send');
    await ada.courier.edit(DM, line!.entry.id, 'x');
    expect(ada.seen.troubles).toEqual(['not-done']);
  });

  it('goes as before where the server has no encryption, and is not begun with nobody to read it', async () => {
    const server = new DeliveryService();
    server.room('ada_cem', ['ada', 'cem']);
    const ada = person(server, 'ada');
    await ada.courier.register();
    ada.courier.know('ada_cem', true);
    await ada.courier.send('ada_cem', 'plain hi', 'p1');
    expect(ada.seen.plains).toEqual([['ada_cem', 'plain hi', 'p1']]);
    await ada.courier.begin('ada_cem');
    expect(ada.seen.troubles).toEqual(['nobody-ready']);
    await ada.courier.settle('ada_cem');
    expect(ada.seen.last()).toBe('plain');
    server.down.add('conversation');
    await ada.courier.send('ada_cem', 'x', 'p2');
    expect(ada.seen.failures).toEqual([['ada_cem', 'p2', 'NOT_REACHED']]);
    server.refuseOnce.set('conversation', new PostError(404, 'NOT_FOUND'));
    await ada.courier.send('ada_cem', 'x', 'p3');
    expect(ada.seen.failures.at(-1)).toEqual(['ada_cem', 'p3', 'NOT_FOUND']);
    server.down.add('conversation');
    await ada.courier.begin('ada_cem');
    expect(ada.seen.troubles.at(-1)).toBe('not-reached');
  });

  it('takes the same message once, however often the page sends it', async () => {
    const { server, ada } = await pair();
    server.down.add('append');
    await ada.courier.send(DM, 'once', 'same');
    expect(ada.seen.last()).toBe('stopped');
    await ada.courier.send(DM, 'once', 'same');
    expect(server.conversations.get(DM)!.log).toHaveLength(2);
  });
});

describe('members', () => {
  it('lets in another device of the other person by itself, and one of one’s own only after its code was compared', async () => {
    const { server, ada, bora } = await pair();
    const bora2 = person(server, 'bora');
    await bora2.courier.register();
    bora2.courier.know(DM, true);
    // Ada lets Bora's further device in? No: whoever is in lets their own devices in, Bora after comparing.
    await ada.courier.settle(DM);
    await bora.courier.settle(DM);
    await bora2.courier.settle(DM);
    expect(bora2.seen.last()).toBe('outside');
    await bora.courier.admit('99999');
    expect(bora.seen.troubles).toEqual(['no-such-device']);
    const code = `${bora2.device.id.device.slice(0, 5)} 4`;
    await bora.courier.admit(code);
    await bora2.courier.settle(DM);
    expect(bora2.seen.last()).toBe('active');
    await ada.courier.send(DM, 'to both', 'n');
    await bora2.courier.settle(DM);
    expect(await texts(bora2)).toEqual(['to both']);

    // A device of somebody else who is in comes in through them; one that signs out goes out.
    const ada2 = person(server, 'ada');
    await ada2.courier.register();
    ada2.courier.know(DM, true);
    server.signOut(bora2.device.id.device);
    await bora.courier.settle(DM);
    expect(ada.device.rooms.get(DM)!.members.some((m) => m.device === bora2.device.id.device)).toBe(true);
    await ada.courier.settle(DM);
    expect(ada.device.rooms.get(DM)!.members.some((m) => m.device === bora2.device.id.device)).toBe(false);
  });

  it('does not let in one’s own device whose code is not the compared one, and says so', async () => {
    const { server, bora } = await pair();
    const bora2 = person(server, 'bora');
    await bora2.courier.register();
    // Compared, but the server then hands a key package of a third device under that name.
    (bora as unknown as { courier: { admitted: Map<string, string> } }).courier.admitted.set(bora2.device.id.device, 'another code');
    await bora.courier.settle(DM);
    expect(bora.seen.troubles).toEqual(['code-changed']);
  });

  it('has nothing to share and cannot reach the server', async () => {
    const server = new DeliveryService();
    const ada = person(server, 'ada');
    await ada.courier.admit('1');
    expect(ada.seen.troubles).toEqual(['nothing-to-share']);
    const both = await pair();
    both.server.down.add('conversation');
    await both.ada.courier.admit('1');
    expect(both.ada.seen.troubles).toEqual(['not-reached']);
  });

  it('replaces its keys after a pause when the device wants it', async () => {
    let now = 0;
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const ada = person(server, 'ada', () => now);
    const bora = person(server, 'bora', () => now);
    for (const one of [ada, bora]) { await one.courier.register(); one.courier.know(DM, true); }
    await ada.courier.begin(DM);
    await bora.courier.settle(DM);
    const epoch = server.conversations.get(DM)!.state!.epoch;
    ada.device.rooms.get(DM)!.refresh = true;
    await ada.courier.settle(DM);
    expect(server.conversations.get(DM)!.state!.epoch).toBe(epoch);
    now = 3_600_001;
    await ada.courier.settle(DM);
    expect(server.conversations.get(DM)!.state!.epoch).toBe(epoch + 1);
  });

  it('goes on without a device that is gone before its packages come', async () => {
    const { server, ada } = await pair();
    const bora2 = person(server, 'bora');
    await bora2.courier.register();
    const ada2 = person(server, 'ada');
    await ada2.courier.register();
    server.refuseOnce.set('packages', new PostError(409, 'DEVICE_GONE'));
    await ada.courier.settle(DM);
    expect(ada.seen.last()).toBe('active');
  });
});

describe('the order the server keeps', () => {
  it('makes a change again when another came first', async () => {
    const { server, ada, bora } = await pair();
    const ada2 = person(server, 'ada');
    const bora2 = person(server, 'bora');
    await ada2.courier.register();
    await bora2.courier.register();
    (ada.courier as unknown as { admitted: Map<string, string> }).admitted.set(ada2.device.id.device, `${ada2.device.id.device.slice(0, 5)} 3`);
    (bora.courier as unknown as { admitted: Map<string, string> }).admitted.set(bora2.device.id.device, `${bora2.device.id.device.slice(0, 5)} 4`);
    // Both plan before either sends: the second is told it is stale, takes the first in and plans again.
    await Promise.all([ada.courier.settle(DM), bora.courier.settle(DM)]);
    await ada.courier.settle(DM);
    await bora.courier.settle(DM);
    const members = ada.device.rooms.get(DM)!.members.map((m) => m.device).sort();
    expect(members).toEqual([ada.device.id.device, ada2.device.id.device, bora.device.id.device, bora2.device.id.device].sort());
  });

  it('says a device is too far behind when the server forgot what it needs', async () => {
    const { server, ada, bora } = await pair();
    await ada.courier.send(DM, 'a', '1');
    await ada.courier.send(DM, 'b', '2');
    server.forgetUpTo(DM, 2);
    await bora.courier.settle(DM);
    expect(bora.seen.last()).toBe('behind');
  });

  it('stops at a message that breaks a rule, and marks one it cannot read', async () => {
    const { server, bora } = await pair();
    const log = server.conversations.get(DM)!;
    const head = log.state!.head;
    log.log.push({ position: head + 1, at: 9, bytes: 'bm90IGpzb24=', device: 'x', id: 'x' });
    log.state!.head = head + 1;
    await bora.courier.settle(DM);
    expect(bora.seen.said.at(-1)!.lines[0]!.entry.state).toBe('unreadable');
    log.log.push({ position: head + 3, at: 9, bytes: 'e30=', device: 'x', id: 'y' });
    log.log.splice(-1, 1, { position: head + 2, at: 9, bytes: 'e30=', device: 'x', id: 'y' }, { position: head + 4, at: 9, bytes: 'e30=', device: 'x', id: 'z' });
    log.state!.head = head + 4;
    // e30= is "{}": readable as JSON but of no group, so unreadable; the gap after it is refused.
    const device = bora.device;
    const original = device.ask.bind(device);
    device.ask = async (command) => {
      if (command.op === 'receive' && command.position === head + 4) throw Object.assign(new (await import('../js/core/e2ee/device.ts')).E2eeError({ kind: 'refused', why: 'a message is missing before this one' }));
      return original(command);
    };
    await bora.courier.settle(DM);
    expect(bora.seen.last()).toBe('stopped');
  });

  it('fails what waits when the server refuses it for good, and keeps it when it only cannot be reached', async () => {
    const { server, ada } = await pair();
    server.refuseOnce.set('append', new PostError(403, 'BLOCKED'));
    await ada.courier.send(DM, 'blocked', 'b1');
    expect(ada.seen.failures).toEqual([[DM, 'b1', 'BLOCKED']]);
    server.refuseOnce.set('append', new PostError(429, 'RATE_LIMITED'));
    await ada.courier.send(DM, 'later', 'b2');
    expect(ada.seen.last()).toBe('stopped');
    await ada.courier.settle(DM);
    expect(ada.seen.last()).toBe('active');
    expect(ada.seen.failures).toHaveLength(1);
  });

  it('takes a change back when a device it adds is gone, and plans again', async () => {
    const { server, ada } = await pair();
    const ada2 = person(server, 'ada');
    await ada2.courier.register();
    (ada.courier as unknown as { admitted: Map<string, string> }).admitted.set(ada2.device.id.device, `${ada2.device.id.device.slice(0, 5)} 3`);
    server.refuseOnce.set('append', new PostError(409, 'DEVICE_GONE'));
    await ada.courier.settle(DM);
    expect(ada.seen.last()).toBe('active');
    expect(ada.device.rooms.get(DM)!.members).toHaveLength(3);
  });

  it('gives up a change refused for good, and fails what waited', async () => {
    const { server, ada } = await pair();
    const ada2 = person(server, 'ada');
    await ada2.courier.register();
    (ada.courier as unknown as { admitted: Map<string, string> }).admitted.set(ada2.device.id.device, `${ada2.device.id.device.slice(0, 5)} 3`);
    server.refuseOnce.set('append', new PostError(400, 'INVALID'));
    await ada.courier.settle(DM);
    expect(ada.device.rooms.get(DM)!.planned).toBeNull();
  });
});

describe('beginning, giving up and who somebody is', () => {
  it('gives up its own beginning when the other was first', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const ada = person(server, 'ada');
    const bora = person(server, 'bora');
    for (const one of [ada, bora]) { await one.courier.register(); one.courier.know(DM, true); }
    await ada.device.ask({ op: 'begin', conversation: DM, people: ['ada', 'bora'] });
    await bora.courier.begin(DM);
    await ada.courier.settle(DM);
    expect(ada.seen.last()).toBe('active');
    expect(ada.device.rooms.get(DM)!.group).toBe(server.conversations.get(DM)!.state!.group);
  });

  it('begins anew, and lets go to be let in again', async () => {
    const { server, ada, bora } = await pair();
    const before = server.conversations.get(DM)!.state!.group;
    await ada.courier.restart(DM);
    expect(server.conversations.get(DM)!.state!.group).not.toBe(before);
    await bora.courier.settle(DM);
    expect(bora.seen.last()).toBe('replaced');
    await bora.courier.rejoin(DM);
    expect(bora.seen.last()).toBe('active');
    await ada.courier.send(DM, 'new start', 'n');
    await bora.courier.settle(DM);
    expect(await texts(bora)).toEqual(['new start']);
    server.down.add('conversation');
    await ada.courier.restart(DM);
    expect(ada.seen.troubles).toEqual(['not-reached']);
  });

  it('does not begin anew with nobody there, or when the device cannot', async () => {
    const { server, ada } = await pair();
    server.signOut([...server.devices].find(([, d]) => d.userId === 'bora')![0]);
    await ada.courier.restart(DM);
    expect(ada.seen.troubles).toEqual(['nobody-ready']);
    const fresh2 = await pair(new DeliveryService());
    fresh2.ada.device.breakOnce.add('begin');
    await fresh2.ada.courier.restart(DM);
    expect(fresh2.ada.seen.troubles).toEqual(['store']);
  });

  it('says the store broke when the device cannot begin', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const ada = person(server, 'ada');
    const bora = person(server, 'bora');
    for (const one of [ada, bora]) { await one.courier.register(); one.courier.know(DM, true); }
    ada.device.breakOnce.add('begin');
    await ada.courier.begin(DM);
    expect(ada.seen.troubles).toEqual(['store']);
  });

  it('compares codes, goes on without, and says when a code is no longer the present one', async () => {
    const { ada } = await pair();
    const code = await ada.courier.safetyCode(DM, 'bora');
    expect(await ada.courier.trust(DM, 'bora')).toBe('unverified');
    await ada.courier.decide(DM, 'bora', code, 'verify');
    expect(await ada.courier.trust(DM, 'bora')).toBe('verified');
    await ada.courier.decide(DM, 'bora', code, 'accept');
    expect(await ada.courier.trust(DM, 'bora')).toBe('unverified');
    await ada.courier.decide(DM, 'bora', 'old', 'verify');
    expect(ada.seen.troubles).toEqual(['code-changed']);
  });

  it('holds messages while somebody’s keys changed, until the person decides', async () => {
    const { server, ada, bora } = await pair();
    ada.device.rooms.get(DM)!.trust.set('bora', 'changed');
    await ada.courier.send(DM, 'held', 'h');
    expect(server.conversations.get(DM)!.log.some((l) => l.id.startsWith('m'))).toBe(false);
    await ada.courier.decide(DM, 'bora', await ada.courier.safetyCode(DM, 'bora'), 'accept');
    await bora.courier.settle(DM);
    expect(await texts(bora)).toEqual(['held']);
    ada.device.breakOnce.add('send');
    await ada.courier.send(DM, 'x', 'k');
    expect(ada.seen.failures).toEqual([[DM, 'k', 'NOT_OPEN']]);
  });
});

describe('when things break', () => {
  it('tries the registration again, and hands in key packages when few are left', async () => {
    const server = new DeliveryService();
    const ada = person(server, 'ada');
    server.down.add('register');
    expect(await ada.courier.register()).toBe(false);
    expect(await ada.courier.register()).toBe(true);
    expect(server.devices.get(ada.device.id.device)!.packages).toHaveLength(50);
    expect(server.devices.get(ada.device.id.device)!.lastResort).toBeTruthy();
    expect(await ada.courier.register()).toBe(true);
    expect(server.devices.get(ada.device.id.device)!.packages).toHaveLength(50);
  });

  it('keeps a conversation it knows sealed when the server cannot be reached, and says when the store broke', async () => {
    const { server, ada } = await pair();
    server.down.add('conversation');
    await ada.courier.settle(DM);
    expect(ada.seen.last()).toBe('stopped');
    expect(ada.seen.troubles).toEqual([]);
    ada.device.breakOnce.add('outgoing');
    await ada.courier.settle(DM);
    expect(ada.seen.troubles).toEqual(['store']);
    const server2 = new DeliveryService();
    server2.room('x_y', ['x', 'y']);
    const x = person(server2, 'x');
    server2.down.add('conversation');
    await x.courier.settle('x_y');
    expect(x.seen.stood).toEqual([]);
  });

  it('refuses an invitation that is of no use, and is outside then', async () => {
    const { server, bora } = await pair();
    const late = person(server, 'bora');
    await late.courier.register();
    late.courier.know(DM, true);
    server.invitations.set(late.device.id.device, [{ conversationId: DM, position: 1, at: 1, bytes: Buffer.from('{"type":"welcome","group":"g","epoch":1,"members":[]}').toString('base64') }]);
    await late.courier.settle(DM);
    expect(late.seen.last()).toBe('outside');
    expect(server.invitations.get(late.device.id.device)).toEqual([]);
    expect(bora.seen.last()).toBe('active');
  });

  it('says it keeps changing when the conversation never settles', async () => {
    const { server, ada } = await pair();
    const post = server.as('ada', ada.device.id.device);
    let calls = 0;
    const restless = { ...post, append: async () => { calls += 1; throw new PostError(409, 'STALE'); } };
    const courier = new Courier(ada.device, restless, ada.device.id, ada.seen);
    courier.know(DM, true);
    await ada.device.ask({ op: 'send', conversation: DM, payload: { kind: 'text', text: 'x' } });
    await courier.settle(DM);
    expect(calls).toBe(12);
    expect(ada.seen.last()).toBe('stopped');
  });
});

describe('more of what the courier meets', () => {
  it('says a conversation is stopped when the server knows nothing of it any more, or the device stopped it', async () => {
    const { server, ada } = await pair();
    server.conversations.get(DM)!.state = null;
    await ada.courier.settle(DM);
    expect(ada.seen.last()).toBe('stopped');
    const again = await pair(new DeliveryService());
    again.ada.device.rooms.get(DM)!.stopped = 'a rule was broken';
    await again.ada.courier.settle(DM);
    expect(again.ada.seen.last()).toBe('stopped');
  });

  it('says the store broke when the device cannot even say how a conversation stands', async () => {
    const { ada } = await pair();
    ada.device.breakOnce.add('conversation');
    await ada.courier.settle(DM);
    expect(ada.seen.troubles).toEqual(['store']);
    expect(ada.seen.last()).toBe('stopped');
  });

  it('keeps what it took in before the device broke, and tells it', async () => {
    const { server, ada, bora } = await pair();
    await ada.courier.send(DM, 'one', '1');
    await ada.courier.send(DM, 'two', '2');
    const original = bora.device.ask.bind(bora.device);
    let receives = 0;
    bora.device.ask = async (command) => {
      if (command.op === 'receive' && (receives += 1) === 2) throw new E2eeError({ kind: 'store', why: 'disk' });
      return original(command);
    };
    await bora.courier.settle(DM);
    expect(bora.seen.texts()).toEqual(['one']);
    expect(bora.seen.troubles).toEqual(['store']);
    server.down.add('log');
    await bora.courier.settle(DM);
    expect(bora.seen.last()).toBe('stopped');
    await bora.courier.settle(DM);
    expect(await texts(bora)).toEqual(['one', 'two']);
  });

  it('is outside once its device was taken out, and a group is no direct conversation', async () => {
    const { server, ada, bora } = await pair();
    const bora2 = person(server, 'bora');
    await bora2.courier.register();
    bora2.courier.know(DM, true);
    (bora.courier as unknown as { admitted: Map<string, string> }).admitted.set(bora2.device.id.device, `${bora2.device.id.device.slice(0, 5)} 4`);
    await bora.courier.settle(DM);
    await bora2.courier.settle(DM);
    const boraDevice = server.devices.get(bora.device.id.device)!;
    server.signOut(bora.device.id.device);
    await ada.courier.settle(DM);
    server.devices.set(bora.device.id.device, boraDevice);
    await bora.courier.settle(DM);
    expect(bora.seen.last()).toBe('outside');
    ada.courier.know(DM, false);
    expect((ada.courier as unknown as { direct: Set<string> }).direct.has(DM)).toBe(false);
  });

  it('says the store broke when an invitation cannot be taken in', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const ada = person(server, 'ada');
    const bora = person(server, 'bora');
    for (const one of [ada, bora]) { await one.courier.register(); one.courier.know(DM, true); }
    await ada.courier.begin(DM);
    bora.device.breakOnce.add('join');
    await bora.courier.settle(DM);
    expect(bora.seen.troubles).toEqual(['store']);
  });

  it('knows one’s own device from another conversation it is already in', async () => {
    const { server, bora } = await pair();
    server.room('bora_cem', ['bora', 'cem']);
    const cem = person(server, 'cem');
    await cem.courier.register();
    cem.courier.know('bora_cem', true);
    bora.courier.know('bora_cem', true);
    await bora.courier.begin('bora_cem');
    await cem.courier.settle('bora_cem');
    const bora2 = person(server, 'bora');
    await bora2.courier.register();
    for (const id of [DM, 'bora_cem']) bora2.courier.know(id, true);
    await bora.courier.admit(`${bora2.device.id.device.slice(0, 5)} 4`);
    // Forgotten here, but its code is inside the direct conversation with Ada.
    (bora.courier as unknown as { admitted: Map<string, string> }).admitted.clear();
    const bora3 = person(server, 'bora');
    await bora3.courier.register();
    await bora.courier.settle('bora_cem');
    expect(bora.device.rooms.get('bora_cem')!.members.some((m) => m.device === bora2.device.id.device)).toBe(true);
    expect(bora.device.rooms.get('bora_cem')!.members.some((m) => m.device === bora3.device.id.device)).toBe(false);
  });

  it('does not plan twice while a change is on its way, and plans again when it got through', async () => {
    const { server, ada } = await pair();
    const ada2 = person(server, 'ada');
    await ada2.courier.register();
    (ada.courier as unknown as { admitted: Map<string, string> }).admitted.set(ada2.device.id.device, `${ada2.device.id.device.slice(0, 5)} 3`);
    server.down.add('append');
    await ada.courier.settle(DM);
    expect(ada.device.rooms.get(DM)!.planned).not.toBeNull();
    await ada.courier.settle(DM);
    expect(ada.device.rooms.get(DM)!.members).toHaveLength(3);
  });

  it('goes on when packages cannot be had, or are of another device', async () => {
    const { server, ada } = await pair();
    const ada2 = person(server, 'ada');
    await ada2.courier.register();
    const bora2 = person(server, 'bora');
    await bora2.courier.register();
    (ada.courier as unknown as { admitted: Map<string, string> }).admitted.set(ada2.device.id.device, `${ada2.device.id.device.slice(0, 5)} 3`);
    server.down.add('packages');
    await ada.courier.settle(DM);
    expect(ada.seen.last()).toBe('stopped');
    (ada.courier as unknown as { admitted: Map<string, string> }).admitted.clear();
    const post = server.as('ada', ada.device.id.device);
    const odd = {
      ...post,
      packages: async (id: string, devices: string[]) => [
        { deviceId: 'nobody', package: 'x' },
        ...(await post.packages(id, devices)).map((one) => ({ ...one, package: Buffer.from(JSON.stringify({ kp: { user: 'eve', device: 'e' } })).toString('base64') })),
      ],
    };
    const courier = new Courier(ada.device, odd, ada.device.id, ada.seen);
    courier.know(DM, true);
    await courier.settle(DM);
    expect(ada.device.rooms.get(DM)!.members).toHaveLength(2);
    await courier.admit(`${ada2.device.id.device.slice(0, 5)} 3`);
    expect(ada.seen.troubles.at(-1)).toBe('no-such-device');
  });

  it('finds no device of one’s own to let in where there is none', async () => {
    const { ada } = await pair();
    await ada.courier.admit('1');
    expect(ada.seen.troubles).toEqual(['no-such-device']);
  });

  it('says a refused message failed because keys changed, and tells the nonce of one it sent itself', async () => {
    const { server, ada } = await pair();
    const original = ada.device.ask.bind(ada.device);
    ada.device.ask = async (command) => {
      if (command.op === 'send') throw new E2eeError({ kind: 'refused', why: 'the keys of somebody changed' });
      return original(command);
    };
    await ada.courier.send(DM, 'x', 'k');
    expect(ada.seen.failures).toEqual([[DM, 'k', 'KEYS_CHANGED']]);
    ada.device.ask = original;
    await ada.device.ask({ op: 'send', conversation: DM, payload: { kind: 'text', text: 'from elsewhere' } });
    server.refuseOnce.set('append', new PostError(403, 'BLOCKED'));
    await ada.courier.settle(DM);
    expect(ada.seen.failures.at(-1)![2]).toBe('BLOCKED');
    expect(ada.seen.failures.at(-1)![1]).toMatch(/^m/);
  });

  it('never sends readable into an encrypted conversation from a device that is not let in yet', async () => {
    const { server, ada } = await pair();
    const late = person(server, 'bora');
    await late.courier.register();
    late.courier.know(DM, true);
    await ada.courier.settle(DM);
    await late.courier.send(DM, 'from a new device', 'n');
    expect(late.seen.plains).toEqual([]);
    expect(late.seen.failures).toEqual([[DM, 'n', 'NOT_OPEN']]);
    await ada.courier.settle(DM);
    expect(await texts(ada)).toEqual([]);
  });

  it('begins nothing twice, and takes the error of the server apart from its code', async () => {
    const { server, ada } = await pair();
    await ada.courier.begin(DM);
    expect(server.conversations.get(DM)!.state!.epoch).toBe(1);
    expect(new PostError(500, null).message).toBe('the server refused (500)');
    expect(new PostError(409, 'STALE').message).toBe('the server refused (409 STALE)');
  });
});
