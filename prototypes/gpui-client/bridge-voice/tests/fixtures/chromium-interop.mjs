// Run with a disposable, loopback Bridge server serving the built web app.
// The native executable is built by cargo build -p bridge-voice --example chromium_interop_peer.
// BRIDGE_DEV_URL=<origin> BRIDGE_BROWSER_REPO=<built candidate> \
//   node chromium-interop.mjs <chromium_interop_peer executable>
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const base = new URL(process.env.BRIDGE_DEV_URL);
assert.equal(base.protocol, 'http:', 'use the isolated local development server');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname), 'the server must be loopback-only');
assert.ok(process.env.BRIDGE_BROWSER_REPO, 'set BRIDGE_BROWSER_REPO to the built Bridge candidate');
assert.ok(process.argv[2], 'pass the compiled native peer');
const repo = path.resolve(process.env.BRIDGE_BROWSER_REPO);
const nativeExe = path.resolve(process.argv[2]);
const fromRepo = (rel) => import(pathToFileURL(path.join(repo, rel)).href);
const [{ Client, chromiumBinary }, { Lab }, { register }] = await Promise.all([
  fromRepo('scripts/medialab/lib/browser.mjs'),
  fromRepo('scripts/medialab/lib/lab.mjs'),
  fromRepo('scripts/multinode/lib/client.mjs'),
]);
const require = createRequire(path.join(repo, 'e2e/package.json'));
const { chromium } = require('@playwright/test');

async function waitFor(check, message, ms) {
  const deadline = performance.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await delay(150);
  } while (performance.now() < deadline);
  throw new Error(message);
}

function nativePeer(room, user) {
  const child = spawn(nativeExe, [], {
    env: { ...process.env, BRIDGE_DEV_URL: base.origin },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const state = { status: undefined, ready: false, media: null, teardown: false };
  let inputError;
  child.stdin.on('error', (error) => { inputError = error; });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (line.startsWith('NATIVE_BROWSER_READY ')) {
      state.ready = true;
      console.log(line);
    } else if (line.startsWith('NATIVE_BROWSER_MEDIA ')) {
      state.media = line.slice('NATIVE_BROWSER_MEDIA '.length);
      console.log(line);
    } else if (line === 'NATIVE_BROWSER_TEARDOWN_PASS') {
      state.teardown = true;
      console.log(line);
    }
  });
  const exit = new Promise((resolve) => {
    child.once('error', (err) => { state.status = err.code; resolve(err.code); });
    child.once('close', (code, signal) => { state.status = code ?? signal; resolve(state.status); });
  });
  child.stdin.write(JSON.stringify({ token: user.token, serverId: room.serverId, channelId: room.channelId }) + '\n');
  return {
    state, exit,
    respond(command) {
      assert.ifError(inputError);
      child.stdin.end(command + '\n');
    },
    async close() {
      child.stdin.end();
      const status = await Promise.race([exit, delay(2500, undefined, { ref: false })]);
      if (status === undefined) child.kill();
    },
  };
}

function inboundVideo(sample) {
  return sample.pcs.flatMap((pc) => pc.conn === 'connected'
    ? pc.inbound
      .filter((r) => r.kind === 'video' && r.mid !== 'probator' && r.codec?.toLowerCase() === 'video/vp8'
        && r.frameWidth === 640 && r.frameHeight === 360 && r.framesDecoded > 0)
      .map((r) => ({ pc: pc.id, ssrc: r.ssrc, frames: r.framesDecoded, packets: r.packetsReceived }))
    : []);
}

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-chromium-interop-'));
const fixture = new Client({ baseUrl: base.origin }, 1, {});
let native;
try {
  execFileSync('python3', [path.join(repo, 'scripts/medialab/fixtures.py'), tmp, '1'], { timeout: 15_000, stdio: 'ignore' });
  const owner = await register(base.origin, 'g3_native');
  const member = await register(base.origin, 'g3_web');
  // This shared seeder uses the ordinary authenticated HTTP routes, including invite membership.
  const room = await Lab.prototype.voiceRoom.call({ baseUrl: base.origin }, owner, [member]);
  const exe = chromiumBinary();
  fixture.browser = await chromium.launch({
    executablePath: exe, headless: true, timeout: 30_000,
    args: [
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      `--use-file-for-fake-audio-capture=${path.join(tmp, 'tone-1.wav')}`,
      `--use-file-for-fake-video-capture=${path.join(tmp, 'video-1.y4m')}`,
    ],
  });
  fixture.context = await fixture.browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  await fixture.context.addInitScript({ path: path.join(repo, 'scripts/medialab/lib/page.js') });
  await fixture.setToken(member.token);
  await fixture.context.addInitScript((id) => {
    localStorage.setItem(`bridge_onboarding_v3:${id}`, 'done');
    localStorage.setItem('bridge_onboarding_v3:anon', 'done');
  }, member.id);
  fixture.page = await fixture.context.newPage();
  const bootErrors = [];
  fixture.page.on('pageerror', (error) => {
    const detail = error.message.replaceAll(member.token, '[redacted]').replaceAll(owner.token, '[redacted]');
    bootErrors.push(`${error.name}: ${detail.slice(0, 170)}`);
  });
  fixture.page.on('response', (response) => {
    const url = new URL(response.url());
    if (url.origin === base.origin && response.status() >= 400) {
      bootErrors.push(`${response.status()} ${url.pathname}`);
    }
  });
  try {
    await fixture.open();
  } catch (error) {
    console.error('CHROMIUM_BOOT_ERRORS ' + JSON.stringify(bootErrors.slice(0, 12)));
    throw error;
  }

  native = nativePeer(room, owner);
  await waitFor(() => {
    assert.equal(native.state.status, undefined, 'native peer exited before announcing its camera');
    return native.state.ready;
  }, 'native peer did not publish', 55_000);
  await fixture.joinVoice(room);
  await fixture.toggleVideo();
  await fixture.page.locator('#vc-video[aria-pressed="true"]').waitFor({ timeout: 15_000 });

  const first = await waitFor(async () => inboundVideo(await fixture.sample())[0],
    'Chromium did not decode the native 640x360 VP8 camera', 15_000);
  const end = await waitFor(async () => {
    const sample = await fixture.sample();
    const video = inboundVideo(sample).find((r) => r.pc === first.pc && r.ssrc === first.ssrc
      && r.frames - first.frames >= 24 && r.packets > first.packets);
    const sent = sample.pcs.flatMap((pc) => pc.outbound).filter((r) => r.kind === 'video'
      && r.codec?.toLowerCase() === 'video/vp8' && r.framesEncoded >= 24 && r.packetsSent > 0);
    return video && sent.length ? { video, sent } : null;
  }, 'Chromium did not continue decoding the same native track and encode its VP8 camera', 15_000);
  console.log('CHROMIUM_NATIVE_MEDIA ' + JSON.stringify({
    chromium: fixture.browser.version(),
    browserInboundSsrc: end.video.ssrc,
    freshDecoded: end.video.frames - first.frames,
    freshPackets: end.video.packets - first.packets,
    browserEncodedLayers: end.sent.map((r) => ({ rid: r.rid, frames: r.framesEncoded })),
    browserCapture: 'virtual green media-lab fixture',
    nativeCapture: 'virtual paced pattern',
  }));
  const nativeReport = await waitFor(() => {
    assert.equal(native.state.status, undefined, 'native peer exited before proving browser camera reception');
    return native.state.media && JSON.parse(native.state.media);
  }, 'native peer did not report live reception of the distinct Chromium camera', 20_000);
  assert.ok(nativeReport.greenIdentity >= 24 && nativeReport.videoRtp > 0 && nativeReport.nativeVideoSent > 0,
    'native receiver evidence must contain distinct live camera frames and RTP');
  native.respond('done');
  const status = await Promise.race([native.exit, delay(15_000, 'timeout', { ref: false })]);
  assert.equal(status, 0, 'native peer must exit cleanly');
  assert.ok(native.state.teardown, 'native peer must verify released media transports');
  await fixture.leaveVoice();
  await fixture.page.locator('#vc-mute:not([disabled])').waitFor({ state: 'hidden', timeout: 10_000 });
  console.log('CHROMIUM_NATIVE_INTEROP_PASS');
} finally {
  await native?.close();
  await fixture.close();
  for (const name of ['tone-1.wav', 'video-1.y4m']) await fs.rm(path.join(tmp, name), { force: true });
  await fs.rmdir(tmp);
}
