// What running Bridge would cost a month, from assumptions somebody can change (directive 41).
//
//   node scripts/cost-model/model.mjs [assumptions.json] [--price 4 --fee 0.1]
//
// It is arithmetic, not a forecast: most of the assumptions are guesses and say so, and every line of the result
// says whether it rests on measurements only or on at least one estimate. Taxes, lawyers, stores and audits are
// not in it. Nothing here buys or turns on a service: that needs the owner (directive 41).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DAYS = 30.4;
const CORES_PER_SERVER = 8;

const plain = (group) => Object.fromEntries(Object.entries(group).map(([key, { value }]) => [key, value]));

export function read(raw) {
  const bases = {};
  for (const [name, group] of [['use', raw.use], ['machine', raw.machine], ...Object.entries(raw.prices)]) {
    for (const [key, one] of Object.entries(group)) {
      if (!Number.isFinite(one.value) || one.value < 0) throw new Error(`${name}.${key} is no number`);
      if (!one.basis && !one.source) throw new Error(`${name}.${key} does not say where it comes from`);
      if (name === 'use' || name === 'machine') bases[key] = one.basis;
    }
  }
  if (!Number.isInteger(raw.use.regions?.value) || raw.use.regions.value < 1) throw new Error('use.regions is a whole number from 1');
  return {
    sizes: raw.sizes, bases,
    use: plain(raw.use), machine: plain(raw.machine),
    prices: Object.fromEntries(Object.entries(raw.prices).map(([k, v]) => [k, plain(v)])),
  };
}

/** What `people` active in a month need. */
export function needs(people, use, machine) {
  const visits = people * use.dailyShare * DAYS;
  const peak = people * use.peakShare;
  const messages = visits * use.messagesPerDay;
  const perSecond = (messages / (DAYS * 86_400)) * use.peakFactor;

  // Everybody in a call receives everybody else, through the SFU; part of the calls also crosses the relay (TURN).
  const kbps = (use.callSize - 1) * (machine.audioKbps + use.videoShare * machine.videoKbps);
  const callSeconds = visits * use.callMinutes * 60;
  const sfuGB = (callSeconds * kbps) / 8e6;
  const relayGB = sfuGB * use.relayShare;
  const callMbps = ((callSeconds / (DAYS * 86_400)) * use.peakFactor * kbps) / 1000;

  const cores = (load) => load / machine.fullness;
  const media = cores(callMbps / machine.mbpsPerCore);
  const app = cores(peak / machine.peoplePerAppCore);
  const db = cores((perSecond * machine.queriesPerMessage) / machine.queriesPerDbCore);
  // Small places live on one machine. From 10,000 people on, one of each may fail.
  const pair = people >= 10_000;
  const least = pair ? 4 : 0;
  const [appCores, dbCores, mediaCores] = [app, db, media].map((n) => Math.max(least, Math.ceil(n)) + (pair ? 4 : 0));
  const oneRegion = pair ? appCores + dbCores + mediaCores : Math.max(4, Math.ceil(app + db + media) + 1);
  // Every further region keeps a database standby of its own (as large as the primary) and the least that can
  // take its people's traffic after a failover: four cores for the application and the media each.
  const extraRegions = use.regions - 1;
  const regionCores = extraRegions * (Math.max(4, dbCores) + 8);

  const files = visits * use.filesPerDay * use.fileMB / 1000;
  const databaseGB = (messages * use.months * machine.messageBytes) / 1e9;
  const total = oneRegion + regionCores;
  return {
    cores: total,
    computeCores: oneRegion,
    regionCores,
    servers: Math.max(1, Math.ceil(total / CORES_PER_SERVER)),
    sfuGB,
    relayGB,
    callGB: sfuGB + relayGB,
    fileGB: files * use.months,
    backupGB: databaseGB * machine.backupCopies,
    fileTrafficGB: files * use.viewsPerFile,
    // The working copy and the standby where there is one; a copy in every further region is regional.
    diskGB: databaseGB * (pair ? 2 : 1),
    regionDiskGB: databaseGB * extraRegions,
    replicationGB: (messages * machine.walBytesPerMessage * extraRegions) / 1e9,
    monitoringGB: (messages * machine.logBytesPerMessage * (machine.monitoringDays / DAYS)) / 1e9,
    aiTokens: visits * use.aiShare * use.aiTokensPerUse,
    supportHours: (people / 1000) * use.ticketsPer1000 * (use.minutesPerTicket / 60),
    mails: people * use.mailsPerMonth,
  };
}

/** The lines of the bill, in the order of directive 41. */
export const LINES = ['compute', 'databases', 'storage', 'cdn', 'sfu', 'turn', 'backups', 'monitoring', 'security', 'ai', 'support', 'regional', 'mail'];

/** What each line rests on. A line is "measured" only when every input of `use` and `machine` behind it is. */
export const INPUTS = {
  compute: ['dailyShare', 'peakShare', 'messagesPerDay', 'peakFactor', 'peoplePerAppCore', 'queriesPerMessage', 'queriesPerDbCore', 'mbpsPerCore', 'callMinutes', 'callSize', 'videoShare', 'audioKbps', 'videoKbps', 'fullness'],
  databases: ['dailyShare', 'messagesPerDay', 'months', 'messageBytes'],
  storage: ['dailyShare', 'filesPerDay', 'fileMB', 'months'],
  cdn: ['dailyShare', 'filesPerDay', 'fileMB', 'viewsPerFile'],
  sfu: ['dailyShare', 'callMinutes', 'callSize', 'audioKbps', 'videoShare', 'videoKbps'],
  turn: ['dailyShare', 'callMinutes', 'callSize', 'audioKbps', 'videoShare', 'videoKbps', 'relayShare'],
  backups: ['dailyShare', 'messagesPerDay', 'months', 'messageBytes', 'backupCopies'],
  monitoring: ['dailyShare', 'messagesPerDay', 'logBytesPerMessage', 'monitoringDays'],
  security: [],
  ai: ['dailyShare', 'aiShare', 'aiTokensPerUse'],
  support: ['ticketsPer1000', 'minutesPerTicket'],
  regional: ['regions', 'dailyShare', 'messagesPerDay', 'months', 'messageBytes', 'walBytesPerMessage', 'queriesPerMessage', 'queriesPerDbCore'],
  mail: ['mailsPerMonth'],
};

/**
 * "measured" or "estimate" for each line. A price is a list price either way, so only the quantities count; a line
 * with no measured quantity behind it at all (security is a flat price) is an estimate.
 */
export function basisOf(bases) {
  const measured = (line) => INPUTS[line].length > 0 && INPUTS[line].every((key) => bases[key] === 'measured');
  return Object.fromEntries(LINES.map((line) => [line, measured(line) ? 'measured' : 'estimate']));
}

export function cost(need, price) {
  // Included traffic is used for the media first (SFU), then the relay, then replication to other regions.
  let included = need.servers * price.trafficIncludedGBPerServer;
  const paidTraffic = (gb) => { const free = Math.min(gb, included); included -= free; return (gb - free) * price.trafficPerGB; };
  const parts = {
    compute: need.computeCores * price.corePerMonth,
    databases: need.diskGB * price.diskPerGB,
    storage: need.fileGB * price.filesPerGB,
    cdn: Math.max(0, need.fileTrafficGB - need.fileGB * price.fileTrafficFreeTimesStored) * price.fileTrafficPerGB,
    sfu: paidTraffic(need.sfuGB),
    turn: paidTraffic(need.relayGB),
    backups: need.backupGB * price.filesPerGB,
    monitoring: need.monitoringGB * price.monitoringPerGB,
    security: price.securityPerMonth,
    ai: (need.aiTokens / 1e6) * price.aiPer1MTokens,
    support: need.supportHours * price.supportPerHour,
    regional: need.regionCores * price.corePerMonth + need.regionDiskGB * price.diskPerGB + paidTraffic(need.replicationGB),
    mail: (need.mails / 1000) * price.mailPer1000,
  };
  return { ...parts, total: Object.values(parts).reduce((a, b) => a + b, 0) };
}

/** The part of a total that rests on measured quantities only. */
export function measuredShare(c, basis) {
  const measured = LINES.filter((line) => basis[line] === 'measured').reduce((a, line) => a + c[line], 0);
  return c.total > 0 ? measured / c.total : 0;
}

/** How much the total moves when one assumption is halved or doubled, the largest first. */
export function movers(people, { use, machine, prices }, host) {
  const total = (u, m) => cost(needs(people, u, m), prices[host]).total;
  const base = total(use, machine);
  const all = [];
  for (const [group, name] of [[use, 'use'], [machine, 'machine']]) {
    for (const key of Object.keys(group)) {
      if (key === 'regions') continue; // a choice in whole regions, not a quantity to halve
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

export const TITLES = {
  compute: 'Compute', databases: 'Databases', storage: 'Storage', cdn: 'CDN', sfu: 'Voice and video (SFU)', turn: 'TURN',
  backups: 'Backups', monitoring: 'Monitoring', security: 'Security', ai: 'Optional AI', support: 'Support',
  regional: 'Regional', mail: 'E-mail',
};

function print(raw, price, fee) {
  const model = read(raw);
  const basis = basisOf(model.bases);
  const money = (x) => (x < 10 ? x.toFixed(2) : Math.round(x).toLocaleString('en-US'));
  console.log(`\nRegions: ${model.use.regions}. Lines resting on measured quantities only: ${LINES.filter((l) => basis[l] === 'measured').map((l) => TITLES[l]).join(', ') || 'none'}; every other line rests on at least one estimate.`);
  for (const host of Object.keys(model.prices)) {
    console.log(`\n### ${host}, ${raw.currency} a month\n`);
    console.log(`| People | Cores | ${LINES.map((l) => TITLES[l]).join(' | ')} | Total | Per person | Measured part | Paying at ${price} |`);
    console.log(`|${'---|'.repeat(LINES.length + 6)}`);
    for (const people of model.sizes) {
      const need = needs(people, model.use, model.machine);
      const c = cost(need, model.prices[host]);
      const cells = [people.toLocaleString('en-US'), need.cores, ...LINES.map((l) => money(c[l])), money(c.total), (c.total / people).toFixed(3),
        `${(measuredShare(c, basis) * 100).toFixed(0)} %`, `${(paying(c.total, people, price, fee) * 100).toFixed(1)} %`];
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
