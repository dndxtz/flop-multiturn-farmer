// SDK adapter.
//
// @flop-labs/sdk's public package exports only expose connectFlopApi (and a
// few unrelated subpaths) of the symbols this toolkit needs. The compute
// channel session machinery lives in dist/compute-channel/*, which is not in
// the package "exports" map. Instead of scattering brittle deep imports
// through the scripts, they are isolated here behind an exact-version check:
// if the installed SDK is not the pinned, tested version, we fail loudly
// with a compatibility error instead of breaking mid-channel.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export const SUPPORTED_SDK_VERSION = '0.20.0';

const INTERNAL_MODULES = {
  directSession: ['compute-channel/direct-session.js', ['sameSessionAccount']],
  crypto: ['compute-channel/crypto.js', ['SessionKey', 'ready', 'verify']],
  offers: ['compute-channel/offers.js', ['signOfferAcceptance', 'sessionOfferMessage']],
  session: ['compute-channel/session.js', ['ChannelSession']],
  protocol: ['compute-channel/protocol.js', ['STRUCTURED_CHAT_TURN_VERSION', 'encodeChatTurnEnvelope', 'evaluateReceiptTiming', 'u8aEq']],
  transportHttp: ['compute-channel/transport-http.js', ['decodeTextTurnOutput']],
  transcript: ['compute-channel/transcript.js', ['forceSettlePayable', 'receiptMessage', 'turnAckMessage', 'MerkleAccumulator', 'reconstructLeafVersioned']],
  directSessionChain: ['compute-channel/direct-session-chain.js', ['createDirectSessionRuntime']],
  directChat: ['compute-channel/direct-chat.js', ['renderDirectChat']],
  feeGuard: ['compute-channel/fee-guard.js', ['assertFeeMultiplierWithin', 'readNextFeeMultiplier']],
  chain: ['compute-channel/chain.js', ['offerOpenCall', 'forceOpenCall', 'bareOpenCall']],
  flopSubmitter: ['compute-channel/flop-submitter.js', ['FlopChainSubmitter', 'assertFinalizedHeadFresh', 'SPEND_ERA_PERIOD']],
  capacityReservation: ['compute-channel/capacity-reservation.js', ['readMinerCapacity', 'readMinerCapacityState', 'minerCapacity']],
  offerRow: ['compute-channel/offer-row.js', ['offerFromRow']],
  peerInfo: ['compute-channel/peer-info.js', ['requestSessionInfoProof', 'verifyProvenSessionInfo']],
};

export function sdkPackageRoot() {
  const require = createRequire(import.meta.url);
  // Resolves inside <root>/dist/... via the public "." export; walk up to
  // the directory whose package.json is @flop-labs/sdk.
  let dir = path.dirname(require.resolve('@flop-labs/sdk'));
  for (let i = 0; i < 5; i++) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg.name === '@flop-labs/sdk') return dir;
    } catch { /* keep walking up */ }
    dir = path.dirname(dir);
  }
  throw new Error('Could not locate @flop-labs/sdk package root. Run "npm install" first.');
}

export function installedSdkVersion(root = sdkPackageRoot()) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  return pkg.version;
}

export function assertSupportedSdkVersion(version = installedSdkVersion()) {
  if (version !== SUPPORTED_SDK_VERSION) {
    throw new Error(
      `Unsupported @flop-labs/sdk version ${version}: this toolkit uses internal ` +
      `compute-channel modules that are not public exports and is pinned/tested ` +
      `against exactly ${SUPPORTED_SDK_VERSION}. Run "npm install" with the ` +
      `committed package-lock.json, or update lib/sdk.mjs after re-testing.`,
    );
  }
  return version;
}

export async function loadSdkInternal() {
  const root = sdkPackageRoot();
  assertSupportedSdkVersion(installedSdkVersion(root));
  const out = {};
  for (const [name, [rel, required]] of Object.entries(INTERNAL_MODULES)) {
    const file = path.join(root, 'dist', rel);
    let mod;
    try {
      mod = await import(pathToFileURL(file).href);
    } catch (e) {
      throw new Error(
        `Failed to load @flop-labs/sdk internal module dist/${rel} ` +
        `(pinned SDK ${SUPPORTED_SDK_VERSION}): ${e.message}`,
      );
    }
    for (const symbol of required) {
      if (mod[symbol] === undefined) {
        throw new Error(
          `@flop-labs/sdk internal module dist/${rel} no longer exports ` +
          `"${symbol}" (pinned SDK ${SUPPORTED_SDK_VERSION}). ` +
          `Update lib/sdk.mjs after re-testing against the new SDK.`,
        );
      }
    }
    out[name] = mod;
  }
  return out;
}
