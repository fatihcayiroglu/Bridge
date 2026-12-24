// scripts/medialab/scenarios/audio-cost.mjs
//
// What the estimate release (MEDIA-11, estimateRelease.ts) costs the sound. On a narrow link its probes compete with the
// audio, and they come 15, 30, 60… seconds apart, so every link is held for a minute and a half and sampled each second.
// A measurement, not a gate: run it with SFU_ESTIMATE_RELEASE=on and =off, several times each, and compare the reports
// with lib/audio-cost.mjs. Environment: AUDIO_COST_ROUNDS (3), AUDIO_COST_SECONDS (90),
// AUDIO_COST_LINKS (all, or names separated by commas).
import { rtp } from '../lib/analysis.mjs';
import { eachSecond, heard } from '../lib/audio-cost.mjs';
import { sleep, waitAudible } from '../lib/util.mjs';

const sym = (p) => ({ up: p, down: p });
const LINKS = [
  ['narrow-150k', sym({ rate_kbps: 150, queue_ms: 200 })],
  ['narrow-300k', sym({ rate_kbps: 300, queue_ms: 200 })],
  ['narrow-500k', sym({ rate_kbps: 500, queue_ms: 200 })],
  // The way back from a squeeze, which is what the release is for.
  ['after-64k', sym({})],
];

const probeBytes = (sample) => sample.pcs.filter((p) => p.conn !== 'closed').flatMap((p) => p.inbound)
  .filter((x) => x.mid === 'probator').reduce((n, x) => n + (Number(x.bytesReceived) || 0), 0);
const look = (sample) => {
  const { audioIn } = rtp(sample);
  return { t: sample.t, concealed: audioIn.concealed, samples: audioIn.samples, audioBytes: audioIn.bytes, lost: audioIn.lost, packets: audioIn.packets, probe: probeBytes(sample) };
};

export async function run({ lab, record, measure }) {
  const rounds = Number(process.env.AUDIO_COST_ROUNDS ?? 3);
  const seconds = Number(process.env.AUDIO_COST_SECONDS ?? 90);
  const wanted = process.env.AUDIO_COST_LINKS?.split(',');
  const links = LINKS.filter(([name]) => !wanted || wanted.includes(name));
  const release = process.env.SFU_ESTIMATE_RELEASE === 'off' ? 'off' : 'on';
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20 || !Number.isInteger(seconds) || seconds < 10 || seconds > 600 || links.length !== (wanted ?? LINKS).length) {
    record('AC-CFG', 'valid plan', 'FAIL', `rounds=${rounds} seconds=${seconds}`);
    return;
  }
  const [ua, ub] = await lab.users(2, 'audiocost');
  const room = await lab.voiceRoom(ua, [ub]);
  const A = await lab.client(0, ua);
  const B = await lab.client(1, ub);
  await A.joinVoice(room);
  await sleep(1000);
  await B.joinVoice(room);
  if (!((await waitAudible(B, [0], [0, 1], 15_000)).ok && (await waitAudible(A, [1], [0, 1], 15_000)).ok)) {
    record('AC-00', 'two-way audio before measuring', 'FAIL', 'no baseline media');
    return;
  }
  await A.toggleVideo();
  await B.toggleVideo();
  measure('audiocost.plan', { rounds, seconds, release, links: links.map(([name]) => name) }, 'parameters');

  const workers = () => Object.values(lab.serverProbe()).flatMap((n) => n.workers ?? []).reduce((n, w) => n + w.cpuTicks, 0);
  const rows = [];
  for (let round = 1; round <= rounds; round++) {
    for (const [profile, link] of links) {
      await lab.net.impair(1, sym({}));
      await sleep(20_000);
      if (profile === 'after-64k') {
        await lab.net.impair(1, sym({ rate_kbps: 64, queue_ms: 300 }));
        await sleep(20_000);
      }
      await lab.net.impair(1, link);
      const [atA, atB, started, cpu] = [[], [], Date.now(), workers()];
      while (Date.now() - started < seconds * 1000) {
        const next = Date.now() + 1000;
        const [a, b] = await Promise.all([A.sample(), B.sample()]);
        atA.push(look(a)); atB.push(look(b));
        await sleep(Math.max(0, next - Date.now()));
      }
      rows.push({ round, profile, release, started, AtoB: heard(atB), BtoA: heard(atA), concealedEachSecond: { AtoB: eachSecond(atB), BtoA: eachSecond(atA) }, workerCpuTicksPerS: Math.round(((workers() - cpu) / seconds) * 100) / 100 });
    }
  }
  await lab.net.impair(1, sym({}));
  measure('audiocost.windows', rows, `sound of both directions, B's link impaired, release ${release}`);
  const complete = rows.length === rounds * links.length && rows.every((r) => r.AtoB.seconds >= seconds * 0.8 && r.BtoA.seconds >= seconds * 0.8);
  record('AC-01', 'every window was measured (the cost itself is judged by comparing runs)', complete ? 'PASS' : 'FAIL',
    rows.map((r) => `#${r.round} ${r.profile} ${r.AtoB.seconds}/${r.BtoA.seconds} s`).join(', '));
  record('AC-02', `concealed sound with the release ${release}`, 'INFO',
    rows.map((r) => `#${r.round} ${r.profile} A→B ${r.AtoB.concealedPct}% B→A ${r.BtoA.concealedPct}%`).join(', '));
}
