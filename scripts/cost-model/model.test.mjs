import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cost, movers, needs, paying, read } from './model.mjs';

const raw = JSON.parse(readFileSync(new URL('./assumptions.json', import.meta.url), 'utf8'));
const model = read(raw);
const near = (a, b) => assert.ok(Math.abs(a - b) <= Math.abs(b) * 1e-9, `${a} is not ${b}`);

test('call traffic is what everybody receives from everybody else, and the relay', () => {
  const use = { ...model.use, dailyShare: 1, callMinutes: 10, callSize: 3, videoShare: 0, relayShare: 0.5 };
  // 30.4 days x 600 s x 2 voices x 52 kbit/s, and half of it again.
  near(needs(1, use, model.machine).callGB, (30.4 * 600 * 2 * 52 * 1.5) / 8e6);
});

test('small places share one machine, larger ones survive the loss of one', () => {
  assert.equal(needs(100, model.use, model.machine).cores, 4);
  assert.ok(needs(10_000, model.use, model.machine).cores >= 24);
});

test('more people never cost less, and the parts are the total', () => {
  for (const price of Object.values(model.prices)) {
    let before = 0;
    for (const people of model.sizes) {
      const { total, ...parts } = cost(needs(people, model.use, model.machine), price);
      near(Object.values(parts).reduce((a, b) => a + b, 0), total);
      assert.ok(total >= before);
      before = total;
    }
  }
});

test('included traffic is not paid for', () => {
  const need = { cores: 0, servers: 2, diskGB: 4, callGB: 50, fileGB: 10, fileTrafficGB: 30, mails: 0 };
  const price = { corePerMonth: 1, diskPerGB: 0.5, trafficPerGB: 1, trafficIncludedGBPerServer: 20, filesPerGB: 0, fileTrafficPerGB: 1, fileTrafficFreeTimesStored: 3, mailPer1000: 1 };
  assert.deepEqual(cost(need, price), { machines: 0, disk: 2, calls: 10, files: 0, fileTraffic: 0, mail: 0, total: 12 });
});

test('the share of people who pay', () => near(paying(360, 1000, 4, 0.1), 0.1));

test('the largest mover comes first', () => {
  const swing = (m) => Math.max(Math.abs(m.halved - 1), Math.abs(m.doubled - 1));
  const all = movers(100_000, model, 'large cloud').map(swing);
  assert.deepEqual(all, [...all].sort((a, b) => b - a));
});

test('a number without an origin is refused', () => {
  const broken = structuredClone(raw);
  delete broken.use.callSize.basis;
  assert.throws(() => read(broken), /callSize/);
  broken.use.callSize = { value: 'x', basis: 'guess' };
  assert.throws(() => read(broken), /callSize/);
});
