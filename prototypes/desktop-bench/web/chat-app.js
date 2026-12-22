// Chat workload (Electron and Tauri): two channels of rich messages, channel switches, an incoming
// stream at 20 messages per second with stick-to-bottom scrolling, then typing driven by real OS key
// events (injected by the runner). Every timing is the frame callback after the state change.
'use strict';
const data = window.CHAT;
const list = document.getElementById('list');
const composer = document.getElementById('composer');
let channel = 0;

const report = (line) => (window.benchHost ? window.benchHost.write(line) : window.__TAURI__.core.invoke('bench_write', { line }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(Date.now())));

function row(m) {
  const el = document.createElement('div');
  el.className = 'msg';
  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.style.background = m.c;
  const body = document.createElement('div');
  const head = document.createElement('div');
  head.className = 'head';
  const name = document.createElement('b'); name.textContent = m.a;
  const time = document.createElement('span'); time.textContent = m.t;
  head.append(name, time);
  const text = document.createElement('div');
  for (const s of m.s) {
    const span = document.createElement(s.b ? 'b' : s.i ? 'i' : 'span');
    span.textContent = s.t;
    text.append(span);
  }
  body.append(head, text);
  if (m.g) { const img = document.createElement('img'); img.className = 'gif'; img.src = 'anim.gif'; img.alt = ''; body.append(img); }
  el.append(avatar, body);
  return el;
}

function show(index) {
  channel = index;
  document.getElementById('t0').className = index === 0 ? 'on' : '';
  document.getElementById('t1').className = index === 1 ? 'on' : '';
  const fragment = document.createDocumentFragment();
  for (const m of data.channels[index].messages) fragment.append(row(m));
  list.replaceChildren(fragment);
  list.scrollTop = list.scrollHeight;
}

const config = () => (window.benchHost ? window.benchHost.config() : window.__TAURI__.core.invoke('bench_config'));

async function run() {
  const settings = (await config()) || {};
  // Long sessions: BENCH_STREAM_S sets the stream length, BENCH_CAP keeps at most that many messages in the
  // channel (oldest removed), so memory growth shows leaks rather than the intended growth of the history.
  const streamMs = (Number(settings.streamS) || 10) * 1000;
  const cap = Number(settings.cap) || 0;
  show(0);
  await frame();
  await report(`first_frame ${await frame()}`);
  await sleep(3000);

  const switches = [];
  for (let i = 1; i <= 4; i++) {
    const asked = Date.now();
    show(i % 2);
    switches.push((await frame()) - asked);
    await sleep(700);
  }
  await report(`switch ${switches.join(',')}`);
  await sleep(1000);

  // Incoming stream: 20 messages per second for 10 s, each appended and scrolled into view.
  await report(`stream_start ${Date.now()}`);
  const delivered = [];
  const intervals = [];
  let previous = await frame();
  const streamStart = previous;
  let sent = 0;
  const timer = setInterval(() => {
    const arrival = Date.now();
    list.append(row(data.incoming[sent % data.incoming.length]));
    if (cap && list.childElementCount > cap) list.firstElementChild.remove();
    list.scrollTop = list.scrollHeight;
    sent += 1;
    frame().then((shown) => delivered.push(shown - arrival));
  }, 50);
  while (previous - streamStart < streamMs) {
    const now = await frame();
    intervals.push(now - previous);
    previous = now;
  }
  clearInterval(timer);
  await sleep(200);
  await report(`stream_end ${Date.now()}`);
  await report(`deliver ${delivered.join(',')}`);
  await report(`frames ${intervals.map((v) => v.toFixed(2)).join(',')}`);

  // Typing: real key events from the OS; the time each character is on a presented frame.
  // Keys are taken anywhere in the window (like the GPUI view), so a click that lands on the list still types.
  composer.focus();
  const shown = [];
  document.addEventListener('keydown', (event) => {
    if (event.key.length !== 1) return;
    composer.textContent += event.key;
    frame().then((t) => shown.push(t));
  });
  await sleep(500);
  await report(`typing_ready ${Date.now()}`);
  const until = Date.now() + 12_000;
  while (shown.length < 30 && Date.now() < until) await sleep(50);
  await sleep(300);
  await report(`keys ${shown.join(',')}`);
  await sleep(1000);
  await report(`done ${Date.now()}`);
}

run();
