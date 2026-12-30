// The document of a package: what is not known or not what it says is refused before anybody looks at it.
import { compareVersions, incompatibilities, isPublicKey, readPackage, signedBy } from '../lib/marketplace/package';
import { askingModule, game, keyPair, plugin, template, theme } from './helpers/marketplacePackages';

const read = (doc: unknown) => readPackage(Buffer.from(typeof doc === 'string' ? doc : JSON.stringify(doc)));
const problems = async (doc: unknown) => { const r = await read(doc); return r.ok ? [] : r.problems; };

it('reads one of each kind', async () => {
  for (const doc of [theme('me.a'), plugin('me.b'), game('me.c'), template('me.d')]) expect(await problems(doc)).toEqual([]);
});

it.each([
  ['no JSON', '{', 'not a package'],
  ['another format', { format: 'zip' }, 'not a package'],
  ['a later format', { ...theme('me.a'), formatVersion: 2 }, 'formatVersion: only 1 is known'],
  ['an unknown kind', { ...theme('me.a'), kind: 'car' }, 'kind: one of theme, plugin, game, template'],
  ['an unknown field', { ...theme('me.a'), price: 5 }, 'price: unknown'],
  ['an id without publisher', theme('night'), 'id: must be publisher.name in small letters, digits and hyphens'],
  ['a version with a zero in front', theme('me.a', '01.0.0'), 'version: must be like 1.2.3'],
  ['a category of another kind', theme('me.a', '1.0.0', { category: 'racing' }), 'category: one of dark, light, contrast, colorful, minimal, other'],
  ['a name that turns the writing', theme('me.a', '1.0.0', { name: 'a\u202egnp' }), 'name: must be 1 to 60 visible characters'],
  ['a link that is no https', theme('me.a', '1.0.0', { homepage: 'javascript:alert(1)' }), 'homepage: must be an https address'],
  ['a theme that asks for something', theme('me.a', '1.0.0', { permissions: ['messages:read'] }), 'permissions: not a list of up to 20 known, different values'],
  ['a look with a picture', theme('me.a', '1.0.0', { content: { look: { format: 'bridge-appearance', version: 1, picture: 'x' } } }), 'content.look.picture: unknown'],
  ['a colour that is more than a colour', theme('me.a', '1.0.0', { content: { look: { format: 'bridge-appearance', version: 1, colors: { text: 'url(https://x)' } } } }), 'content.look.colors: not understood'],
  ['a plugin that does not name what it hears', plugin('me.a', '1.0.0', { permissions: ['messages:send'] }), 'content.hooks: message:created needs the permission messages:read'],
  ['a plugin for another interface', plugin('me.a', '1.0.0', { content: { ...plugin('me.a').content, bridgeApi: 9 } }), 'content.bridgeApi: not a version of the plugin interface this server has'],
  ['no module', plugin('me.a', '1.0.0', { content: { hooks: ['message:created'], wasm: 'AAAA' } }), 'content.wasm: not a WebAssembly module'],
  ['base64 with something in it', plugin('me.a', '1.0.0', { content: { hooks: ['message:created'], wasm: `${askingModule(1, {})}\n` } }), 'content.wasm: must be a WebAssembly module of up to 1 MiB in base64'],
  ['a module that wants more', plugin('me.a', '1.0.0', { content: { hooks: ['message:created'], wasm: askingModule(1, {}, 'open_file') } }), 'content.wasm: may not import env.open_file'],
  ['a game in the name of another', game('me.a', '1.0.0', { content: { gameId: 'you.b' } }), 'content.gameId: must be the id of the package'],
  ['a template with nothing in it', template('me.a', '1.0.0', { content: { categories: [] } }), 'content.categories: empty, too many, or not understood'],
])('refuses %s', async (_what, doc, problem) => { expect(await problems(doc)).toContain(problem); });

it('orders versions as semver does', () => {
  const inOrder = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.2.0', '1.10.0', '2.0.0'];
  expect([...inOrder].reverse().sort(compareVersions)).toEqual(inOrder);
  expect(compareVersions('1.0.0-a', '1.0.0-a')).toBe(0);
  expect(() => compareVersions('x', '1.0.0')).toThrow(TypeError);
});

it('says why this server is not the right one', () => {
  const needs = (bridge: string | null, before: string | null) => ({ bridge, before, clients: [] });
  expect(incompatibilities(needs('1.2.0', '2.0.0'), '1.125.0')).toEqual([]);
  expect(incompatibilities(needs('1.126.0', null), '1.125.0+abc')).toEqual(['needs_newer_bridge']);
  expect(incompatibilities(needs(null, '1.125.0'), '1.125.0')).toEqual(['needs_older_bridge']);
  expect(incompatibilities(needs(null, null), 'dev')).toEqual(['unknown_server_version']);
});

it('takes a signature only from the key and over the message', () => {
  const [a, b] = [keyPair(), keyPair()];
  const { package: text, signature } = a.signed({ x: 1 });
  const message = Buffer.from(`bridge-package/v1\n${text}`);
  expect(signedBy(a.publicKey, message, signature)).toBe(true);
  expect(signedBy(b.publicKey, message, signature)).toBe(false);
  expect(signedBy(a.publicKey, Buffer.from(text), signature)).toBe(false);
  expect(signedBy(a.publicKey, message, `${signature}=`)).toBe(false);
  expect(signedBy('x', message, signature)).toBe(false);
  expect(isPublicKey(`${a.publicKey.slice(0, 42)}!`)).toBe(false);
});
