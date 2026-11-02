'use strict';

// Exercise installed libraries with advisory inputs, without external SMTP or network requests.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nodemailer = require('nodemailer');
const addressparser = require('nodemailer/lib/addressparser');
const qs = require('qs');
const uri = require('fast-uri');
const { glob, globStream } = require('glob');
const { Minimatch } = require('minimatch');

const recipients = entries => entries.flatMap(entry => entry.group ? recipients(entry.group) : [entry.address]);

for (const [label, address, expected, envelope = expected] of [
  ['nested comment', 'Victim (x(y) <evil@evil.invalid>) <v@victim.invalid>', 'v@victim.invalid'],
  ['group comment', 'G: (a; <evil@evil.invalid>) <v@victim.invalid>;', 'v@victim.invalid'],
  ['quoted local part', '<"a@evil.invalid>"@good.invalid>', '"a@evil.invalid>"@good.invalid', '"a@evil.invalid "@good.invalid'],
  ['ordinary recipient', 'Recipient <v@victim.invalid>', 'v@victim.invalid'],
]) {
  test(`mail envelope retains the intended ${label} recipient`, async () => {
    // Parser identity and SMTP envelope normalization are separate contracts.
    // Mail composition already replaces angle brackets in the SMTP local part.
    assert.deepEqual(recipients(addressparser(address)), [expected]);
    const transport = nodemailer.createTransport({ name: 'fixture', version: '1', send(mail, done) {
      // Actual Nodemailer composition/envelope, no connection or message delivery.
      done(null, { envelope: mail.message.getEnvelope() });
    } });
    const result = await transport.sendMail({ from: 'bridge@example.invalid', to: address,
      subject: 'Security fixture', text: 'Synthetic envelope only' });
    assert.deepEqual(result.envelope.to, [envelope]);
  });
}

for (const encodeValuesOnly of [false, true]) {
  for (const [label, object] of [
    ['shadowed toString', { toString: 'not callable' }],
    ['null prototype', Object.assign(Object.create(null), { value: 'fixture' })],
  ]) {
    test(`comma query serialization handles ${label}, encodeValuesOnly=${encodeValuesOnly}`, () => {
      const output = qs.stringify({ values: [object] }, { arrayFormat: 'comma', encodeValuesOnly });
      assert.equal(typeof output, 'string');
      assert.ok(output.length > 0 && output.length < 1024);
      assert.equal(qs.stringify({ values: ['one', 'two'] }, { arrayFormat: 'comma', encodeValuesOnly }),
        encodeValuesOnly ? 'values=one,two' : 'values=one%2Ctwo');
    });
  }
}

test('minimatch keeps bounded compiled output and ordinary filename matching compatible', () => {
  const pattern = 'a/' + '**/../'.repeat(8) + 'z';
  const compiled = new Minimatch(pattern, { optimizationLevel: 2 });
  assert.ok(compiled.globParts.length <= pattern.length, 'globparts amplified beyond the input length');
  const ordinary = new Minimatch('assets/**/*.png');
  assert.equal(ordinary.match('assets/icons/avatar.png'), true);
  assert.equal(ordinary.match('private/avatar.txt'), false);
});

for (const encoded of ['%6Aavascript:alert(1)', '%u006Aavascript:alert(1)']) {
  test('URI parsing refuses percent-encoded scheme activation: ' + encoded.split(':')[0], () => {
    const parsed = uri.parse(encoded);
    assert.notEqual(parsed.scheme, 'javascript');
    assert.ok(parsed.error);
    assert.equal(uri.parse('https://example.invalid/path').host, 'example.invalid');
  });
}

test('URI parsing refuses ambiguous or whitespace-smuggled hosts', () => {
  for (const value of ['http://a@b@evil.invalid/', 'http://local\thost.invalid/']) {
    assert.ok(uri.parse(value).error, 'Ambiguous authority was silently canonicalized');
  }
  assert.equal(uri.equal('https://EXAMPLE.invalid/', 'https://example.invalid/'), true);
});

async function drainReads(state) {
  const deadline = Date.now() + 6000;
  let stable = 0; let last = -1;
  while (stable < 2) {
    await new Promise(resolve => setImmediate(resolve));
    stable = state.active === 0 && state.reads === last ? stable + 1 : 0;
    last = state.reads;
    if (Date.now() > deadline) throw new Error('Owned filesystem reads did not drain');
  }
}

for (const kind of ['promise', 'stream']) {
  test(`glob ${kind} stops filesystem traversal after cancellation`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-glob-cancel-'));
    const controller = new AbortController(); const reason = new Error('fixture cancellation');
    const state = { reads: 0, active: 0 };
    const observedFs = { ...fs, readdir(directory, options, done) {
      state.reads++; state.active++;
      if (state.reads === 1) controller.abort(reason);
      fs.readdir(directory, options, (...args) => {
        try { done(...args); } finally { state.active--; }
      });
    } };
    try {
      const makeTree = (parent, depth) => {
        fs.writeFileSync(path.join(parent, 'fixture.txt'), 'fixture');
        if (!depth) return;
        for (let i = 0; i < 3; i++) {
          const child = path.join(parent, `child-${i}`); fs.mkdirSync(child); makeTree(child, depth - 1);
        }
      };
      makeTree(root, 3);
      const live = await glob('**/*.txt', { cwd: root });
      assert.equal(live.length, 40); // Real traversal positive control.
      const options = { cwd: root, signal: controller.signal, fs: observedFs };
      const pending = kind === 'promise' ? glob('**/*.txt', options) : new Promise((resolve, reject) => {
        const stream = globStream('**/*.txt', options);
        stream.on('error', reject); stream.on('end', resolve); stream.resume();
      });
      await assert.rejects(pending, error => error === reason);
      const atRejection = state.reads;
      assert.ok(atRejection >= 1);
      await drainReads(state);
      assert.equal(state.reads, atRejection, 'filesystem traversal continued after rejection');
    } finally {
      await drainReads(state);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
