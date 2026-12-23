import { test } from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {
  SUPPORTED_SDK_VERSION, assertSupportedSdkVersion, installedSdkVersion, loadSdkInternal,
} from '../lib/sdk.mjs';

test('sdk version pin is enforced with a clear error', () => {
  assert.equal(assertSupportedSdkVersion(SUPPORTED_SDK_VERSION), SUPPORTED_SDK_VERSION);
  assert.throws(() => assertSupportedSdkVersion('9.9.9'), /Unsupported @flop-labs\/sdk version/);
});

test('installed sdk matches the pin and internal modules load', async () => {
  assert.equal(installedSdkVersion(), SUPPORTED_SDK_VERSION);
  const internal = await loadSdkInternal();
  assert.equal(typeof internal.session.ChannelSession, 'function');
  assert.equal(typeof internal.directSessionChain.createDirectSessionRuntime, 'function');
  assert.equal(typeof internal.feeGuard.assertFeeMultiplierWithin, 'function');
});

test('sdk 0.19 info() call sites pass the finalized channel enclaveKey', () => {
  // Breaking in 0.18/0.19: DirectSessionRuntime.info(id, key,
  // enclaveKey) requires the 32-byte enclave key; two-argument
  // wrappers throw TypeError before any request.
  const spend = fs.readFileSync(new URL('../spend_multiturn.mjs', import.meta.url), 'utf8');
  const calls = spend.match(/(?:rt|closeRt)\.info\([^)]*\)/g) || [];
  assert.equal(calls.length, 3);
  for (const call of calls) assert.match(call, /opened\.enclaveKey/);
});
