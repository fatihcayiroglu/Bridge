const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const temp = require("./lib/temp");

test("sync and async cleanup preserves unrelated paths", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-temp-test-"));

  temp.track();

  t.after(() => {
    try {
      temp.cleanupSync();
    } finally {
      temp.track(false);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  const dir = temp.mkdirSync({ dir: root, prefix: "test-[x]-" });
  const sibling = dir.replace("test-[x]-", "test-x-");
  fs.mkdirSync(sibling);

  const f = temp.openSync({ dir: root, prefix: "file-" });
  fs.closeSync(f.fd);

  assert.deepEqual(temp.cleanupSync(), { files: 1, dirs: 1 });
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.existsSync(f.path), false);
  assert.equal(fs.existsSync(sibling), true);

  const asyncDir = await temp.mkdir({ dir: root, prefix: "async-" });
  const asyncFile = await temp.open({ dir: root, prefix: "async-file-" });
  fs.closeSync(asyncFile.fd);

  assert.deepEqual(await temp.cleanup(), { files: 1, dirs: 1 });
  assert.equal(fs.existsSync(asyncDir), false);
  assert.equal(fs.existsSync(asyncFile.path), false);
  assert.equal(fs.existsSync(sibling), true);
});
