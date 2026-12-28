// Cross-process account-nonce lock (audit 6161082 follow-up).
//
// Supervisor open_lock is in-process only: a force-settle submit in
// one slot process could pick the same account nonce as another
// slot's open or an auto-recover timeout/finalize. All value-moving
// submits from this toolkit (open prepare+broadcast, force-settle,
// recover) therefore share this async file lock. Async (not the
// sync ledger lock) so waiting never blocks the event loop of a
// process that is also polling chain state.
//
// Ownership mirrors lib/file-lock.mjs: unique token + (dev, ino)
// identity, stale locks stolen only when the owner pid is dead,
// release unlinks only our own inode/token.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function nonceLockPath(env = process.env) {
  return env.FLOP_NONCE_LOCK_PATH
    || path.join(os.homedir(), '.flop', 'nonce-submit.lock');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;

function ownerPidAlive(lockPath) {
  let pid;
  try { pid = Number.parseInt(fs.readFileSync(lockPath, 'utf8'), 10); }
  catch { return false; }
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === 'EPERM'; }
}

function stealStaleLock(lockPath, observed) {
  const quarantine = `${lockPath}.stale-${process.pid}-${crypto.randomUUID()}`;
  try { fs.renameSync(lockPath, quarantine); } catch { return false; }
  let claimed = null;
  try { claimed = fs.statSync(quarantine); } catch { /* handled below */ }
  if (sameFile(claimed, observed)) {
    try { fs.unlinkSync(quarantine); } catch { /* already gone */ }
    return true;
  }
  try { fs.linkSync(quarantine, lockPath); } catch { /* path retaken */ }
  try { fs.unlinkSync(quarantine); } catch { /* already gone */ }
  return false;
}

// Acquire the lock; resolves to an async release function.
// Throws on timeout so callers fail closed instead of racing.
export async function acquireNonceLock({
  lockPath = nonceLockPath(), timeoutMs = 180_000, staleMs = 900_000,
  pollMs = 250, deadOwnerGraceMs = 5_000,
} = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid} ${Date.now()} ${crypto.randomUUID()}\n`;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, token);
      const owned = fs.fstatSync(fd);
      if (!sameFile(fs.statSync(lockPath), owned)) {
        fs.closeSync(fd);
        continue; // a stealer moved us aside; retry unprotected-free
      }
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          if (sameFile(fs.statSync(lockPath), owned)
              && fs.readFileSync(lockPath, 'utf8') === token) {
            fs.unlinkSync(lockPath);
          }
        } catch { /* already gone or replaced */ }
        try { fs.closeSync(fd); } catch { /* already closed */ }
      };
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      if (e?.code === 'ENOENT') continue;
      if (e?.code !== 'EEXIST') throw e;
      let observed = null;
      try { observed = fs.statSync(lockPath); } catch { /* raced release */ }
      // Dead owner (SIGKILL/OOM while holding): reclaim after a
      // short grace covering the openSync->writeFileSync window
      // where the pid is not yet readable, instead of stalling
      // every submit for the full stale window. A live owner is
      // never stolen from, however old the lock is.
      const ageMs = observed ? Date.now() - observed.mtimeMs : 0;
      if (observed && !ownerPidAlive(lockPath)
          && ageMs > Math.min(deadOwnerGraceMs, staleMs)
          && stealStaleLock(lockPath, observed)) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for account nonce lock ${lockPath}`);
      }
      await sleep(pollMs);
    }
  }
}

export async function withNonceLock(fn, opts = {}) {
  const release = await acquireNonceLock(opts);
  try { return await fn(); } finally { await release(); }
}
