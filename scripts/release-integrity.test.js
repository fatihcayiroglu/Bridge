'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  compareStickers,
  createManifest,
  parseManifest,
  scanReleaseSecrets,
  stickerSnapshot,
  verifyManifest,
  verifyStickerReference,
} = require('./release-integrity');
const {
  assertSingleReleaseRoot,
  compareReleaseTrees,
  copyReleaseTree,
  isExcluded,
} = require('./package-release');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-release-integrity-'));
  fs.mkdirSync(path.join(root, 'server', 'uploads', 'stickers'), { recursive: true });
  fs.mkdirSync(path.join(root, 'client'), { recursive: true });
  fs.writeFileSync(path.join(root, 'client', 'index.html'), '<!doctype html>');
  fs.writeFileSync(path.join(root, 'server', 'uploads', 'stickers', 'one.png'), 'PNG');
  return root;
}


test('web HTML entrypoints keep CSS and compiled assets rooted across deep links', () => {
  const sources = ['index.html', 'marketplace.html'];
  for (const name of sources) {
    for (const candidate of [name, name.replace('.html', '.dist.html')]) {
      const html = fs.readFileSync(path.join(__dirname, '..', 'client', candidate), 'utf8');
      const urls = [...html.matchAll(/<(?:link|script)\b[^>]*?\b(?:href|src)="([^"]+)"/gi)]
        .map(match => match[1]);
      const stylesheets = urls.filter(url => url.endsWith('.css'));
      assert.ok(stylesheets.includes('/css/style.css'),
        candidate + ': primary CSS must be loaded from /css/style.css');
      assert.ok(stylesheets.length > 0, candidate + ': no stylesheet was discovered');
      for (const url of stylesheets) {
        assert.match(url, /^(?:\/|https:\/\/)/,
          candidate + ': CSS reference ' + url + ' would resolve relative to a deep-link route');
      }
      if (candidate.endsWith('.dist.html')) {
        const bundled = urls.filter(url => /(?:^|\/)dist\/js\/.+\.js$/.test(url));
        assert.ok(bundled.length > 0, candidate + ': no compiled JS reference was discovered');
        for (const url of bundled) {
          assert.match(url, /^(?:\/|https:\/\/)/,
            candidate + ': JS reference ' + url + ' would resolve relative to a deep-link route');
        }
      }
    }
  }
});

test('manifest verifies the exact extracted file set and file content', (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const made = createManifest(root);
  assert.equal(made.files, 2);
  assert.equal(verifyManifest(root).files, 2);

  fs.writeFileSync(path.join(root, 'client', 'index.html'), 'tampered');
  assert.throws(() => verifyManifest(root), /mismatch/i);
});

test('manifest rejects files added after it was generated', (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  createManifest(root);
  fs.writeFileSync(path.join(root, 'unexpected.txt'), 'extra');
  assert.throws(() => verifyManifest(root), /extra=unexpected\.txt/);
});

test('sticker comparison covers names, sizes, hashes, count, and non-empty .png files', (t) => {
  const source = fixture();
  const candidate = fixture();
  t.after(() => fs.rmSync(source, { recursive: true, force: true }));
  t.after(() => fs.rmSync(candidate, { recursive: true, force: true }));

  const snapshot = stickerSnapshot(source, 1);
  assert.equal(snapshot.files, 1);
  assert.equal(snapshot.pngSignatureFiles, 0);
  assert.equal(snapshot.invalidPngSignatureFiles, 1);
  assert.equal(compareStickers(source, candidate, 1).sha256, snapshot.sha256);

  fs.writeFileSync(path.join(candidate, 'server', 'uploads', 'stickers', 'one.png'), 'BAD');
  assert.throws(() => compareStickers(source, candidate, 1), /differs/);
});

test('authoritative source manifest detects an unexpected sticker mutation', (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sticker = path.join(root, 'server', 'uploads', 'stickers', 'one.png');
  const reference = path.join(root, 'checkpoint.sha256');
  const hash = require('node:crypto').createHash('sha256').update(fs.readFileSync(sticker)).digest('hex');
  fs.writeFileSync(reference, `${hash}  server/uploads/stickers/one.png\n`);

  assert.deepEqual(
    { ...verifyStickerReference(root, reference, 1), sha256: undefined },
    {
      files: 1,
      bytes: 3,
      sha256: undefined,
      pngSignatureFiles: 0,
      invalidPngSignatureFiles: 1,
      missing: 0,
      extra: 0,
      mismatched: 0,
    },
  );
  fs.writeFileSync(sticker, 'changed');
  assert.throws(() => verifyStickerReference(root, reference, 1), /hash\/size=1/);
});

test('release filter omits generated/private data but preserves authoritative stickers', () => {
  for (const excluded of [
    'node_modules/package/index.js',
    'client/coverage/coverage-final.json',
    'client/coverage-soundboard-focused/coverage-final.json',
    'server/coverage_repo_diagnostic/lcov.info',
    'server/dist/index.js',
    'bot-sdk/dist/index.js',
    'server/.tsbuildinfo',
    'server/uploads/private-message.png',
    'server/transcription-assets/models/whisper-tiny/onnx/decoder_model_merged_quantized.onnx',
    'server/uploads/_quarantine/untrusted.bin',
    'uploads/runtime.bin',
    'pgdata/base/1',
    'redis-data/dump.rdb',
    'minio-data/.minio.sys/config.json',
    'e2e/fixtures/tokens.json',
    'e2e/screenshots/generated.png',
    'e2e/playwright-results.xml',
    'e2e/_soak-report.json',
    'audit.json',
    'server-jest-results.json',
    'server-pg-integration.json',
    'server/schema-failures.json',
    '.env.production',
    '.env.staging',
    'server/.env.test',
    'debug.log',
    'old-release.zip',
    'electron/package.json.bak',
    'server/routes/auth.ts.orig',
    'client/js/app.ts.rej',
    'temporary.tmp',
  ]) assert.equal(isExcluded(excluded, false), true, excluded);

  assert.equal(isExcluded('.env.production', true), true, '.env.production directory');

  for (const included of [
    'client/js/app.ts',
    '.env.example',
    '.env.docker',
    'server/.env.test.example',
    'server/uploads/.gitkeep',
    'server/uploads/_quarantine/.gitkeep',
    'server/uploads/stickers/one.png',
  ]) assert.equal(isExcluded(included, false), false, included);
});

test('manifest parser rejects traversal, drive-qualified, and duplicate paths', (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifest = path.join(root, 'unsafe.sha256');
  const hash = 'a'.repeat(64);

  fs.writeFileSync(manifest, `${hash}  1  ../escape\n`);
  assert.throws(() => parseManifest(manifest), /escapes/);
  fs.writeFileSync(manifest, `${hash}  1  C:/escape\n`);
  assert.throws(() => parseManifest(manifest), /escapes/);
  fs.writeFileSync(manifest, `${hash}  1  same.txt\n${hash}  1  same.txt\n`);
  assert.throws(() => parseManifest(manifest), /Duplicate/);
});

test('source/package comparison proves every included byte and rejects drift', (t) => {
  const source = fixture();
  const candidate = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-release-candidate-'));
  t.after(() => fs.rmSync(source, { recursive: true, force: true }));
  t.after(() => fs.rmSync(candidate, { recursive: true, force: true }));

  fs.mkdirSync(path.join(source, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(source, 'node_modules', 'excluded.js'), 'private cache');
  copyReleaseTree(source, candidate);
  assert.deepEqual(
    { ...compareReleaseTrees(source, candidate), bytes: undefined },
    { files: 2, bytes: undefined, missing: 0, extra: 0, mismatched: 0 },
  );
  fs.writeFileSync(path.join(candidate, 'client', 'index.html'), 'changed');
  assert.throws(() => compareReleaseTrees(source, candidate), /hash\/size=client\/index\.html/);
});

test('release packager refuses non-portable entry names such as MSYS path-list debris', (t) => {
  // Final21 Faz 10: the Final20 archive shipped an empty `k8s/helm;C/` directory —
  // a Windows path mangled by MSYS path-list conversion (`:` -> `;`). The packager
  // copied it because it copies every non-excluded directory, empty or not.
  const source = fixture();
  const candidate = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-release-candidate-'));
  t.after(() => fs.rmSync(source, { recursive: true, force: true }));
  t.after(() => fs.rmSync(candidate, { recursive: true, force: true }));

  fs.mkdirSync(path.join(source, 'k8s', 'helm;C'), { recursive: true });
  assert.throws(() => copyReleaseTree(source, candidate), /non-portable release entry name: k8s\/helm;C/);

  const clean = fixture();
  const cleanCandidate = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-release-candidate-'));
  t.after(() => fs.rmSync(clean, { recursive: true, force: true }));
  t.after(() => fs.rmSync(cleanCandidate, { recursive: true, force: true }));
  fs.mkdirSync(path.join(clean, 'k8s', 'helm', 'bridge'), { recursive: true });
  fs.writeFileSync(path.join(clean, 'k8s', 'helm', 'bridge', 'Chart.yaml'), 'name: bridge\n');
  assert.equal(copyReleaseTree(clean, cleanCandidate).files, 3);
});

test('fresh extraction must contain exactly one real release root', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-release-root-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  fs.mkdirSync(path.join(parent, 'Bridge'));
  assert.equal(assertSingleReleaseRoot(parent, 'Bridge'), path.join(parent, 'Bridge'));
  fs.writeFileSync(path.join(parent, 'extra.txt'), 'unexpected');
  assert.throws(() => assertSingleReleaseRoot(parent, 'Bridge'), /exactly one/);
});

test('secret scan blocks deployable tokens while classifying synthetic test fixtures', (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'server', 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'server', 'tests', 'token.test.ts'),
    `const token = '${'eyJ' + 'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}';`,
  );
  const clean = scanReleaseSecrets(root);
  assert.equal(clean.findings, 0);
  assert.equal(clean.allowedFixtureMatches, 1);

  fs.mkdirSync(path.join(root, 'e2e', 'fixtures'), { recursive: true });
  fs.writeFileSync(path.join(root, 'e2e', 'fixtures', 'tokens.json'), '{}');
  assert.throws(() => scanReleaseSecrets(root), /generated-e2e-credential-artifact:e2e\/fixtures\/tokens\.json:1/);
  fs.rmSync(path.join(root, 'e2e'), { recursive: true, force: true });

  fs.writeFileSync(path.join(root, 'client', 'runtime-config.js'), `export const token = 'ghp_${'a'.repeat(36)}';`);
  assert.throws(() => scanReleaseSecrets(root), /github-token:client\/runtime-config\.js:1/);
});

test('source tree keeps Discord palette colors out of Bridge product surfaces', () => {
  const root = path.resolve(__dirname, '..');
  const allowedExtensions = new Set(['.ts', '.js', '.css', '.html', '.svelte']);
  const excludedDirs = new Set(['node_modules', 'discord-shim', 'dist', 'www', '.git']);
  const forbidden = [
    '#' + '5865' + 'f2',
    '#' + '7289' + 'da',
    '#' + '4752' + 'c4',
  ];
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!excludedDirs.has(entry.name)) walk(path.join(dir, entry.name));
        continue;
      }
      const file = path.join(dir, entry.name);
      if (!allowedExtensions.has(path.extname(file))) continue;
      const source = fs.readFileSync(file, 'utf8').toLowerCase();
      if (forbidden.some((color) => source.includes(color))) {
        hits.push(path.relative(root, file));
      }
    }
  };
  walk(root);
  assert.deepEqual(hits, [], `forbidden Discord palette remains in source: ${hits.join(', ')}`);
});

test('deploy preflight is strict while CI/local preflight can remain non-strict', () => {
  const root = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const preflight = fs.readFileSync(path.join(root, 'scripts', 'production-preflight.sh'), 'utf8');
  assert.match(pkg.scripts?.['deploy:preflight'] || '', /PREFLIGHT_STRICT=1/);
  assert.match(preflight, /STRICT="\$\{PREFLIGHT_STRICT:-0\}"/);
  assert.match(preflight, /production preflight için zorunlu/);
  assert.match(preflight, /strict production preflight compose şemasını doğrulayamıyor/);
});

test('TURN readiness never advertises credential-less static relay as healthy', () => {
  const root = path.resolve(__dirname, '..');
  const turn = fs.readFileSync(path.join(root, 'server', 'lib', 'turnConfig.ts'), 'utf8');
  assert.match(
    turn,
    /else if \(process\.env\.TURN_URL && process\.env\.TURN_USERNAME && process\.env\.TURN_CREDENTIAL\)/,
  );
  assert.doesNotMatch(turn, /credential:\s*process\.env\.TURN_CREDENTIAL\s*\|\|\s*['"]{2}/);
  assert.match(turn, /const hasTurn = hasTurnServer\(servers\)/);
});

test('required TURN/SFU policy fails closed in readiness and deploy preflight', () => {
  const root = path.resolve(__dirname, '..');
  const health = fs.readFileSync(path.join(root, 'server', 'routes', 'health.ts'), 'utf8');
  const preflight = fs.readFileSync(path.join(root, 'scripts', 'production-preflight.sh'), 'utf8');
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  const envExample = fs.readFileSync(path.join(root, 'server', '.env.example'), 'utf8');
  assert.match(health, /process\.env\.REQUIRE_TURN === 'true' && !getTurnStatus\(\)\.turn/);
  assert.match(health, /process\.env\.REQUIRE_SFU === 'true'/);
  assert.match(health, /stats\.healthy < 1/);
  assert.match(preflight, /REQUIRE_TURN=true ancak credentialed TURN yapılandırması eksik/);
  assert.match(preflight, /REQUIRE_SFU=true ancak MEDIASOUP_ANNOUNCED_IP eksik/);
  assert.match(compose, /REQUIRE_TURN: "\$\{REQUIRE_TURN:-false\}"/);
  assert.match(compose, /REQUIRE_SFU: "\$\{REQUIRE_SFU:-false\}"/);
  assert.match(envExample, /REQUIRE_TURN=true/);
  assert.match(envExample, /REQUIRE_SFU=true/);
});


test('migration rollback verifier offers dependency-free static integrity without weakening DB proof', () => {
  const root = path.resolve(__dirname, '..');
  const verifier = fs.readFileSync(path.join(root, 'server', 'scripts', 'verify-migration-rollback.js'), 'utf8');
  assert.match(verifier, /process\.argv\.includes\('--static'\)/);
  assert.match(verifier, /if \(!STATIC_ONLY\)/);
  assert.match(verifier, /require\('pg'\)/);
  assert.match(verifier, /orphan rollback \(up migration yok\)/);
  assert.match(verifier, /Gerçek lossless\/ordered kanıt için PostgreSQL DB modu ayrıca zorunludur/);
});

test('production-reachable client surfaces do not retain Discord legacy palette fallbacks', () => {
  const scanner = require('../client/scripts/production-reachable-coverage.js');
  const forbidden = /#(?:43b581|57f287|f04747|ed4245|99aab5|2c2f33|393c40|4f545c|eb459e)\b/i;
  const findings = [];
  for (const file of scanner.reachableSet()) {
    if (!/\.(?:svelte|ts)$/.test(file)) continue;
    const source = fs.readFileSync(file, 'utf8');
    const match = source.match(forbidden);
    if (match) findings.push(`${path.relative(scanner.CLIENT, file)}:${match[0]}`);
  }
  assert.deepEqual(findings, [], `legacy Discord palette leaked into production graph: ${findings.join(', ')}`);
});

test('release source excludes historical, legacy, disabled, and deprecated implementation artifacts', () => {
  const root = path.resolve(__dirname, '..');
  const packager = fs.readFileSync(path.join(root, 'scripts', 'package-release.js'), 'utf8');
  assert.ok(packager.includes("'.evren-handoff'"), '.evren-handoff must be excluded from release archives');

  const forbiddenRoot = /^(?:AI_|CHATGPT_|STRICT_REFACTOR_|BRIDGE_REVIEW_|.*HANDOFF)/i;
  const rootHits = fs.readdirSync(root).filter((name) => forbiddenRoot.test(name) && name !== '.evren-handoff');
  assert.deepEqual(rootHits, [], `historical root artifacts: ${rootHits.join(', ')}`);

  const forbiddenDirs = new Set(['_legacy', '_archived_legacy', 'tests-legacy', 'workflows.disabled']);
  const forbiddenExact = new Set([
    'client/.storybook',
    'ui',
    'client/stories',
    'client/tsconfig.strict-gate.json',
    'client/tests/package.json',
    'client/tests/babel.config.js',
    'client/tests/helpers/setup.ts',
    'client/tests/helpers/canvas-mock.ts',
    'client/vitest.config.ts',
    'server/package.json.presfu',
    'fix-all-imports.sh',
    'fix-imports.sh',
    'fix-registry-calls.sh',
  ]);
  const findings = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      // Coordination/evidence and Rust build outputs are not product sources.
      if (['node_modules', '.git', 'target', '.evren-handoff'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (forbiddenDirs.has(entry.name) || relative === '.github/disabled' || forbiddenExact.has(relative)) {
          findings.push(relative);
          continue;
        }
        walk(full);
      } else if (entry.isFile()) {
        const lower = entry.name.toLocaleLowerCase('en-US');
        if (forbiddenExact.has(relative) || lower.includes('._deprecated.') || /(?:^|[._-])deprecated(?:[._-]|$)/.test(lower)) findings.push(relative);
      }
    }
  };
  walk(root);
  assert.deepEqual(findings, [], `forbidden release artifacts: ${findings.join(', ')}`);

  const guard = fs.readFileSync(path.join(root, 'scripts/check-no-legacy.mjs'), 'utf8');
  for (const token of ['tests-legacy', 'workflows.disabled', '_archived_legacy', 'client/.storybook', 'client/tests/package.json', 'client/vitest.config.ts', 'server/package.json.presfu', 'fix-registry-calls.sh']) {
    assert.ok(guard.includes(token));
    assert.ok(packager.includes(token));
  }
});

test('server CSP keeps executable style blocks nonce-bound and serves API docs from local package assets', () => {
  const root = path.resolve(__dirname, '..');
  const app = fs.readFileSync(path.join(root, 'server/app/createApp.ts'), 'utf8');
  const swagger = fs.readFileSync(path.join(root, 'server/lib/swagger.ts'), 'utf8');
  const routes = fs.readFileSync(path.join(root, 'server/app/setupRoutes.ts'), 'utf8');
  const podcast = fs.readFileSync(path.join(root, 'server/routes/podcast.ts'), 'utf8');
  assert.doesNotMatch(app, /styleSrc:\s*\[[^\]]*['"]unsafe-inline['"]/);
  assert.match(app, /styleSrcElem:/);
  assert.match(app, /styleSrcAttr:\s*\[["']'unsafe-inline'["']\]/);
  assert.doesNotMatch(app, /cdn\.jsdelivr\.net/);
  assert.doesNotMatch(app, /const cdnHosts/);
  assert.match(swagger, /swaggerUi\.serve/);
  assert.match(swagger, /swaggerUi\.setup\(getSpec\(\)/);
  assert.match(routes, /mountApi\('\/docs', swaggerRouter\)/);
  assert.equal(fs.existsSync(path.join(root, 'server/routes/apidocs.ts')), false);
  assert.doesNotMatch(podcast, /style-src 'unsafe-inline'/);
  assert.match(podcast, /style-src 'nonce-\$\{cspNonce\}'/);
});

test('production launcher hydrates external secrets before importing the runtime graph and stays in the hardening ratchet', () => {
  const root = path.resolve(__dirname, '..');
  const launcher = fs.readFileSync(path.join(root, 'server/index.ts'), 'utf8');
  const hardening = JSON.parse(fs.readFileSync(path.join(root, 'server/tsconfig.hardening.json'), 'utf8'));
  const hydrateCall = launcher.indexOf('await hydrateRuntimeSecrets()');
  const runtimeImport = launcher.indexOf("await import('./runtime')");
  assert.ok(hydrateCall >= 0, 'launcher must hydrate external secrets');
  assert.ok(runtimeImport > hydrateCall, 'runtime graph must be imported only after secret hydration');
  assert.doesNotMatch(launcher, /^import\s+['"]\.\/runtime['"];?$/m);
  for (const owner of ['index.ts', 'lib/runtimeSecrets.ts', 'lib/vault.ts', 'lib/version.ts']) {
    assert.ok(hardening.include.includes(owner), `${owner} must stay in typecheck:hardening`);
  }
});

// Final21 Phase 12 replaced the bundled-server lifecycle (spawn + 127.0.0.1:3001
// readiness polling) with a client that connects to a verified Bridge server. The
// installed build proved the old path could not start (no server node_modules,
// database or secrets). These invariants keep the replacement honest.
test('Electron desktop is a verified-server client with one deep-link owner and a fail-closed update feed', () => {
  const root = path.resolve(__dirname, '..');
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const main = read('electron/main.ts');
  const pkg = JSON.parse(read('electron/package.json'));
  const nsis = read('electron/assets/installer.nsh');

  assert.equal((main.match(/app\.on\('open-url'/g) || []).length, 1);
  assert.doesNotMatch(main, /\(app as any\)/);
  assert.equal((main.match(/const hasCsp\b/g) || []).length, 1);
  // No bundled server process.
  assert.doesNotMatch(main, /child_process|spawn\(|ELECTRON_RUN_AS_NODE/);
  assert.equal(pkg.build.extraResources, undefined, 'server/client must not be bundled into the desktop app');
  // Connecting requires a Bridge liveness answer, never a redirect.
  assert.match(main, /\/api\/health\/live`, \{\s*redirect: 'error'/);
  assert.match(main, /body\?\.status === 'ok' && body\?\.check === 'liveness'/);
  // Installed builds expose no dev console.
  assert.match(main, /if \(!app\.isPackaged\) \{\s*viewItems\.push\(\{ label: 'DevTools'/);
  // No hard-coded update feed or certificate placeholder in source; signing uses CSC env.
  assert.equal(pkg.build.publish, undefined, 'update feed must be injected by the release workflow');
  assert.doesNotMatch(JSON.stringify(pkg.build), /WIN_CERT_PATH|signtoolOptions/);
  assert.equal(pkg.bridgeDesktop.allowUnsignedUpdates, false);
  // Branding and uninstall ownership checks.
  assert.equal(pkg.build.win.icon, 'assets/icon.ico');
  assert.ok(fs.existsSync(path.join(root, 'electron/assets/icon.ico')));
  assert.match(nsis, /!macro customUnInstall[\s\S]*bridgeRemoveOwnProtocol HKCU[\s\S]*bridgeRemoveOwnStartup/);
  assert.match(nsis, /StrCmp \$1 "\$INSTDIR" 0 \+2\s*DeleteRegKey \$\{ROOT\} "Software\\Classes\\bridge"/);
});

test('auth shell uses delegated actions so CSP needs neither unsafe-hashes nor wasm-unsafe-eval', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'client/index.html'), 'utf8');
  const auth = fs.readFileSync(path.join(root, 'client/js/core/auth-compat.ts'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'server/app/createApp.ts'), 'utf8');
  assert.doesNotMatch(html, /\son[a-zA-Z]+\s*=/);
  assert.match(html, /data-auth-action="login"/);
  assert.match(html, /data-auth-action="passkey-login"/);
  assert.match(auth, /function bindAuthShellEvents\(\)/);
  assert.match(auth, /closest<HTMLElement>\('\[data-auth-action\],\[data-auth-tab\]'\)/);
  assert.doesNotMatch(app, /unsafe-hashes/);
  assert.doesNotMatch(app, /wasm-unsafe-eval/);
});

test('the client coverage gate runs strict client type checking first (tsc x3 + svelte-check, warnings fail)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
  const gate = pkg.scripts['typecheck:client:gate'];
  for (const project of ['client/tsconfig.json', 'client/tsconfig.strict.json', 'client/tsconfig.bridge5.json']) {
    assert.match(gate, new RegExp(`tsc -p ${project.replace(/\./g, '\\.')} --noEmit`));
  }
  assert.match(gate, /svelte-check --tsconfig \.\/client\/tsconfig\.json --fail-on-warnings/);
  assert.match(gate, /^[^|;]*$/, 'steps must be chained with && so any failure fails the gate');
  assert.match(pkg.scripts['test:svelte:coverage'], /^npm run typecheck:client:gate && /);
});

test('the mediasoup-client unused-code plugin replaces only its three named modules, only inside mediasoup-client/lib', async () => {
  const src = fs.readFileSync(path.resolve(__dirname, 'build.js'), 'utf8');
  const start = src.indexOf('const MEDIASOUP_UNUSED_STUBS');
  const end = src.indexOf('// ── Ana JS build');
  const { mediasoupUnusedPlugin, MEDIASOUP_UNUSED_STUBS } = new Function(src.slice(start, end) + '; return { mediasoupUnusedPlugin, MEDIASOUP_UNUSED_STUBS };')();
  assert.deepEqual(Object.keys(MEDIASOUP_UNUSED_STUBS).sort(), ['./handlers/FakeHandler', './handlers/ReactNative106', './test/fakeParameters']);
  let resolver; let loader;
  mediasoupUnusedPlugin.setup({ onResolve: (o, fn) => { resolver = { o, fn }; }, onLoad: (o, fn) => { loader = fn; } });
  const inLib = path.join('x', 'node_modules', 'mediasoup-client', 'lib');
  assert.equal(resolver.fn({ path: './handlers/ReactNative106', resolveDir: inLib }).namespace, 'bridge-mediasoup-unused');
  assert.equal(resolver.fn({ path: './handlers/ReactNative106', resolveDir: path.join('x', 'client', 'js') }), undefined);
  assert.ok(!resolver.o.filter.test('./handlers/Chrome111'));
  assert.ok(!resolver.o.filter.test('./handlers/Firefox120'));
  assert.ok(!resolver.o.filter.test('./handlers/Safari12'));
  assert.match(loader({ path: './handlers/ReactNative106' }).contents, /throw new Error/);
  assert.match(src, /plugins: \[\s+mediasoupUnusedPlugin,/);
});

test('i18n compaction: every compacted locale module rebuilds exactly its source table, and the build uses the plugin', () => {
  const c = require('./i18n-compact.js');
  const dir = path.join(__dirname, '..', 'client', 'js', 'core', 'i18n');
  const keys = c.canonicalKeys(dir);
  assert.ok(keys.length > 2000, `only ${keys.length} keys`);
  for (const locale of c.LOCALES) {
    const source = c.readTable(path.join(dir, `${locale}.ts`));
    const mod = c.compactLocaleModule(source, keys);
    assert.match(mod, /^import \{ I18N_KEYS \} from "bridge:i18n-keys";\n/);
    const body = mod.replace(/^import[^\n]*\n/, '').replace('export default translations;', 'return translations;');
    const rebuilt = new Function('I18N_KEYS', body)(keys);
    // readTable evaluates in a separate VM realm: compare plain copies (keys and values), not prototypes.
    assert.deepEqual({ ...rebuilt }, { ...source }, `${locale} differs after compaction`);
  }
  // A locale-only key survives, and a key missing in one locale stays missing (fallback behaviour unchanged).
  const extra = new Function('I18N_KEYS', c.compactLocaleModule({ a: 'A', only_here: 'X' }, ['a', 'b']).replace(/^import[^\n]*\n/, '').replace('export default translations;', 'return translations;'))(['a', 'b']);
  assert.deepEqual(extra, { a: 'A', only_here: 'X' });
  const src = fs.readFileSync(path.join(__dirname, 'build.js'), 'utf8');
  assert.match(src, /plugins: \[\s+mediasoupUnusedPlugin,\s+i18nCompact\.plugin,/);
  assert.match(fs.readFileSync(path.join(__dirname, 'i18n-compact.js'), 'utf8'), /LOCALE_FILE = \/\[\\\\\/\]client\[\\\\\/\]js\[\\\\\/\]core\[\\\\\/\]i18n\[\\\\\/\]\(tr\|en\|es\|ru\|ja\|ko\|zh\|pt\|de\|fr\)\\\.ts\$\//);
});

test('short names of translation keys: only for a key that is always written out as the argument of t()', () => {
  const { shortKeys, shorten, sourcesOf } = require('./i18n-short-keys.js');
  const keys = ['plain_key', 'day_one', 'role_title', 'kept_in_list', 'on_a_page', 'in_runes', 'never_used', 'quoted_too', 'ab'];
  const sources = [
    { name: 'a.ts', text: "t('plain_key', 'x'); t( \"plain_key\" ); t('day_one'); t(`day_${n}`); t('role_title'); t(`${kind}_title`); t('ab');" },
    { name: 'b.svelte', text: "const all = ['kept_in_list']; t('kept_in_list'); x.t('quoted_too'); t('quoted_too')" },
    { name: 'c.html', text: '<p data-i18n="on_a_page">' }, { name: 'd.ts', text: "t('on_a_page')" },
    { name: 'e.svelte.ts', text: "t('in_runes')" },
  ];
  const short = shortKeys(keys, sources);
  assert.deepEqual([...short.keys()], ['plain_key']);
  assert.equal(shorten("t('plain_key', 'plain_key') + x.t('plain_key') + t('day_one')", short), `t('${short.get('plain_key')}', 'plain_key') + x.t('plain_key') + t('day_one')`);
  // The real client: no two keys have the same name, and none has the name of another key.
  const c = require('./i18n-compact.js');
  const real = c.canonicalKeys(path.join(__dirname, '..', 'client', 'js', 'core', 'i18n'));
  const all = shortKeys(real, sourcesOf(path.join(__dirname, '..', 'client')).map((file) => ({ name: file, text: fs.readFileSync(file, 'utf8') })));
  assert.ok(all.size > 2000, `only ${all.size}`);
  assert.equal(new Set(real.map((key) => all.get(key) ?? key)).size, real.length);
});

test('Turkish texts that every call writes out are not shipped twice, and nothing a Turkish reader sees changes', () => {
  const { givenByCalls } = require('./i18n-short-keys.js');
  const text = [
    "t('k1', 'Bir'); t('k1','Bir', {x:1});",
    "t('k2', 'İki'); t('k2');",
    't(\'k3\', "Üç \\"tırnak\\"");',
    "t('k4', 'Dört\\'ü');",
    "t('k5', 'Beş', x);",
    "t('k6', `Altı`);",
    "t('k7', 'Ye' + 'di');",
    "t('k8', 'Sekiz\\u0131');",
    "t('k9', 'Başka');",
    "t('k10', 'On'); const list = ['k10'];",
  ].join('\n');
  const table = { k1: 'Bir', k2: 'İki', k3: 'Üç "tırnak"', k4: "Dört'ü", k5: 'Beş', k6: 'Altı', k7: 'Yedi', k8: 'Sekizı', k9: 'Dokuz', k10: 'On' };
  // Kept: a call without text (k2), a template or joined text (k6, k7), an escape not read (k8), another text (k9),
  // a key also named elsewhere (k10).
  assert.deepEqual([...givenByCalls(Object.keys(table), [{ name: 'a.ts', text }], table)].sort(), ['k1', 'k3', 'k4', 'k5']);
  // The real client: what is left out is exactly what t() would give from the call, so the result is the same text.
  const c = require('./i18n-compact.js');
  const dir = path.join(__dirname, '..', 'client', 'js', 'core', 'i18n');
  const keys = c.canonicalKeys(dir);
  const tr = c.readTable(path.join(dir, 'tr.ts'));
  const { sourcesOf } = require('./i18n-short-keys.js');
  const sources = sourcesOf(path.join(__dirname, '..', 'client')).map((file) => ({ name: file, text: fs.readFileSync(file, 'utf8') }));
  const omit = givenByCalls(keys, sources, tr);
  assert.ok(omit.size > 500, `only ${omit.size}`);
  const body = c.compactLocaleModule(tr, keys, omit).replace(/^import[^\n]*\n/, '').replace('export default translations;', 'return translations;');
  const shipped = new Function('I18N_KEYS', body)(keys);
  for (const key of Object.keys(tr)) assert.equal(shipped[key] ?? (omit.has(key) ? tr[key] : undefined), tr[key], key);
  // Only Turkish is left out; the other languages keep their whole tables.
  assert.match(fs.readFileSync(path.join(__dirname, 'i18n-compact.js'), 'utf8'), /\/\[\\\\\/\]tr\\\.ts\$\/\.test\(file\) \? givenByCalls/);
});

test('i18n compaction negative controls: a non-string value or code outside the table is refused', () => {
  const c = require('./i18n-compact.js');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'i18n-compact-'));
  try {
    const head = 'const translations: Record<string, string> = {\n';
    fs.writeFileSync(path.join(dir, 'bad.ts'), `${head}  "a": 1,\n};\nexport default translations;\n`);
    assert.throws(() => c.readTable(path.join(dir, 'bad.ts')), /not a string/);
    fs.writeFileSync(path.join(dir, 'code.ts'), `import x from './x';\n${head}  "a": "A",\n};\nexport default translations;\nexport const y = 1;\n`);
    assert.throws(() => c.readTable(path.join(dir, 'code.ts')), /unexpected code/);
    fs.writeFileSync(path.join(dir, 'ok.ts'), `// header comment\n${head}  // section\n  "a": "A",\n};\nexport default translations;\n`);
    assert.deepEqual({ ...c.readTable(path.join(dir, 'ok.ts')) }, { a: 'A' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('tenant-isolation inventory: every community/channel-scoped route has a recognised check or a reviewed reason', async () => {
  const { inventory } = await import('./tenant-isolation-inventory.mjs');
  const rows = inventory();
  const missing = rows.filter((r) => r.checks.length === 0 && !r.reviewed).map((r) => `${r.file} ${r.method} ${r.route}`);
  assert.deepEqual(missing, []);
  // The inventory must actually see the routes (guards against a parser that silently matches nothing).
  assert.ok(rows.length >= 100, `only ${rows.length} scoped routes found`);
  assert.ok(rows.some((r) => r.file === 'serverEvents.ts' && r.route === '/:sid/events/:eid/ics' && r.checks.includes('Members.findOne')));
});

test('tenant-isolation inventory: community routes behind a scoped mount carry a recognised check or a reviewed reason', async () => {
  const { mountScopedInventory } = await import('./tenant-isolation-inventory.mjs');
  const rows = mountScopedInventory();
  const missing = rows.filter((r) => r.checks.length === 0 && !r.reviewed).map((r) => `${r.file} ${r.method} ${r.path}`);
  assert.deepEqual(missing, []);
  assert.ok(rows.length >= 50, `only ${rows.length} mount-scoped routes found`);
  assert.ok(rows.some((r) => r.file === 'moderation.ts' && r.method === 'PUT' && r.path === '/servers/:serverId/reports/:reportId' && r.checks.includes('canModerateReport')));
  assert.ok(rows.some((r) => r.file === 'moderation.ts' && r.method === 'GET' && r.path === '/servers/:serverId/reports' && r.checks.includes('canModerateReport')));
  assert.ok(rows.some((r) => r.file === 'soundboard.ts' && r.method === 'PATCH' && r.path === '/servers/:sid/soundboard/:soundId'));
  assert.ok(rows.some((r) => r.file === 'channelPerms/overrides.ts' && r.method === 'PUT' && r.path === '/servers/:sid/channels/:cid/permissions/:roleId'));
  assert.ok(rows.some((r) => r.file === 'automod.ts' && r.method === 'PATCH' && r.checks.includes('checkMod')));
  assert.ok(rows.some((r) => r.file === 'servers/og-image.ts' && r.path === '/servers/:sid/og-image' && r.reviewed));
  // A route whose own path names the community id belongs to inventory(), not to the mount-scoped list.
  assert.ok(!rows.some((r) => r.route === '/:sid/events/:eid/ics'));
});

test('tenant-isolation inventory: resource-scoped routes outside a community mount resolve through a check or a reviewed reason', async () => {
  const { resourceScopedInventory } = await import('./tenant-isolation-inventory.mjs');
  const rows = resourceScopedInventory();
  const missing = rows.filter((r) => r.checks.length === 0 && !r.reviewed).map((r) => `${r.file} ${r.method} ${r.route}`);
  assert.deepEqual(missing, []);
  assert.ok(rows.length >= 15, `only ${rows.length} resource-scoped routes found`);
  assert.ok(rows.some((r) => r.file === 'threads.ts' && r.method === 'GET' && r.route === '/:threadId' && r.checks.includes('canReadThread')));
  assert.ok(rows.some((r) => r.file === 'polls.ts' && r.method === 'POST' && r.route === '/:pid/vote' && r.checks.includes('canSeePoll')));
  assert.ok(rows.some((r) => r.file === 'messages.ts' && r.method === 'DELETE' && r.route === '/:id' && r.checks.includes('deleteChannelMessage')));
  assert.ok(rows.some((r) => r.file === 'voicemsg.ts' && r.method === 'GET' && r.route === '/:vmId' && r.checks.includes('authorizeVoiceRead')));
  assert.ok(rows.some((r) => r.file === 'podcast.ts' && r.route === '/embed/:episodeId' && r.reviewed));
  // A DM upload route takes a user id, not a community resource id.
  assert.ok(!rows.some((r) => r.file === 'voicemsg.ts' && r.route.startsWith('/dm/')));
});

test('tenant-isolation inventory negative control: an unguarded route behind a community mount or nested router is reported', async () => {
  const { mountScopedInventory } = await import('./tenant-isolation-inventory.mjs');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mount-inv-'));
  const routes = path.join(dir, 'routes');
  fs.mkdirSync(routes, { recursive: true });
  const setupFile = path.join(dir, 'setupRoutes.ts');
  fs.writeFileSync(setupFile, [
    "import widgetRouter from './routes/widgets';",
    "import subRouter from './routes/sub';",
    "mountApi('/servers/:sid/widgets', widgetRouter);",
    "mountApi('/plain', subRouter);",
  ].join('\n'));
  fs.writeFileSync(path.join(routes, 'widgets.ts'), [
    "import subRouter from './sub';",
    "router.get('/', async (_req, res) => res.json({}));",
    "router.get('/:wid', async (_req, res) => { await Members.findOne(uid, sid); res.json({}); });",
    "router.use('/:sid/extra', subRouter);",
  ].join('\n'));
  fs.writeFileSync(path.join(routes, 'sub.ts'), [
    "router.delete('/:x', async (_req, res) => res.json({}));",
    "router.post('/:x/safe', async (_req, res) => { await hasPermission(perms, flag); res.json({}); });",
  ].join('\n'));
  try {
    const rows = mountScopedInventory(setupFile, routes, new Set());
    assert.deepEqual(rows.map((r) => [r.path, r.checks.length === 0 && !r.reviewed]), [
      ['/servers/:sid/widgets/:sid/extra/:x', true],
      ['/servers/:sid/widgets/:sid/extra/:x/safe', false],
      ['/servers/:sid/widgets', true],
      ['/servers/:sid/widgets/:wid', false],
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('tenant-isolation inventory: routes taking a community/channel id from the body or query have a check or a reviewed reason', async () => {
  const { bodyQueryInventory } = await import('./tenant-isolation-inventory.mjs');
  const rows = bodyQueryInventory();
  assert.deepEqual(rows.filter((r) => r.checks.length === 0 && !r.reviewed).map((r) => `${r.file} ${r.method} ${r.route}`), []);
  assert.ok(rows.length >= 15, `only ${rows.length} body/query routes found`);
  assert.ok(rows.some((r) => r.file === 'voicemsg.ts' && r.method === 'POST' && r.route === '/'), 'voice-message upload (body channelId) must be inventoried');
});

test('tenant-isolation inventory: every socket event reading a community/channel id has a recognised gate or a reviewed reason', async () => {
  const { socketInventory } = await import('./tenant-isolation-inventory.mjs');
  const rows = socketInventory();
  const open = rows.filter((r) => r.checks.length === 0 && !r.reviewed).map((r) => `${r.file} ${r.event}`);
  assert.deepEqual(open, []);
  assert.ok(rows.length >= 90, `only ${rows.length} socket events found`);
  assert.ok(rows.some((r) => r.event === 'world:move' && r.checks.includes('socket.rooms.has')), 'events registered through a wrapper');
  // Commented-out code must not be inventoried: the historical client-relayed channel:deleted exists only in a comment.
  assert.ok(!rows.some((r) => r.event === 'channel:deleted'));
});

test('socket inventory negative control: an event behind a wrapper without a gate is reported', async () => {
  const { socketInventory } = await import('./tenant-isolation-inventory.mjs');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'socket-inv-'));
  const file = path.join(dir, 'wrapped.ts');
  fs.writeFileSync(file, [
    '  const onOpen = (event: string, fn: (channelId: string) => void): void => {',
    '    socket.on(event, ({ channelId }) => fn(channelId));',
    '  };',
    '  function onGated<T>(event: string, fn: (d: T) => void): void {',
    '    socket.on(event, (d) => { if (socket.rooms.has(`voice:${d.channelId}`)) fn(d); });',
    '  }',
    "  onOpen('secret:read', (channelId) => read(channelId));",
    "  onGated<{ channelId: string }>('safe:read', (d) => read(d.channelId));",
  ].join('\n'));
  try {
    assert.deepEqual(socketInventory([file]).map((r) => [r.event, r.checks.length > 0]), [['secret:read', false], ['safe:read', true]]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('tenant-isolation inventory: every room a socket can join is evicted on membership revocation or not community-owned', async () => {
  const { roomJoinInventory, evictedRoomPrefixes } = await import('./tenant-isolation-inventory.mjs');
  const rows = roomJoinInventory();
  assert.deepEqual(rows.filter((r) => r.status === 'OPEN' || r.status === 'UNRESOLVED').map((r) => `${r.file} ${r.arg}`), []);
  assert.ok(rows.length >= 20, `only ${rows.length} join sites found`);
  const evicted = evictedRoomPrefixes();
  for (const p of ['server', 'thread', 'channel', 'voice', 'stage', 'canvas', 'draw', 'video-grid', 'watch', 'wt', 'world']) assert.ok(evicted.has(p), `${p} must be evicted`);
  // Helper-built, const-built and socketsJoin rooms are resolved, not skipped.
  assert.ok(rows.some((r) => r.file === 'socket/handlers/activities/draw-together.ts' && r.prefix === 'draw'));
  assert.ok(rows.some((r) => r.file === 'socket/handlers/canvas.ts' && r.prefix === 'canvas'));
  assert.ok(rows.some((r) => r.file === 'routes/groupDm.ts' && r.prefix === 'gdm'));
  assert.ok(rows.some((r) => r.file === 'socket/index.ts' && r.prefix === 'session'), 'a helper from another file');
});

test('room-join inventory negative controls: a new community room, an unresolvable join and a dropped eviction prefix are reported', async () => {
  const { roomJoinInventory, evictedRoomPrefixes } = await import('./tenant-isolation-inventory.mjs');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'room-inv-'));
  const file = path.join(dir, 'newroom.ts');
  fs.writeFileSync(file, [
    "socket.join(`secret-feed:${channelId}`);",
    "import { hidden as far } from './far';",
    'socket.join(someRoomVariable);',
    'socket.join(far(channelId));',
    "path.join(UPLOAD_DIR, 'x'); ['a'].join(',');",
    "socket.join(`wt:${channelId}`);",
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'far.ts'), 'export const hidden = (id: string): string => `far-feed:${id}`;');
  try {
    const full = evictedRoomPrefixes();
    assert.deepEqual(roomJoinInventory([file], full).map((r) => [r.prefix, r.status]),
      [['secret-feed', 'OPEN'], [null, 'UNRESOLVED'], ['far-feed', 'OPEN'], ['wt', 'evicted']]);
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'lib', 'liveMembership.ts'), 'utf8').replace(", 'wt'", '');
    assert.equal(roomJoinInventory([file], evictedRoomPrefixes(src))[3].status, 'OPEN');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('tenant-isolation inventory negative control: an unguarded scoped route is reported', async () => {
  const { inventory } = await import('./tenant-isolation-inventory.mjs');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'tenant-inv-'));
  const file = path.join(dir, 'leaky.ts');
  fs.writeFileSync(file, [
    "router.get('/:sid/secrets', authMiddleware, async (req, res) => { res.json(await Secrets.all(req.params.sid)); });",
    "router.get('/:sid/ok', authMiddleware, async (req, res) => { const m = await Members.findOne({}); res.json(m); });",
    "router.get('/public', async (_req, res) => res.json({}));",
  ].join('\n'));
  try {
    const rows = inventory([file]);
    assert.deepEqual(rows.map((r) => [r.route, r.checks.length]), [['/:sid/secrets', 0], ['/:sid/ok', 1]]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('wasm-unsafe-eval exists only in the two worker policies, never in a document policy', () => {
  const root = path.resolve(__dirname, '..');
  const worker = fs.readFileSync(path.join(root, 'server/app/transcriptionWorkerCsp.ts'), 'utf8');
  const e2ee = fs.readFileSync(path.join(root, 'server/app/e2eeWorkerCsp.ts'), 'utf8');
  const mobile = fs.readFileSync(path.join(root, 'mobile/index.template.html'), 'utf8');
  assert.match(worker, /script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'/);
  assert.match(worker, /TRANSCRIPTION_WORKER_FILE = 'transcription-worker\.js'/);
  // The encrypted-conversations worker (owner's approval, 2026-12-30): the same policy, for its one file.
  assert.match(e2ee, /script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'/);
  assert.match(e2ee, /E2EE_WORKER_FILE = 'e2ee-worker\.js'/);
  assert.doesNotMatch(mobile, /wasm-unsafe-eval/);
  // No other source of the server or the clients names it.
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'dist', 'coverage', 'vendor', 'target', '.git'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|js|mjs|html|svelte|json)$/.test(entry.name) && !/\.test\.|tests?\//.test(full) && fs.readFileSync(full, 'utf8').includes('wasm-unsafe-eval')) found.push(path.relative(root, full));
    }
  };
  for (const dir of ['server', 'client', 'mobile', 'electron']) if (fs.existsSync(path.join(root, dir))) walk(path.join(root, dir));
  assert.deepEqual(found.sort(), ['server/app/e2eeWorkerCsp.ts', 'server/app/transcriptionWorkerCsp.ts']);
});

test('rollback classification contains no unresolved KNOWN_DEBT and distinguishes expected dependencies', () => {
  const root = path.resolve(__dirname, '..');
  const classification = JSON.parse(fs.readFileSync(path.join(root, 'server/db/migrations_pg/rollback-classification.json'), 'utf8'));
  const entries = Object.entries(classification).filter(([key]) => !key.startsWith('$')).map(([, value]) => value);
  assert.equal(entries.filter((value) => value.classification === 'KNOWN_DEBT').length, 0);
  assert.ok(entries.some((value) => value.classification === 'EXPECTED_DEPENDENCY'));

  // ── SAYIM DEĞİL, ÇIRÇIR (RATCHET) ─────────────────────────────────────────
  // Burada `EXPECTED_IRREVERSIBLE === 2` SABİTLENMİŞTİ. Allowlist'in kendi
  // kuralı ise "düzeltilen bir migration listeden ÇIKARILMALI"dır; yani sayı
  // DÜŞTÜĞÜNDE bu sabit kırılıyor ve iyileşme bir hata gibi görünüyordu.
  // (Ölçüm izolasyonu düzeltilince `009_drop_ap_private_key_plaintext`
  // gerçekten kayıpsız hâle geldi ve listeden çıktı.) Doğru sözleşme: sayı
  // ARTMAZ ve her sınıflandırma geçerli kümeden gelir.
  const VALID = new Set([
    'EXPECTED_IRREVERSIBLE', 'EXPECTED_DEPENDENCY', 'EXPECTED_SHARED_OBJECTS', 'KNOWN_DEBT',
  ]);
  for (const value of entries) assert.ok(VALID.has(value.classification), `geçersiz sınıf: ${value.classification}`);
  assert.ok(entries.filter((value) => value.classification === 'EXPECTED_IRREVERSIBLE').length <= 2);

  // `EXPECTED_SHARED_OBJECTS` ilan edilen artık nesneleri BELGELEMEK zorundadır;
  // aksi hâlde sınıf, tamlık denetimini sessizce kapatan bir kaçış yolu olurdu.
  for (const value of entries) {
    if (value.classification !== 'EXPECTED_SHARED_OBJECTS') continue;
    assert.ok(Array.isArray(value.expectedLeftovers) && value.expectedLeftovers.length > 0);
  }
});

test('release packager binds stickers to the canonical dedicated reference manifest', () => {
  const root = path.resolve(__dirname, '..');
  const packager = fs.readFileSync(path.join(root, 'scripts/package-release.js'), 'utf8');
  const reference = path.join(root, 'STICKER_REFERENCE.sha256');
  assert.ok(fs.existsSync(reference));
  const lines = fs.readFileSync(reference, 'utf8').split(/\r?\n/).filter((line) => !line.startsWith('#') && line.includes('  server/uploads/stickers/'));
  assert.equal(lines.length, 242);
  assert.match(packager, /path\.join\(SOURCE_ROOT, 'STICKER_REFERENCE\.sha256'\)/);
  assert.doesNotMatch(packager, /CHATGPT_CURRENT_SOURCE_SHA256/);
  const verified = verifyStickerReference(root, reference, 242);
  assert.equal(verified.files, 242);
  assert.equal(verified.mismatched, 0);
});

test('release packager preserves COVERAGE_DEBT.json while excluding generated coverage output', () => {
  const { isExcluded } = require('./package-release');
  assert.equal(isExcluded('server/COVERAGE_DEBT.json', false), false);
  assert.equal(isExcluded('server/coverage/lcov.info', false), true);
  assert.equal(isExcluded('coverage-final.json', false), true);
});

test('release packager fail-closes if hardening-critical runtime contracts are absent', () => {
  const root = path.resolve(__dirname, '..');
  const packager = fs.readFileSync(path.join(root, 'scripts/package-release.js'), 'utf8');
  for (const relative of [
    'server/COVERAGE_DEBT.json',
    'server/runtime.ts',
    'server/lib/runtimeSecrets.ts',
    'server/lib/vault.ts',
    'server/lib/version.ts',
    'server/generated/openapi.json',
  ]) {
    assert.ok(fs.existsSync(path.join(root, relative)), `${relative} must exist in source`);
    assert.ok(packager.includes(`'${relative}'`), `${relative} must be required by release packager`);
  }
});

test('client tests have one canonical Vitest toolchain with no nested Jest compatibility package', () => {
  const root = path.resolve(__dirname, '..');
  for (const relative of [
    'client/tests/package.json',
    'client/tests/babel.config.js',
    'client/tests/helpers/setup.ts',
    'client/tests/helpers/canvas-mock.ts',
    'client/vitest.config.ts',
  ]) {
    assert.equal(fs.existsSync(path.join(root, relative)), false, `${relative} must stay retired`);
  }
  const setup = fs.readFileSync(path.join(root, 'client', 'vitest.setup.ts'), 'utf8');
  const config = fs.readFileSync(path.join(root, 'client', 'vitest.config.mts'), 'utf8');
  const contributing = fs.readFileSync(path.join(root, 'CONTRIBUTING.md'), 'utf8');
  assert.doesNotMatch(setup, /globalThis[^\n]*\.jest\s*=|\bjest\s*:\s*\{/);
  assert.match(config, /include:\s*\[[^\]]*tests\/\*\*\/\*\.test\.ts/);
  assert.match(contributing, /tek canonical koşucusu Vitest/);
});

test('discord compatibility shim is a first-class workspace package backed by the canonical Bot SDK', () => {
  const root = path.resolve(__dirname, '..');
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lockfile = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const botPackage = JSON.parse(fs.readFileSync(path.join(root, 'bot-sdk/package.json'), 'utf8'));
  const shimPackage = JSON.parse(fs.readFileSync(path.join(root, 'discord-shim/package.json'), 'utf8'));
  const shimSource = fs.readFileSync(path.join(root, 'discord-shim/src/index.ts'), 'utf8');
  const shimTsconfig = JSON.parse(fs.readFileSync(path.join(root, 'discord-shim/tsconfig.json'), 'utf8'));

  assert.ok(packageJson.workspaces.includes('bot-sdk'));
  assert.ok(packageJson.workspaces.includes('discord-shim'));
  assert.match(packageJson.scripts['typecheck:discord-shim'], /discord-shim\/tsconfig\.json/);
  assert.match(packageJson.scripts.typecheck, /typecheck:discord-shim/);
  assert.equal(shimPackage.main, 'dist/index.js');
  assert.equal(shimPackage.types, 'dist/index.d.ts');
  assert.equal(botPackage.name, 'bridge-bot-sdk');
  assert.equal(botPackage.version, packageJson.version);
  assert.equal(shimPackage.dependencies['bridge-bot-sdk'], botPackage.version);
  assert.equal(lockfile.packages['discord-shim'].dependencies['bridge-bot-sdk'], botPackage.version);
  assert.equal(lockfile.packages['node_modules/bridge-bot-sdk'].resolved, 'bot-sdk');
  assert.equal(lockfile.packages['node_modules/bridge-bot-sdk'].link, true);
  assert.equal(lockfile.packages['node_modules/bridge-discord-shim'].resolved, 'discord-shim');
  assert.equal(lockfile.packages['node_modules/bridge-discord-shim'].link, true);
  assert.equal(shimTsconfig.compilerOptions.outDir, 'dist');
  assert.equal(shimTsconfig.compilerOptions.declaration, true);
  assert.match(shimSource, /require\('bridge-bot-sdk'\)/);
  assert.doesNotMatch(shimSource, /require\(['"]\.\.\/bot-sdk\//);
});

test('production server dependencies are explicitly audited and Docker smoke-loads reachable route owners', () => {
  const root = path.resolve(__dirname, '..');
  const serverPkg = JSON.parse(fs.readFileSync(path.join(root, 'server', 'package.json'), 'utf8'));
  assert.equal(serverPkg.scripts?.['check:prod-deps'], 'node scripts/check-production-deps.cjs');
  assert.equal(serverPkg.dependencies?.['express-rate-limit'], '^8.5.2');
  assert.equal(serverPkg.dependencies?.['@xmldom/xmldom'], '^0.8.15');
  assert.equal(serverPkg.dependencies?.['form-data'], undefined, 'native Node FormData must replace legacy form-data package');
  const voice = fs.readFileSync(path.join(root, 'server', 'routes', 'voicemsg.ts'), 'utf8');
  assert.doesNotMatch(voice, /from ['"]form-data['"]/);
  assert.match(voice, /new FormData\(\)/);
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'quality-gate.yml'), 'utf8');
  assert.match(workflow, /Server production dependency contract/);
  assert.match(workflow, /Production image import smoke/);
  assert.match(workflow, /dist\/routes\/channelPerms\/helpers\.js/);
});

test('production API docs use the validated generated OpenAPI snapshot rather than optional swagger-jsdoc', () => {
  const root = path.resolve(__dirname, '..');
  const swagger = fs.readFileSync(path.join(root, 'server', 'lib', 'swagger.ts'), 'utf8');
  assert.match(swagger, /generated\/openapi\.json/);
  assert.doesNotMatch(swagger, /tryRequire<[^>]*>\(['"]swagger-jsdoc['"]\)/);
  const spec = JSON.parse(fs.readFileSync(path.join(root, 'server', 'generated', 'openapi.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(spec.openapi, '3.1.0');
  assert.equal(spec.info.version, pkg.version);
  assert.ok(Object.keys(spec.paths || {}).length > 0);
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /generate-openapi-runtime\.js/);
});

test('release source contains no excluded admin reference route, and the generated Capacitor www build can never be packaged', () => {
  const root = path.resolve(__dirname, '..');
  assert.equal(fs.existsSync(path.join(root, 'server', 'routes', 'admin-ipban-routes.ts')), false);
  assert.equal(fs.existsSync(path.join(root, 'mobile', 'index.template.html')), true);
  const setup = fs.readFileSync(path.join(root, 'mobile', 'scripts', 'setup.js'), 'utf8');
  assert.match(setup, /fs\.rmSync\(DEST, \{ recursive: true, force: true \}\)/);
  assert.match(setup, /index\.template\.html/);

  // ── OLCULEN KUSUR ────────────────────────────────────────────────────────
  // Bu sozlesme eskiden `mobile/www` DIZININ DISKTE OLMADIGINI dogruluyordu.
  // Iki ayri sorun uretiyordu:
  //
  //  1. YANLIS SEY OLCULUYORDU. Asil kural "www paketlenmemeli"dir; diskte
  //     bulunmamasi bunun zayif bir vekiliydi. Paketleyicinin dislama listesi
  //     `mobile/www` icermiyordu — yani www diskte varken paketleme yapilsaydi,
  //     istemcinin URETILMIS bir kopyasi surume GIRERDI. Dahasi
  //     `mobile/scripts/setup.js`, `BRIDGE_API_URL` ayarliysa kopyalanan JS
  //     icindeki host adreslerini YENIDEN YAZAR; bu da ozel bir API host'unun
  //     surum arsivine gomulmesi demekti.
  //
  //  2. KALITE KAPISINI KENDI KENDINE BOZUYORDU. `scripts/quality-gate.sh`
  //     once `mobile-build` adimini calistirip `mobile/www`yi URETIYOR, hemen
  //     ardindan bu testi kosuyordu; dolayisiyla kapi yerelde her zaman
  //     kaliyordu.
  //
  // Artik GERCEK sozlesme olculuyor: dizin ister olsun ister olmasin,
  // paketleyici onu DISLAMAK ZORUNDA ve depoya girmemesi icin git-ignore
  // edilmis olmali.
  const packager = fs.readFileSync(path.join(root, 'scripts', 'package-release.js'), 'utf8');
  assert.match(packager, /'mobile\/www'/,
    'package-release.js must list mobile/www in EXCLUDED_RELATIVE_PATHS');

  const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  assert.ok(
    gitignore.split(/\r?\n/).some((line) => line.trim() === 'mobile/www/' || line.trim() === 'mobile/www'),
    '.gitignore must keep the generated Capacitor web root out of the repository',
  );

  // Dislama kuralinin GERCEKTEN etkin oldugunu davranissal olarak dogrula:
  // listede adinin gecmesi yetmez, filtre onu ELEMELIDIR.
  const { isExcluded } = require('./package-release.js');
  assert.equal(isExcluded('mobile/www', true), true);
  assert.equal(isExcluded('mobile/www/index.html', false), true);
  assert.equal(isExcluded('mobile/www/js/core/api.js', false), true);
  // ...ve komsu gercek kaynak dosyalar ELENMEMELIDIR.
  assert.equal(isExcluded('mobile/index.template.html', false), false);
  assert.equal(isExcluded('mobile/capacitor.config.ts', false), false);
});

test('generated native build outputs (desktop release dir, Capacitor platform projects) are never packaged, committed or sent to Docker', () => {
  // Final21 Faz 19 (19-31), measured with the packager's own walk: after one desktop build the
  // archive would have carried electron-builder's output (78 files / ~490 MB: unsigned
  // `Bridge.exe`, `win-unpacked/`, the installer); after the documented `mobile:init` it would
  // have carried the root `android/` + `ios/` projects (176 files, incl. `js/bridge-config.js`
  // with the builder's API host).
  const root = path.resolve(__dirname, '..');
  const { isExcluded } = require('./package-release.js');
  // Bound to electron-builder's OWN configuration: moving its output directory must move this rule.
  const electronPkg = JSON.parse(fs.readFileSync(path.join(root, 'electron', 'package.json'), 'utf8'));
  const desktopOutput = `electron/${electronPkg.build.directories.output}`;
  assert.equal(isExcluded(desktopOutput, true), true, desktopOutput);
  assert.equal(isExcluded(`${desktopOutput}/Bridge Setup 1.125.0.exe`, false), true);
  assert.equal(isExcluded(`${desktopOutput}/win-unpacked/Bridge.exe`, false), true);
  // Capacitor creates platform projects next to the ROOT config (`capacitor.config.js`).
  assert.ok(fs.existsSync(path.join(root, 'capacitor.config.js')), 'root Capacitor config');
  for (const platform of ['android', 'ios']) {
    assert.equal(isExcluded(platform, true), true, platform);
    assert.equal(isExcluded(`${platform}/app/src/main/assets/public/js/bridge-config.js`, false), true);
  }
  // Curated native SOURCES stay in the release.
  for (const kept of [
    'mobile/android/app/build.gradle',
    'mobile/ios/App/App/Info.plist',
    'electron/assets/installer.nsh',
    'electron/package.json',
    'electron/updater.ts',
  ]) assert.equal(isExcluded(kept, false), false, kept);

  const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/).map((line) => line.trim());
  for (const line of [`${desktopOutput}/`, '/android/', '/ios/']) assert.ok(gitignore.includes(line), `.gitignore: ${line}`);
  const dockerignore = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8').split(/\r?\n/).map((line) => line.trim());
  for (const line of [desktopOutput, 'android', 'ios']) assert.ok(dockerignore.includes(line), `.dockerignore: ${line}`);
});

test('coverage exceptions are explicit ratcheted policy instead of being presented as universal 90 percent', () => {
  const root = path.resolve(__dirname, '..');
  const debt = JSON.parse(fs.readFileSync(path.join(root, 'server', 'COVERAGE_DEBT.json'), 'utf8'));
  assert.equal(debt.globalFloor.lines, 90);
  const exceptions = Object.values(debt.exceptions || {});
  assert.ok(exceptions.length > 0);
  assert.ok(exceptions.some((x) => x.belowGlobal === true));
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /COVERAGE_DEBT\.json/);
});

// ════════════════════════════════════════════════════════════════════════════
// YENIDEN URETILEBILIR PAKETLEME
// ════════════════════════════════════════════════════════════════════════════
// OLCULEN KUSUR: paketleyici `bsdtar`/`zip`e devrediyordu; ikisi de ZIP
// girdilerine DOSYA DEGISTIRME ZAMANINI yazar ve girdileri dizin gezinme
// sirasina gore dizer. Ayni kaynak iki kez paketlendiginde FARKLI baytlar
// olusuyordu (Final19'da olculdu: df53bfeb... ve c338156b...). Sonuc: iki
// taraf ayni kaynaktan ayni artefakti uretip SHA karsilastiramiyordu.
//
// Bu sozlesme "cikartilan icerik ayni" ile YETINMEZ — ZIP BAYTLARININ ayni
// olmasini sart kosar. Aksi halde surum artefakti bagimsiz olarak
// dogrulanamaz.
test('identical source produces byte-identical archives', (t) => {
  const { writeDeterministicZip } = require('./deterministic-zip');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-det-zip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Iki AYRI agac, ayni icerik — ama farkli mtime'lar (gercek paketlemede
  // `copyReleaseTree` her kosumda yeni mtime uretir; kusurun kaynagi buydu).
  for (const name of ['a', 'b']) {
    const tree = path.join(root, name, 'Bridge-main-reviewed');
    fs.mkdirSync(path.join(tree, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(tree, 'one.txt'), 'hello release');
    fs.writeFileSync(path.join(tree, 'nested', 'two.txt'), 'second file payload');
    fs.writeFileSync(path.join(tree, 'nested', 'empty.txt'), '');
  }
  // `b` agacinin zaman damgalarini bilerek KAYDIR: normalize edilmezse
  // ciktilar ayrisir.
  const shifted = new Date('2001-02-03T04:05:06Z');
  for (const rel of ['one.txt', 'nested/two.txt', 'nested/empty.txt']) {
    fs.utimesSync(path.join(root, 'b', 'Bridge-main-reviewed', rel), shifted, shifted);
  }

  const zipA = path.join(root, 'a.zip');
  const zipB = path.join(root, 'b.zip');
  writeDeterministicZip(path.join(root, 'a'), 'Bridge-main-reviewed', zipA);
  writeDeterministicZip(path.join(root, 'b'), 'Bridge-main-reviewed', zipB);

  const bytesA = fs.readFileSync(zipA);
  const bytesB = fs.readFileSync(zipB);
  assert.equal(bytesA.length, bytesB.length, 'archive sizes must match');
  assert.ok(bytesA.equals(bytesB),
    'identical source with different mtimes must still produce identical archive bytes');
});

// Bir link olusturur: once dosya symlink'i, olmazsa dizin JUNCTION'i. Windows'ta dosya
// symlink'i yonetici/gelistirici modu ister; junction istemez ve Windows'taki gercekci
// link turudur. Node ikisini de `isSymbolicLink()` olarak bildirir. Final21 Faz 19'a kadar
// bu test Windows'ta ATLANIYORDU (tek atlanan surum-butunlugu testi).
function makeLinkOrJunction(dir, name, targetDir) {
  const link = path.join(dir, name);
  try { fs.symlinkSync(targetDir, link, 'dir'); return link; } catch { /* yetki yok */ }
  try { fs.symlinkSync(targetDir, link, 'junction'); return link; } catch { /* desteklenmiyor */ }
  return null;
}

test('deterministic archive refuses symbolic links instead of following them', (t) => {
  const { writeDeterministicZip } = require('./deterministic-zip');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-det-zip-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tree = path.join(root, 'Bridge-main-reviewed');
  fs.mkdirSync(path.join(tree, 'real'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'real', 'real.txt'), 'payload');
  const link = makeLinkOrJunction(tree, 'link', path.join(tree, 'real'));
  if (!link) { t.skip('neither symlink nor junction can be created here'); return; }
  assert.throws(
    () => writeDeterministicZip(root, 'Bridge-main-reviewed', path.join(root, 'out.zip')),
    /symbolic link is not packable/);
});

test('release copy refuses a link that points OUTSIDE the source tree', (t) => {
  // Bir junction/symlink izlenseydi, deponun disindaki dosyalar (orn. kullanicinin ev
  // dizini) surum paketine girerdi. Kopyalama adimi linki izlemek yerine REDDETMELIDIR.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-copy-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'Bridge-main-reviewed');
  const outside = path.join(root, 'outside-private');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(source, 'README.md'), 'ok');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'must never be packaged');
  const link = makeLinkOrJunction(source, 'docs', outside);
  if (!link) { t.skip('neither symlink nor junction can be created here'); return; }
  const candidate = path.join(root, 'candidate');
  assert.throws(() => copyReleaseTree(source, candidate), /symbolic link: docs/);
  assert.equal(fs.existsSync(path.join(candidate, 'docs', 'secret.txt')), false);
});

test('federation evidence listeners use a distinct non-ephemeral TCP port block', () => {
  const source = fs.readFileSync(path.join(__dirname, 'federation-lab/run.mjs'), 'utf8');
  const captured = (regex, label) => {
    const match = source.match(regex);
    assert.ok(match, label + ' port declaration missing');
    return match.slice(1).map(Number);
  };
  const front = captured(/const PORTS = \{ a: (\d+), b: (\d+), x: (\d+) \};/, 'TLS fronts');
  const canary = captured(/const CANARY = \{ host: 'canary\.bridge\.test', port: (\d+) \};/, 'SSRF canary');
  const ai = captured(/const AI = \{ port: (\d+), key:/, 'AI mock');
  const embed = captured(/const EMBED = \{ port: (\d+), dim:/, 'embedding mock');
  const [base] = captured(/let port = (\d+);\s*for \(const k of \['a', 'b'\]\)/, 'PostgreSQL/Redis/app base');
  const all = [...front, ...canary, ...ai, ...embed,
    ...[0, 10].flatMap(offset => [base + offset + 1, base + offset + 2, base + offset + 3])];
  assert.equal(new Set(all).size, all.length, 'the lab must never bind the same TCP port twice');
  for (const port of all) {
    assert.ok(port >= 1024 && port < 32768,
      'lab port ' + port + ' is privileged or inside the default Linux ephemeral port range');
  }
  const docs = fs.readFileSync(path.join(__dirname, '../docs/P5_FEDERATION_AI_SELFHOSTING.md'), 'utf8');
  for (const [host, port] of [['a', front[0]], ['b', front[1]], ['evil', front[2]]]) {
    assert.ok(docs.includes('https://' + host + '.bridge.test:' + port),
      'P5 topology documentation must match the actual TLS frontend for ' + host);
  }
});


test('CI PostgreSQL healthchecks use the declared database principal', () => {
  const root = path.resolve(__dirname, '..');
  for (const file of ['.github/workflows/mobile-android.yml', '.github/workflows/quality-gate.yml']) {
    const lines = fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/);
    let db = null;
    let user = null;
    let verified = 0;
    for (const line of lines) {
      const dbMatch = line.match(/^\s+POSTGRES_DB:\s+([a-zA-Z_]\w*)\s*$/);
      if (dbMatch) db = dbMatch[1];
      const userMatch = line.match(/^\s+POSTGRES_USER:\s+([a-zA-Z_]\w*)\s*$/);
      if (userMatch) user = userMatch[1];
      if (!/^\s+--health-cmd\b/.test(line) || !/pg_isready/.test(line)) continue;
      assert.ok(user && db, file + ': healthcheck has no declared database principal');
      assert.equal(line.trim(), '--health-cmd "pg_isready -U ' + user + ' -d ' + db + '"',
        file + ': PostgreSQL healthcheck must use the service account, not root');
      verified++;
    }
    assert.ok(verified > 0, file + ': PostgreSQL readiness is not checked');
  }
});

test('component CSS copies: a repeated top-level item is kept only where it comes last, and nothing else changes', () => {
  const { topLevelItems, dedupe } = require('./css-dedupe.js');
  assert.deepEqual(topLevelItems('a{b:c}@media(x){d{e:"}"}}@charset "u";f{g:h}'), ['a{b:c}', '@media(x){d{e:"}"}}', '@charset "u";', 'f{g:h}']);
  const app = '@charset "utf-8";.x._a1{color:red}@media(max-width:5px){.x._a1{color:blue}}.y._b2{margin:0}';
  const chunk = '@charset "utf-8";.x._a1{color:red}.z._c3{padding:0}@media(max-width:5px){.x._a1{color:blue}}';
  const { sheets, removedBytes } = dedupe([app, chunk]);
  assert.equal(sheets[0], '@charset "utf-8";.y._b2{margin:0}');
  assert.equal(sheets[1], chunk);
  assert.equal(removedBytes, Buffer.byteLength('.x._a1{color:red}@media(max-width:5px){.x._a1{color:blue}}'));
  // Every distinct item survives exactly once, in the order of its last copy.
  const all = (list) => list.flatMap(topLevelItems).filter((i) => !/^@charset/.test(i));
  assert.deepEqual([...new Set(all([app, chunk]))].sort(), all(sheets).sort());
  // A similar but different rule is not a copy.
  assert.deepEqual(dedupe(['.x{a:b}', '.x{a:c}']).sheets, ['.x{a:b}', '.x{a:c}']);
  assert.throws(() => topLevelItems('a{b:c'), /unbalanced/);
  assert.throws(() => topLevelItems('a{b:"c}'), /unbalanced/);
  assert.match(fs.readFileSync(path.join(__dirname, 'build.js'), 'utf8'), /cssDedupe\.dedupe\(cssOut\.map/);
});
