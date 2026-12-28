import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const recoverPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)), '..', 'recover.mjs');

// Argument validation must fail before any network or signing
// work, so these runs never touch a reader, RPC, or keystore.
function runRecover(args, env = {}) {
  return spawnSync(process.execPath, [recoverPath, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, ...env },
  });
}

test('recover rejects invalid --tip before doing any work', () => {
  for (const args of [
    ['--tip', 'abc', '--status', '--agent', '5Agent'],
    ['--tip', '-0.5', '--status', '--agent', '5Agent'],
    ['--tip', '--status', '--agent', '5Agent'],
    ['--status', '--agent', '5Agent'],
  ]) {
    const env = args.includes('--tip') ? {} : { FLOP_RECOVER_TIP_FLOP: 'nope' };
    const out = runRecover(args, env);
    assert.equal(out.status, 1, `${args.join(' ')}: ${out.stderr}`);
    assert.match(out.stderr, /Invalid --tip/);
  }
});

test('recover rejects invalid --era before doing any work', () => {
  for (const era of ['abc', '0', '-4', '65537', '1.5']) {
    const out = runRecover(
      ['--era', era, '--status', '--agent', '5Agent']);
    assert.equal(out.status, 1, `--era ${era}: ${out.stderr}`);
    assert.match(out.stderr, /Invalid --era/);
  }
});

test('recover tip ignores FLOP_OPEN_TIP_FLOP; flag beats env', () => {
  const ignored = runRecover(['--help'], { FLOP_OPEN_TIP_FLOP: 'nope' });
  assert.equal(ignored.status, 0, ignored.stderr);
  const flagWins = runRecover(['--tip', '0.07', '--help'],
    { FLOP_RECOVER_TIP_FLOP: 'nope' });
  assert.equal(flagWins.status, 0, flagWins.stderr);
});

test('recover era env default/override; flag beats env', () => {
  const bad = runRecover(['--status', '--agent', '5Agent'],
    { FLOP_RECOVER_ERA_PERIOD: 'nope' });
  assert.equal(bad.status, 1, bad.stderr);
  assert.match(bad.stderr, /Invalid --era/);
  const flagWins = runRecover(['--era', '128', '--help'],
    { FLOP_RECOVER_ERA_PERIOD: 'nope' });
  assert.equal(flagWins.status, 0, flagWins.stderr);
});

test('recover accepts a valid --tip/--era (help exits cleanly)', () => {
  const out = runRecover(['--tip', '0.07', '--era', '256', '--help']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Usage: node recover\.mjs/);
});
