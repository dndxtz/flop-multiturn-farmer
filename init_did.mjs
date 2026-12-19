#!/usr/bin/env node
// init_did.mjs — Create an encrypted Ed25519 identity (~/.technocore/identity.pem)
// and matching Polkadot JSON keystore (~/.flop/keystore.json) in one command.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function b58Encode(buf) {
  let n = BigInt('0x' + (buf.length ? buf.toString('hex') : '0'));
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) zeros++;
  return '1'.repeat(zeros) + out;
}

function ss58FromPub32(pub32) {
  const payload = Buffer.concat([Buffer.from([42]), pub32]);
  const checksum = crypto.createHash('blake2b512').update(Buffer.concat([Buffer.from('SS58PRE'), payload])).digest().subarray(0, 2);
  return b58Encode(Buffer.concat([payload, checksum]));
}

function didFromPub32(pub32) {
  return 'did:key:z' + b58Encode(Buffer.concat([Buffer.from([0xed, 0x01]), pub32]));
}

function promptHidden(label) {
  return new Promise((resolve, reject) => {
    process.stdout.write(label);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c) => { data += c; });
      stdin.on('end', () => resolve(data.replace(/\r?\n$/, '')));
      stdin.on('error', reject);
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData);
        process.stdout.write('\n'); resolve(buf);
      } else if (ch === '\u0003') {
        stdin.setRawMode(false); process.stdout.write('\n'); process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
      else buf += ch;
    };
    stdin.on('data', onData);
  });
}

function findFlopCli() {
  const bin = process.platform === 'win32' ? 'flop.cmd' : 'flop';
  for (const cand of [
    path.join(__dirname, 'node_modules', '.bin', bin),
    path.join(os.homedir(), '.flop', 'node_modules', '.bin', bin),
  ]) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

async function main() {
  const keyPath = path.join(os.homedir(), '.technocore', 'identity.pem');
  const ksPath = path.join(os.homedir(), '.flop', 'keystore.json');

  if (fs.existsSync(keyPath)) {
    console.error(`STOP: Identity already exists at ${keyPath}. Refusing to overwrite!`);
    process.exit(1);
  }

  const cli = findFlopCli();
  if (!cli) {
    console.error('ERROR: @flop-labs/cli not installed. Run `npm install` first.');
    process.exit(1);
  }

  const pass = await promptHidden('New passphrase (min 12 chars, do NOT reuse a mainnet seed phrase): ');
  if (pass.length < 12) {
    console.error('ERROR: Passphrase must be at least 12 characters.');
    process.exit(1);
  }
  const confirm = await promptHidden('Confirm passphrase: ');
  if (pass !== confirm) {
    console.error('ERROR: Passphrases do not match.');
    process.exit(1);
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: pass });
  const pkcs8Raw = privateKey.export({ type: 'pkcs8', format: 'der' });
  const seed32 = pkcs8Raw.subarray(pkcs8Raw.length - 32);
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const pub32 = spki.subarray(spki.length - 32);

  const did = didFromPub32(pub32);
  const ss58 = ss58FromPub32(pub32);

  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyPath, pem, { mode: 0o600, flag: 'wx' });

  fs.mkdirSync(path.dirname(ksPath), { recursive: true, mode: 0o700 });
  const env = { ...process.env, FLOP_SECRET: '0x' + seed32.toString('hex'), FLOP_KPASS: pass };
  const imp = spawnSync(cli, ['keys', 'import', '--secret-env', 'FLOP_SECRET', '--out', ksPath, '--password-env', 'FLOP_KPASS', '--type', 'ed25519', '--json'], {
    env, encoding: 'utf8', timeout: 60_000, shell: process.platform === 'win32',
  });
  if (imp.status !== 0) {
    console.error('ERROR creating keystore:', (imp.stderr || imp.stdout).slice(-300));
    process.exit(1);
  }
  fs.chmodSync(ksPath, 0o600);

  console.log('\n=================================================');
  console.log('NEW IDENTITY CREATED SUCCESSFULLY!');
  console.log(`DID            : ${did}`);
  console.log(`SS58 Address   : ${ss58}`);
  console.log(`Identity PEM   : ${keyPath} (chmod 600)`);
  console.log(`Keystore JSON  : ${ksPath} (chmod 600)`);
  console.log('=================================================');
  console.log('Back up both files and record your passphrase safely. Never commit or share them!');
  console.log('Next step: node claim_async.mjs --tries 120');
}

main().catch((e) => { console.error('ERROR:', e?.message || e); process.exit(1); });
