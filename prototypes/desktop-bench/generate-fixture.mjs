// Seeded message fixture shared by every prototype.
// usage: node generate-fixture.mjs <out-dir> [count]
import fs from 'node:fs';
import path from 'node:path';

const [out, count = '10000'] = process.argv.slice(2);
let state = 1;
const next = (n) => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return (state >>> 8) % n;
};
const authors = ['Deniz', 'Ece', 'Mert', 'Selin', 'Kaan', 'Aylin', 'Baran', 'Zeynep'];
const colors = ['#e06c75', '#98c379', '#61afef', '#e5c07b', '#c678dd', '#56b6c2', '#d19a66', '#7f848e'];
const words = 'bridge voice channel screen share latency update server message client media room game stream test build'.split(' ');

const messages = Array.from({ length: Number(count) }, (_, i) => {
  const who = next(authors.length);
  const text = Array.from({ length: 4 + next(14) }, () => words[next(words.length)]).join(' ');
  return {
    a: authors[who],
    c: colors[who],
    t: `${String(Math.floor(i / 600) % 24).padStart(2, '0')}:${String(Math.floor(i / 10) % 60).padStart(2, '0')}`,
    x: `#${i} ${text}`,
    f: i % 20 === 0,
  };
});

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'messages.json'), JSON.stringify(messages));
fs.writeFileSync(path.join(out, 'messages.js'), `window.FIXTURE=${JSON.stringify(messages)};\n`);
console.log(`messages=${messages.length}`);

// ── Chat workload: two channels of rich messages, emoji and an animated GIF every tenth message ──
const emoji = ['😀', '🎮', '🔥', '👍', '🎧', '🚀', '😂', '❤️'];
function richMessage(i) {
  const who = next(authors.length);
  const spans = [];
  const count = 2 + next(4);
  for (let s = 0; s < count; s++) {
    const text = Array.from({ length: 2 + next(6) }, () => words[next(words.length)]).join(' ');
    spans.push({ t: (s ? ' ' : '') + text, b: next(5) === 0, i: next(6) === 0 });
  }
  spans.push({ t: ' ' + emoji[next(emoji.length)] + (next(3) === 0 ? emoji[next(emoji.length)] : ''), b: false, i: false });
  return { a: authors[who], c: colors[who], t: `${String(10 + (i % 12)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`, s: spans, g: i % 10 === 0 };
}
const channels = ['general', 'gaming'].map((name) => ({ name, messages: Array.from({ length: 2000 }, (_, i) => richMessage(i)) }));
const incoming = Array.from({ length: 400 }, (_, i) => richMessage(10_000 + i));
fs.writeFileSync(path.join(out, 'chat.json'), JSON.stringify({ channels, incoming }));
fs.writeFileSync(path.join(out, 'chat.js'), `window.CHAT=${JSON.stringify({ channels, incoming })};\n`);

// A 48x48, 8-frame animated GIF (a sweeping bar), written without compression: 9-bit literal codes
// with a clear code before the table would grow, so no LZW dictionary is needed.
function gif(size = 48, frames = 8) {
  const bytes = [];
  const push = (...b) => bytes.push(...b);
  const u16 = (v) => push(v & 255, v >> 8);
  push(...Buffer.from('GIF89a')); u16(size); u16(size); push(0xf7, 0, 0); // 256-colour global table
  for (let c = 0; c < 256; c++) push(c, (c * 3) & 255, 255 - c);
  push(0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0); // loop forever
  for (let f = 0; f < frames; f++) {
    push(0x21, 0xf9, 4, 0, 8, 0, 0, 0); // 80 ms per frame
    push(0x2c); u16(0); u16(0); u16(size); u16(size); push(0);
    push(8); // LZW minimum code size
    const codes = [];
    let sinceClear = 0;
    codes.push(256);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      if (sinceClear === 254) { codes.push(256); sinceClear = 0; }
      const bar = Math.abs(x - (f * size) / frames) < 6;
      codes.push(bar ? 200 : (y * 4) & 255); sinceClear++;
    }
    codes.push(257);
    const data = []; let acc = 0, bits = 0;
    for (const code of codes) { acc |= code << bits; bits += 9; while (bits >= 8) { data.push(acc & 255); acc >>= 8; bits -= 8; } }
    if (bits) data.push(acc & 255);
    for (let i = 0; i < data.length; i += 255) { const block = data.slice(i, i + 255); push(block.length, ...block); }
    push(0);
  }
  push(0x3b);
  return Buffer.from(bytes);
}
fs.writeFileSync(path.join(out, 'anim.gif'), gif());
console.log(`chat channels=${channels.length}x${channels[0].messages.length} incoming=${incoming.length}`);
