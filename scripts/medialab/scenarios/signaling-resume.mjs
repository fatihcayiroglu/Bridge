import { rates } from '../lib/analysis.mjs';
import { hasConfirmedVideo } from '../lib/media11-gates.mjs';
import { sleep, waitAudible } from '../lib/util.mjs';

async function watchSignaling(client) {
  await client.context.addInitScript(() => {
    const state = window.__mlSfuSignaling = { joins: 0, resumes: 0, redirects: 0, reattached: 0, left: 0, owner: null };
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          if (typeof data !== 'string') return;
          if (data.startsWith('42["sfu:joined",')) {
            const resumed = JSON.parse(data.slice(2))[1]?.resumed === true;
            state[resumed ? 'resumes' : 'joins']++;
            state.owner = this;
          } else if (data.startsWith('42["sfu:redirect",')) state.redirects++;
          else if (data.startsWith('42["sfu:peer-reattached",')) state.reattached++;
          else if (data.startsWith('42["sfu:peer-left",')) state.left++;
        });
      }
    };
  });
  await client.page.reload({ waitUntil: 'domcontentloaded' });
}

const signaling = (client) => client.page.evaluate(() => {
  const { joins, resumes, redirects, reattached, left, owner } = window.__mlSfuSignaling;
  const targeted = owner ? new URL(owner.url).searchParams.has('bridgeNode') : null;
  return { joins, resumes, redirects, reattached, left, targeted };
});

const freshMedia = async (A, B, timeoutMs) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const [a0, b0] = await Promise.all([A.sample(), B.sample()]);
    await sleep(1000);
    const [a1, b1] = await Promise.all([A.sample(), B.sample()]);
    if (hasConfirmedVideo(rates(a0, a1)) && hasConfirmedVideo(rates(b0, b1))) return true;
  }
  return false;
};

const mediaAudio = async (A, B) => (await Promise.all([
  waitAudible(A, [1], [0, 1], 5000), waitAudible(B, [0], [0, 1], 5000),
])).every(({ ok }) => ok);

export async function run({ lab, record, measure }) {
  const [ua, ub] = await lab.users(2, 'sigres');
  const room = await lab.voiceRoom(ua, [ub]);
  const [owner, alternate] = lab.nodes;
  const [A, B] = [await lab.client(0, ua, { node: owner }), await lab.client(1, ub, { node: owner })];
  await Promise.all([watchSignaling(A), watchSignaling(B)]);
  await A.joinVoice(room);
  for (let cycle = 1; cycle <= 2; cycle++) {
    await B.joinVoice(room);
    if (cycle === 1) await A.toggleVideo();
    await B.toggleVideo();
    if (!await mediaAudio(A, B) || !await freshMedia(A, B, 25_000)) {
      record(`SIG-${cycle}-setup`, 'two-way decoded media before signaling loss', 'FAIL');
      return;
    }
    const [beforeA, beforeB] = await Promise.all([signaling(A), signaling(B)]);
    const [eventsA, eventsB] = await Promise.all([A.events(), B.events()]);
    // Cycle one reconnects the ordinary app socket on the other node. After
    // the next voice join B's media signaling is already pinned to the owner.
    if (cycle === 1) await B.context.addCookies([{ name: 'MNNODE', value: alternate, url: lab.baseUrl }]);
    const start = Date.now();
    const closed = await B.page.evaluate(() => {
      const socket = window.__mlSfuSignaling.owner;
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      socket.close();
      return true;
    });
    const acknowledged = closed && await B.page.waitForFunction((count) =>
      window.__mlSfuSignaling.resumes > count, beforeB.resumes, { timeout: 15_000 }).then(() => true, () => false);
    const resumedMs = acknowledged ? Date.now() - start : null;
    const audio = await mediaAudio(A, B);
    const video = await freshMedia(A, B, 15_000);
    const [afterA, afterB] = await Promise.all([signaling(A), signaling(B)]);
    const [afterEventsA, afterEventsB] = await Promise.all([A.events(), B.events()]);
    const created = (events) => events.filter(e => e.ev === 'created').length;
    const newPeerConnections = created(afterEventsA) - created(eventsA) + created(afterEventsB) - created(eventsB);
    const routing = cycle === 1
      ? beforeB.targeted === false && afterB.targeted === true && afterB.redirects === beforeB.redirects + 1
      : beforeB.targeted === true && afterB.targeted === true && afterB.redirects === beforeB.redirects;
    const resumed = acknowledged && resumedMs <= 15_000 && audio && video && newPeerConnections === 0 &&
      afterA.reattached === beforeA.reattached + 1 && afterA.left === beforeA.left && afterB.joins === beforeB.joins && routing;
    measure(`cycle-${cycle}`, { resumedMs, audio, video, newPeerConnections, routing, beforeA, beforeB, afterA, afterB });
    record(`SIG-${cycle}-resume`, 'authenticated resume preserves both browser media sessions', resumed ? 'PASS' : 'FAIL');

    await B.leaveVoice();
    const left = await A.page.waitForFunction((count) =>
      window.__mlSfuSignaling.left > count, afterA.left, { timeout: 5_000 }).then(() => true, () => false);
    const clean = left && (await B.sample()).pcs.every(pc => pc.conn === 'closed');
    record(`SIG-${cycle}-leave`, 'explicit leave removes remote peer and closes browser transports', clean ? 'PASS' : 'FAIL');
  }
  await A.leaveVoice();
}
