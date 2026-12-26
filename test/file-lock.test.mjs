import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFileLockSync } from '../lib/file-lock.mjs';

test('file lock serializes callback and removes lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-lock-'));
  const file = path.join(dir, 'ledger.json');
  assert.equal(withFileLockSync(file, () => {
    assert.equal(fs.existsSync(`${file}.lock`), true);
    return 42;
  }), 42);
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test('file lock recovers stale lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-lock-'));
  const file = path.join(dir, 'ledger.json');
  fs.writeFileSync(`${file}.lock`, 'stale');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.equal(withFileLockSync(file, () => 'ok', { staleMs: 30_000 }), 'ok');
});
