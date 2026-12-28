import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCloseDelivery } from '../lib/close-delivery.mjs';

test('isInFlight stays true while an un-cancellable SDK leg is pending', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const submit = createCloseDelivery({
    closeFn: () => gate,
    pollClosed: async () => false,
    pollMs: 5,
    watchdogMs: 10,
    maxWatchdogEscalations: 0,
  });
  assert.equal(submit.isInFlight(), false);
  const p = submit();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(submit.isInFlight(), true);
  release({ txHash: '0x1' });
  await p;
  await new Promise((r) => setImmediate(r));
  assert.equal(submit.isInFlight(), false);
});
