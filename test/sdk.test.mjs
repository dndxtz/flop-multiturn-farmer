import { test } from 'node:test';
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
