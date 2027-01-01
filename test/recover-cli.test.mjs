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

test('recover takes a tip ceiling up to 12, by flag and by env', () => {
  const blank = { FLOP_RECOVER_TIP_MAX_FLOP: '' };
  for (const [args, env] of [
    [['--tip-max', '12'], blank], [[], { FLOP_RECOVER_TIP_MAX_FLOP: '12' }]]) {
    const out = runRecover([...args, '--help'], env);
    assert.equal(out.status, 0, out.stderr);
  }
  for (const [args, env] of [
    [['--tip-max', '13'], blank], [[], { FLOP_RECOVER_TIP_MAX_FLOP: '13' }]]) {
    const out = runRecover([...args, '--help'], env);
    assert.equal(out.status, 1, out.stderr);
    assert.match(out.stderr, /Invalid --tip-max.*0\.\.12/);
  }
});

test('recover rejects invalid --exclude-channel before doing any work', () => {
  for (const args of [
    ['--exclude-channel', 'nope', '--status', '--agent', '5Agent'],
    ['--exclude-channel', '0x1234', '--status', '--agent', '5Agent'],
    ['--exclude-channel'],
  ]) {
    const out = runRecover(args);
    assert.equal(out.status, 1, `${args.join(' ')}: ${out.stderr}`);
    assert.match(out.stderr, /Invalid --exclude-channel/);
  }
  const ok = runRecover([
    '--exclude-channel', `0x${'ab'.repeat(32)}`, '--help']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /--exclude-channel/);
});
