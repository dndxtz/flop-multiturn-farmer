import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireNonceLock, withNonceLock } from '../lib/nonce-lock.mjs';

function tmpLock() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-nonce-'));
  return path.join(dir, 'nonce.lock');
}

test('nonce lock serializes concurrent holders', async () => {
  const lockPath = tmpLock();
  const order = [];
  const first = withNonceLock(async () => {
    order.push('a-in');
    await new Promise((r) => setTimeout(r, 60));
    order.push('a-out');
  }, { lockPath });
  const second = withNonceLock(async () => { order.push('b-in'); }, { lockPath });
  await Promise.all([first, second]);
  assert.deepEqual(order, ['a-in', 'a-out', 'b-in']);
  assert.equal(fs.existsSync(lockPath), false);
});

test('nonce lock times out fail-closed while held', async () => {
  const lockPath = tmpLock();
  const release = await acquireNonceLock({ lockPath });
  await assert.rejects(
    acquireNonceLock({ lockPath, timeoutMs: 120, pollMs: 20 }),
    /timed out waiting for account nonce lock/,
  );
  await release();
  const release2 = await acquireNonceLock({ lockPath, timeoutMs: 1000 });
  await release2();
});
