import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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

test('file lock release never unlinks a successor lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-lock-'));
  const file = path.join(dir, 'ledger.json');
  withFileLockSync(file, () => {
    // Simulate a successor taking over the path while we held it:
    // our release must leave the successor's lock in place.
    fs.unlinkSync(`${file}.lock`);
    fs.writeFileSync(`${file}.lock`, 'successor-token');
  });
  assert.equal(fs.readFileSync(`${file}.lock`, 'utf8'), 'successor-token');
});

test('stale lock with a live owner pid is not stolen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-lock-'));
  const file = path.join(dir, 'ledger.json');
  fs.writeFileSync(`${file}.lock`, `${process.pid} ${Date.now() - 60000} token\n`);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.throws(
    () => withFileLockSync(file, () => 'ok',
      { timeoutMs: 100, staleMs: 30_000 }),
    /timed out waiting for file lock/);
  assert.equal(fs.existsSync(`${file}.lock`), true);
});

test('stale lock with a dead owner pid is stolen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-lock-'));
  const file = path.join(dir, 'ledger.json');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(`${file}.lock`, `${deadPid} ${Date.now() - 60000} token\n`);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.equal(withFileLockSync(file, () => 'ok',
    { timeoutMs: 1000, staleMs: 30_000 }), 'ok');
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
