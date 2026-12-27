// Regression test for audit M7: the low_balance wait in
// claim_async.mjs must respect --max-duration-sec.
//
// Runs the real claim script against a local stub faucet/reader
// with a throwaway identity and state file. No network beyond
// 127.0.0.1, no claim POST may be sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TESTNET_GENESIS_HASH } from '../lib/common.mjs';

const claimScript = fileURLToPath(new URL('../claim_async.mjs', import.meta.url));

test('audit M7: low_balance wait stops at --max-duration-sec, no POST', async () => {
  const posts = [];
  const server = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST') {
      posts.push(req.url);
      return send(500, { error: 'unexpected POST in low_balance test' });
    }
    if (req.url === '/chain') {
      return send(200, {
        network: 'testnet', genesisHash: TESTNET_GENESIS_HASH,
        asyncClaims: true,
      });
    }
    if (req.url === '/limits') {
      return send(200, { faucet: { status: 'low_balance', pendingGrants: 0 } });
    }
    return send(404, { error: 'not found' }); // reader balance/spend
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-m7-'));
  try {
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const keyPath = path.join(tmp, 'identity.pem');
    fs.writeFileSync(keyPath, privateKey.export({
      type: 'pkcs8', format: 'pem',
      cipher: 'aes-256-cbc', passphrase: 'test-passphrase',
    }), { mode: 0o600 });
    const passPath = path.join(tmp, 'passphrase');
    fs.writeFileSync(passPath, 'test-passphrase\n', { mode: 0o600 });
    const statePath = path.join(tmp, 'claim-state.json');
    const base = `http://127.0.0.1:${server.address().port}`;

    const started = Date.now();
    const child = spawn(process.execPath, [
      claimScript,
      '--key', keyPath,
      '--passphrase-file', passPath,
      '--faucet', base,
      '--reader', base,
      '--state', statePath,
      '--max-duration-sec', '2',
      '--tries', '5',
    ], {
      env: { ...process.env, HOME: tmp, FLOP_PASSPHRASE_STDIN: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const killer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const exitCode = await new Promise((resolve) => {
      child.on('close', resolve);
    });
    clearTimeout(killer);
    const elapsedMs = Date.now() - started;

    assert.equal(exitCode, 1, output);
    assert.ok(elapsedMs < 30_000,
      `low_balance wait ignored the 2s budget (took ${elapsedMs}ms)`);
    assert.match(output,
      /Reached max claim duration 2s while faucet status is low_balance/);
    assert.deepEqual(posts, [], 'no claim POST may be sent while low_balance');
    assert.equal(fs.existsSync(statePath), false,
      'saved claim state must be left untouched before the first POST');
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('audit M7: claim deadline is computed before the low_balance loop', () => {
  const src = fs.readFileSync(claimScript, 'utf8');
  assert.equal([...src.matchAll(/const claimDeadline/g)].length, 1);
  assert.ok(src.indexOf('const claimDeadline') <
    src.indexOf('while (curStatus'));
  assert.doesNotMatch(src, /await sleep\(60_000\);/);
  assert.match(src, /Math\.min\(60_000, Math\.max\(0, claimDeadline - Date\.now\(\)\)\)/);
});
