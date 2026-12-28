// Signed-offer verification for indexer and direct-quote rows.
//
// offerFromRow only decodes fields; it does not check the miner
// signature. The SDK's verifiedDirectOffers drops rows whose
// signature does not verify against the miner account over
// sessionOfferMessage(genesis, offer). Indexer/direct rows gathered
// outside that path must pass the same check before they can be
// selected, otherwise a forged row could steer an open (bugfix 5).
export function verifySignedOffers(rows, { genesisHash, sessionOfferMessage, verify, decodeAddress }) {
  const out = [];
  for (const row of rows || []) {
    try {
      const { offer, minerSignature } = row || {};
      if (!offer || !minerSignature || !offer.miner) continue;
      const minerKey = decodeAddress(offer.miner);
      if (!verify(minerKey, sessionOfferMessage(genesisHash, offer), minerSignature)) continue;
      out.push(row);
    } catch { /* invalid row: drop, never select */ }
  }
  return out;
}
