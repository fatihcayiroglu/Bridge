// Virtualised 10k-message list and the shared scripted workload (Electron and Tauri hosts).
'use strict';
const ROW = 64;
const rows = window.FIXTURE;
const list = document.getElementById('list');
const space = document.getElementById('space');
space.style.height = `${rows.length * ROW}px`;
const mounted = new Map();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function build(index) {
  const m = rows[index];
  const row = element('div', 'row');
  row.style.top = `${index * ROW}px`;
  const avatar = element('div', 'avatar');
  avatar.style.background = m.c;
  const body = element('div');
  const head = element('div', 'head');
  head.append(element('b', '', m.a), element('span', '', m.t));
  const text = element('div', '', m.x);
  if (m.f) text.append(element('span', 'chip', 'attachment'));
  body.append(head, text);
  row.append(avatar, body);
  return row;
}

function render() {
  const first = Math.max(0, Math.floor(list.scrollTop / ROW) - 2);
  const last = Math.min(rows.length - 1, Math.ceil((list.scrollTop + list.clientHeight) / ROW) + 2);
  for (const [index, node] of mounted) {
    if (index < first || index > last) { node.remove(); mounted.delete(index); }
  }
  for (let index = first; index <= last; index += 1) {
    if (mounted.has(index)) continue;
    const node = build(index);
    mounted.set(index, node);
    space.append(node);
  }
}

const report = (line) => (window.benchHost
  ? window.benchHost.write(line)
  : window.__TAURI__.core.invoke('bench_write', { line }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function rendererName() {
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    return gl ? String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : 'no-webgl';
  } catch (e) { return 'error ' + e.message; }
}

const config = () => (window.benchHost
  ? window.benchHost.config()
  : window.__TAURI__.core.invoke('bench_config'));

async function run() {
  const settings = await config();
  // Tauri always opens index.html; the chat workload is a separate page.
  if (settings?.mode === 'chat') { location.replace('chat.html'); return; }
  const scrollMs = (Number(settings?.scrollS) || 10) * 1000;
  await report('renderer ' + rendererName().replace(/\s+/g, '_'));
  render();
  await frame();
  await frame();
  await report(`first_frame ${Date.now()}`);
  await sleep(5000);
  await report(`scroll_start ${Date.now()}`);
  const intervals = [];
  const start = await frame();
  let previous = start;
  const range = rows.length * ROW - list.clientHeight;
  while (previous - start < scrollMs) {
    const now = await frame();
    intervals.push(now - previous);
    previous = now;
    list.scrollTop = ((now - start) * 3) % range;
    render();
  }
  await report(`scroll_end ${Date.now()}`);
  await report(`frames ${intervals.map((v) => v.toFixed(2)).join(',')}`);
  await sleep(5000);
  await report(`done ${Date.now()}`);
}

list.addEventListener('scroll', render, { passive: true });
run();
