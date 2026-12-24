// Ack/checkpoint transport retry.
//
// Boarders12 and boarders7 both verified turn 8, then the miner
// /session/ack returned 502 once and the channel truncated to
// 8 turns (voucher 0.183 instead of up to 0.916 at 40 turns).
// The SDK session posts each ack exactly once: postAcks() throws
// on the first recordAck failure, and spend then settles the
// verified prefix. A single transient 502 from the miner gateway
// should not cost 32 turns.
//
// Retrying recordAck/recordCheckpoint is safe: the ack payload is
// deterministic (turnIndex + leafHash + agent signature over the
// same leaf), the checkpoint is cumulative over the verified
// prefix, and every call into the SDK transport regenerates the
// signed session-request headers (fresh timestamp + nonce), so
// this is not a replay of the same signed HTTP request. Only
// transient gateway/transport errors retry; 400/401/409 are
// miner decisions and surface immediately.

const TRANSIENT = /→ 50[234]\b|fetch failed|ECONNRESET|ECONNREFUSED|socket|timed out|timeout|network/i;

export function isTransientAckError(err) {
  return TRANSIENT.test(String(err?.message || err));
}

export function wrapAckTransport(transport, {
  attempts = 5,
  baseDelayMs = 3_000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
} = {}) {
  for (const method of ['recordAck', 'recordCheckpoint']) {
    const original = transport?.[method];
    if (typeof original !== 'function') continue;
    transport[method] = async function wrappedAck(...args) {
      let lastErr;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          return await original.apply(this, args);
        } catch (err) {
          lastErr = err;
          if (attempt >= attempts || !isTransientAckError(err)) throw err;
          const delay = baseDelayMs * 2 ** (attempt - 1);
          log(`   [ack-retry] ${method} attempt ${attempt}/${attempts} transient failure (${String(err?.message || err).slice(0, 100)}); retry in ${delay}ms, same verified ack, fresh signed headers`);
          await sleep(delay);
        }
      }
      throw lastErr;
    };
  }
  return transport;
}
