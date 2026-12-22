import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lab } from '../../medialab/lib/lab.mjs';

test('media failover uses the Redis room owner identity, including generation records', () => {
  let value = JSON.stringify({ n: 'mn-A', g: 'room-generation' });
  const lab = { cluster: {
    nodeNames: ['A', 'B'],
    redisCli(command, key) {
      assert.deepEqual([command, key], ['GET', 'bridge:sfu:room:room']);
      return value;
    },
  } };
  const owner = () => Lab.prototype.roomOwner.call(lab, 'room');
  assert.equal(owner(), 'mn-A');
  value = 'mn-B';
  assert.equal(owner(), 'mn-B');
  value = '';
  assert.equal(owner(), null);
  value = '{"n":"mn-A"}';
  assert.throws(owner, /unexpected SFU room generation/);
});
