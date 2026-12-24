// What running Bridge would cost a month, from assumptions somebody can change.
//
//   node scripts/cost-model/model.mjs [assumptions.json] [--price 4 --fee 0.1]
//
// It is arithmetic, not a forecast: most of the assumptions are guesses and say so. Work of people (moderation,
// support, operation), taxes, lawyers, stores and audits are not in it.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DAYS = 30.4;
const CORES_PER_SERVER = 8;

const plain = (group) => Object.fromEntries(Object.entries(group).map(([key, { value }]) => [key, value]));

export function read(raw) {
  for (const [name, group] of [['use', raw.use], ['machine', raw.machine], ...Object.entries(raw.prices)]) {
    for (const [key, one] of Object.entries(group)) {
      if (!Number.isFinite(one.value) || one.value < 0) throw new Error(`${name}.${key} is no number`);
      if (!one.basis && !one.source) throw new Error(`${name}.${key} does not say where it comes from`);
    }
  }
  return { sizes: raw.sizes, use: plain(raw.use), machine: plain(raw.machine), prices: Object.fromEntries(Object.entries(raw.prices).map(([k, v]) => [k, plain(v)])) };
}

/** What `people` active in a month need. */
export function needs(people, use, machine) {
  const visits = people * use.dailyShare * DAYS;
  const peak = people * use.peakShare;
  const messages = visits * use.messagesPerDay;
  const perSecond = (messages / (DAYS * 86_400)) * use.peakFactor;

  // Everybody in a call receives everybody else.
  const kbps = (use.callSize - 1) * (machine.audioKbps + use.videoShare * machine.videoKbps);
  const callSeconds = visits * use.callMinutes * 60;
  const callGB = (callSeconds * kbps * (1 + use.relayShare)) / 8e6;
  const callMbps = ((callSeconds / (DAYS * 86_400)) * use.peakFactor * kbps) / 1000;

  const cores = (load) => load / machine.fullness;
  const media = cores(callMbps / machine.mbpsPerCore);
  const app = cores(peak / machine.peoplePerAppCore);
  const db = cores((perSecond * machine.queriesPerMessage) / machine.queriesPerDbCore);
  // Small places live on one machine. From 10,000 people on, one of each may fail.
  const pair = people >= 10_000;
  const least = pair ? 4 : 0;
  const roles = [app, db, media].map((n) => Math.max(least, Math.ceil(n)) + (pair ? 4 : 0));
  const total = pair ? roles.reduce((a, b) => a + b, 0) : Math.max(4, Math.ceil(app + db + media) + 1);

  const files = visits * use.filesPerDay * use.fileMB / 1000;
  const databaseGB = (messages * use.months * machine.messageBytes) / 1e9;
  return {
    cores: total,
    servers: Math.max(1, Math.ceil(total / CORES_PER_SERVER)),
    callGB,
    fileGB: files * use.months + databaseGB * machine.backupCopies,
    fileTrafficGB: files * use.viewsPerFile,
    // The working copy, and the standby where there is one.
    diskGB: databaseGB * (pair ? 2 : 1),
    mails: people * use.mailsPerMonth,
  };
}

export function cost(need, price) {
  const parts = {
    machines: need.cores * price.corePerMonth,
    disk: need.diskGB * price.diskPerGB,
    calls: Math.max(0, need.callGB - need.servers * price.trafficIncludedGBPerServer) * price.trafficPerGB,
    files: need.fileGB * price.filesPerGB,
    fileTraffic: Math.max(0, need.fileTrafficGB - need.fileGB * price.fileTrafficFreeTimesStored) * price.fileTrafficPerGB,
    mail: (need.mails / 1000) * price.mailPer1000,
  };
  return { ...parts, total: Object.values(parts).reduce((a, b) => a + b, 0) };
}

/** How much the total moves when one assumption is halved or doubled, the largest first. */
export function movers(people, { use, machine, prices }, host) {
  const total = (u, m) => cost(needs(people, u, m), prices[host]).total;
  const base = total(use, machine);
  const all = [];
  for (const [group, name] of [[use, 'use'], [machine, 'machine']]) {
    for (const key of Object.keys(group)) {
      const with_ = (factor) => {
        const changed = { ...group, [key]: group[key] * factor };
        return total(name === 'use' ? changed : use, name === 'machine' ? changed : machine) / base;
      };
      all.push({ key, halved: with_(0.5), doubled: with_(2) });
    }
  }
  const swing = (one) => Math.max(Math.abs(one.halved - 1), Math.abs(one.doubled - 1));
  return all.sort((a, b) => swing(b) - swing(a));
}

/** The part of the people who would have to pay `price` a month to carry `total`. */
export const paying = (total, people, price, fee) => total / (price * (1 - fee)) / people;

function print(raw, price, fee) {
  const model = read(raw);
  const money = (x) => (x < 10 ? x.toFixed(2) : Math.round(x).toLocaleString('en-US'));
  for (const host of Object.keys(model.prices)) {
    console.log(`\n### ${host}, ${raw.currency} a month\n`);
    console.log('| People | Cores | Machines | Database disk | Calls | Files | File traffic | E-mail | Total | Per person | Paying at ' + price + ' |');
    console.log('|---|---|---|---|---|---|---|---|---|---|---|');
    for (const people of model.sizes) {
      const need = needs(people, model.use, model.machine);
      const c = cost(need, model.prices[host]);
      const cells = [people.toLocaleString('en-US'), need.cores, ...[c.machines, c.disk, c.calls, c.files, c.fileTraffic, c.mail, c.total].map(money), (c.total / people).toFixed(3), `${(paying(c.total, people, price, fee) * 100).toFixed(1)} %`];
      console.log(`| ${cells.join(' | ')} |`);
    }
    const most = movers(100_000, model, host).slice(0, 5);
    console.log(`\nWhat moves it most at 100,000 people (halved / doubled): ${most.map((m) => `${m.key} ${m.halved.toFixed(2)} / ${m.doubled.toFixed(2)}`).join(', ')}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const option = (name, otherwise) => (args.includes(name) ? Number(args[args.indexOf(name) + 1]) : otherwise);
  const file = args[0] && !args[0].startsWith('--') ? args[0] : new URL('./assumptions.json', import.meta.url);
  const [price, fee] = [option('--price', 4), option('--fee', 0.1)];
  if (!(price > 0) || !(fee >= 0 && fee < 1)) throw new Error('--price is above 0 and --fee from 0 to below 1');
  print(JSON.parse(readFileSync(file, 'utf8')), price, fee);
}
