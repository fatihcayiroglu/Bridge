// A call between the native client and Chromium, both ways round, with the same steps as the web
// client (client/js/core/DmCallPanel.svelte): sound must arrive on both sides, and in a video call
// pictures as well.
//
//   cargo build -p bridge-voice --example call_peer
//   BRIDGE_BROWSER_REPO=<repository with e2e packages> node call-browser.mjs <call_peer executable>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

assert.ok(process.argv[2] && process.env.BRIDGE_BROWSER_REPO, 'see the usage above');
const native = path.resolve(process.argv[2]);
const require = createRequire(path.join(path.resolve(process.env.BRIDGE_BROWSER_REPO), 'e2e/package.json'));
const { chromium } = require('@playwright/test');

const NATIVE_HZ = 440;
const BROWSER_HZ = 880;
const near = (hz, wanted) => Math.abs(hz - wanted) < 25;

/** Runs in the page. `video` sends a white picture too, as a video call from the web does. */
function setUp({ hz, video }) {
  const audio = new AudioContext();
  const tone = new OscillatorNode(audio, { frequency: hz });
  const mic = audio.createMediaStreamDestination();
  tone.connect(new GainNode(audio, { gain: 0.3 })).connect(mic);
  tone.start();
  const pc = new RTCPeerConnection({ iceServers: [] });
  if (video) {
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = 270;
    const paint = canvas.getContext('2d');
    setInterval(() => { paint.fillStyle = '#fff'; paint.fillRect(0, 0, 480, 270); }, 100);
    mic.stream.addTrack(canvas.captureStream(10).getVideoTracks()[0]);
  }
  const screen = document.createElement('video');
  for (const track of mic.stream.getTracks()) pc.addTrack(track, mic.stream);
  const early = [];
  pc.onicecandidate = ({ candidate }) => { if (candidate) window.signal({ candidate: candidate.toJSON() }); };
  const ear = new AnalyserNode(audio, { fftSize: 8192 });
  pc.ontrack = ({ track, streams }) => {
    const stream = streams[0] ?? new MediaStream([track]);
    if (track.kind === 'video') {
      screen.muted = true;
      screen.srcObject = stream;
      void screen.play();
      return;
    }
    // Chromium decodes a remote stream only while an element plays it.
    const player = new Audio();
    player.muted = true;
    player.srcObject = stream;
    void player.play();
    audio.createMediaStreamSource(stream).connect(ear);
  };
  const settle = async (description) => {
    await pc.setRemoteDescription(description);
    for (const candidate of early.splice(0)) await pc.addIceCandidate(candidate);
  };
  window.peer = {
    async take(signal) {
      if (signal.offer) {
        await settle(signal.offer);
        await pc.setLocalDescription(await pc.createAnswer());
        window.signal({ answer: pc.localDescription.toJSON() });
      } else if (signal.answer) {
        await settle(signal.answer);
      } else if (signal.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(signal.candidate);
        else early.push(signal.candidate);
      }
    },
    async offer() {
      await pc.setLocalDescription(await pc.createOffer());
      window.signal({ offer: pc.localDescription.toJSON() });
    },
    heard() {
      const bins = new Float32Array(ear.frequencyBinCount);
      ear.getFloatFrequencyData(bins);
      const top = bins.indexOf(Math.max(...bins));
      return { width: screen.videoWidth, state: pc.connectionState, db: bins[top], hz: (top * audio.sampleRate) / ear.fftSize };
    },
  };
}

async function call(browser, { nativeCalls, video, nativeVideo = video }) {
  const page = await browser.newPage();
  const child = spawn(native, [nativeCalls ? 'caller' : 'callee', nativeVideo ? 'video' : 'voice'], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    let atNative = null;
    let seen = null;
    let connected = false;
    let chain = Promise.resolve();
    await page.exposeFunction('signal', (signal) => { child.stdin.write(`${JSON.stringify(signal)}\n`); });
    await page.evaluate(setUp, { hz: BROWSER_HZ, video });
    createInterface({ input: child.stdout }).on('line', (line) => {
      const signal = JSON.parse(line);
      if (signal.heard) atNative = signal.heard;
      else if (signal.seen) seen = signal.seen;
      else if (signal.connected) connected = true;
      else chain = chain.then(() => page.evaluate((s) => window.peer.take(s), signal));
    });
    if (!nativeCalls) await page.evaluate(() => window.peer.offer());
    const until = Date.now() + 20_000;
    let atBrowser;
    let good = false;
    while (!good && Date.now() < until) {
      await delay(200);
      await chain;
      atBrowser = await page.evaluate(() => window.peer.heard());
      good = connected && atNative?.frames > 60 && near(atNative.hz, BROWSER_HZ)
        && atBrowser.state === 'connected' && atBrowser.db > -60 && near(atBrowser.hz, NATIVE_HZ)
        // The native side is black (320) until its camera is on (640).
        && (!(video && nativeVideo) || (seen?.width === 480 && seen.light > 200 && atBrowser.width === 640));
    }
    const result = { nativeCalls, video, nativeVideo, atNative, seen, atBrowser };
    assert.ok(good, `the call did not work on both sides: ${JSON.stringify(result)}`);
    console.log(`PASS ${JSON.stringify(result)}`);
  } finally {
    child.stdin.end();
    child.kill();
    await page.close();
  }
}

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
try {
  await call(browser, { nativeCalls: true, video: false });
  await call(browser, { nativeCalls: false, video: false });
  await call(browser, { nativeCalls: false, video: true, nativeVideo: false });
  await call(browser, { nativeCalls: false, video: true });
  await call(browser, { nativeCalls: true, video: true });
} finally {
  await browser.close();
}
