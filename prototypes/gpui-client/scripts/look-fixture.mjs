// A community that looks lived in, for pictures of the client. Only against a disposable loopback server:
//   node scripts/look-fixture.mjs http://127.0.0.1:3901 OUT.json [postgresql://…]
// Everything goes through the ordinary API. With a database address the messages also get times of the last two days.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { io } = createRequire(fileURLToPath(new URL('../../../package.json', import.meta.url)))('socket.io-client');
const [base, out, database] = process.argv.slice(2);
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base ?? '') || !out) throw new Error('a loopback lab URL and a file, please');

const call = async (who, method, path, body) => {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...who?.headers }, body: body && JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
};
const idOf = (thing) => thing._id ?? thing.id;
const tail = randomBytes(2).toString('hex');
const person = async (username, displayName) => {
  const one = { username: `${username}${tail}`, password: `Lab!${randomBytes(9).toString('hex')}`, displayName };
  const made = await call(null, 'POST', '/api/v1/register', { ...one, email: `${one.username}@look.test`, birthDate: '1990-01-01' });
  one.id = idOf(made.user);
  one.headers = { Authorization: `Bearer ${made.token}` };
  const csrf = await call(one, 'GET', '/api/csrf-token');
  one.headers['X-CSRF-Token'] = csrf.csrfToken ?? csrf.token;
  one.socket = io(base, { auth: { token: made.token }, transports: ['websocket'] });
  await new Promise((done, failed) => { one.socket.once('userAuthenticated', done); setTimeout(() => failed(new Error('no connection')), 10_000).unref(); });
  return one;
};
const people = {};
for (const [key, name] of Object.entries({ deniz: 'Deniz Aksoy', mira: 'Mira Kaya', ege: 'Ege Tan', selin: 'Selin Uçar', bora: 'Bora Yıldız', lina: 'Lina Ortega', kaan: 'Kaan Demir', noor: 'Noor Haddad' })) people[key] = await person(key, name);
const { deniz } = people;

const servers = [];
for (const name of ['Kuzey Rotası', 'Piksel Atölyesi', 'Gece Kütüphanesi', 'Saha Notları', 'Bahçe']) servers.push(await call(deniz, 'POST', '/api/v1/servers', { name }));
const server = idOf(servers[0]);
const invite = await call(deniz, 'POST', '/api/servers/invites', { serverId: server });
for (const one of Object.values(people)) if (one !== deniz) await call(one, 'POST', `/api/servers/invites/${invite.code}/use`, {});

const channels = {};
const make = async (category, list) => {
  const made = await call(deniz, 'POST', `/api/servers/${server}/categories`, { name: category });
  for (const [name, type, topic] of list) channels[name] = idOf(await call(deniz, 'POST', `/api/servers/${server}/channels`, { name, type, topic, category, categoryId: idOf(made.category ?? made) }));
};
await make('Pusula', [['duyurular', 'announcement'], ['rota-planı', 'text', 'Sonraki gezinin durakları, saatleri ve kimin ne getireceği'], ['fotoğraflar', 'text']]);
await make('Atölye', [['harita-çizimi', 'text'], ['ekipman', 'text'], ['fikirler', 'forum']]);
await make('Sesli', [['Kamp Ateşi', 'voice'], ['Telsiz', 'voice']]);

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const plan = channels['rota-planı'];
const say = async (who, channelId, content, replyToId) => {
  const ackId = randomBytes(8).toString('hex');
  const said = new Promise((done, failed) => {
    who.socket.on('message:ack', (ack) => { if (ack?.ackId === ackId) done(ack); });
    setTimeout(() => failed(new Error(`not sent: ${content}`)), 10_000).unref();
  });
  who.socket.emit(replyToId ? 'message:reply' : 'message:send', { channelId, serverId: server, content, ackId, ...(replyToId ? { replyToId } : {}) });
  const ack = await said;
  await wait(900);
  return ack.messageId ?? ack.message?._id ?? ack._id;
};
const { mira, ege, selin, bora, lina, kaan } = people;
const said = [];
const line = async (minutesAgo, who, words, reply) => { const id = await say(who, plan, words, reply); said.push([id, minutesAgo]); return id; };
await line(1540, mira, 'Dün akşam eski sahil yolunu yürüdüm. Köprü açılmış, artık kasabanın etrafından dolaşmaya gerek yok.');
await line(1538, mira, 'Kuzey yakasında iki yeni kamp alanı da var; ikisinde de su bulunuyor.');
await line(1531, ege, 'Harika haber! O zaman ilk günü 14 kilometreye indirebiliriz.');
const route = await line(1525, deniz, 'Şöyle yapalım mı?\n1. gün: iskele → fener (14 km)\n2. gün: fener → çam koyu (17 km)\n3. gün: koydan tekneyle dönüş');
await line(1519, selin, 'Tekne saatlerine baktım: cumartesi 16.40 ve 18.10. İkincisi daha rahat olur.', route);
await line(190, bora, 'Hava tahmini güncellendi, cuma öğleden sonra hafif yağmur var.');
await line(188, bora, 'Yağmurluğu olmayan yazsın, bende iki yedek var.');
await line(181, lina, 'I can bring the big tarp and the small stove. Is anybody bringing coffee?');
const coffee = await line(179, kaan, 'Kahve bende. Söz veriyorum bu sefer değirmeni unutmayacağım 😄');
await line(96, mira, `@${deniz.username} çam koyundaki izni sen mi alıyorsun?`);
await line(92, deniz, 'Evet, bugün başvurdum. Yanıt gelince duyurular kanalına yazacağım.');
await line(14, selin, 'Rotanın çevrimdışı haritasını hazırladım; yüksekliklerle birlikte akşama buraya koyarım.');
await line(12, ege, 'Süpersin. Ben de durakları takvime ekliyorum.');
for (const [id, emoji, ...who] of [[route, '👍', mira, ege, selin, bora], [route, '⛵', selin, lina], [coffee, '☕', deniz, lina, mira]]) for (const one of who) { one.socket.emit('message:react', { messageId: id, channelId: plan, emoji, active: true }); await wait(250); }
await say(kaan, channels.ekipman, 'Uyku tulumlarını havalandırmayı unutmayın.');
await say(lina, channels.ekipman, 'Two spare headlamps here.');
await say(mira, channels['fotoğraflar'], 'Fenerden birkaç kare geliyor.');

for (const one of [mira, selin, kaan]) await call(deniz, 'POST', `/api/dm/${one.id}`);
for (const [from, to, words] of [[mira, deniz, 'İzin formunun bir kopyasını bana da atar mısın?'], [deniz, mira, 'Tabii, akşam gönderiyorum.'], [mira, deniz, 'Teşekkürler! Bir de fenerin anahtarı kimde?'], [selin, deniz, 'Harita dosyası 40 MB oldu, sorun olur mu?'], [kaan, deniz, 'Değirmeni çantaya koydum 😄']]) { from.socket.emit('dm:send', { toUserId: to.id, content: words }); await wait(1000); }
const group = await call(deniz, 'POST', '/api/gdm', { name: 'Tekne ekibi', icon: '⛵', memberIds: [mira.id, selin.id, bora.id] });
const gid = idOf(group.group ?? group);
await wait(500);
for (const [who, words] of [[bora, 'Kaptanla konuştum, 18.10 için sekiz kişilik yer ayırdı.'], [selin, 'Oldu o zaman, ben ödemeyi topluyorum.']]) { who.socket.emit('gdm:join', gid); who.socket.emit('gdm:send', { groupId: gid, content: words }); await wait(1000); }

if (database) {
  const rows = said.map(([id, ago]) => `UPDATE messages SET "createdAt" = ${Date.now() - ago * 60_000} WHERE _id = '${String(id).replace(/[^\w-]/g, '')}';`).join('\n');
  const done = spawnSync('psql', [database, '-q'], { input: rows, encoding: 'utf8' });
  if (done.status !== 0) throw new Error(done.stderr);
}
writeFileSync(out, JSON.stringify({ username: deniz.username, password: deniz.password, server, voice: channels['Kamp Ateşi'], people: Object.values(people).map(({ username, password, displayName }) => ({ username, password, displayName })) }), { mode: 0o600 });
// The server takes ten connections from one address: the one who is photographed and those of `voice_company` come by themselves.
if (process.argv.includes('--stay')) { for (const one of [deniz, mira, selin, bora]) one.socket.close(); console.log('people stay online; stop me with Ctrl+C'); } else { for (const one of Object.values(people)) one.socket.close(); }
