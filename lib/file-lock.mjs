// Small synchronous cross-process lock for shared JSON ledgers.
// Parallel spend workers read-modify-write miner outcomes/bans;
// atomic rename alone prevents torn files but not lost updates.
//
// Ownership protocol (audit M6): the lock file carries a unique
// owner token and is identified by (dev, ino). A stale lock is
// claimed by atomically renaming it to a private quarantine name
// and verifying the renamed file is exactly the stale inode that
// was observed; unlinking by path instead let a second stealer
// delete the fresh lock a first stealer had just created. Release
// likewise unlinks only when the path still holds our inode and
// token, never a successor's lock. A stale lock whose owner pid
// is still alive is not stolen at all: a slow critical section
// must time out its waiters, not lose mutual exclusion.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function ownerPidAlive(lockPath) {
  let pid;
  try {
    pid = Number.parseInt(fs.readFileSync(lockPath, 'utf8'), 10);
  } catch {
    return false;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but is not ours to signal.
    return e?.code === 'EPERM';
  }
}

function sameFile(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}

// Claim a stale lock by rename. Returns true when the stale file
// was removed and acquisition should retry immediately.
function stealStaleLock(lockPath, observed) {
  const quarantine =
    `${lockPath}.stale-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.renameSync(lockPath, quarantine);
  } catch {
    return false; // another stealer or the owner got there first
  }
  let claimed = null;
  try { claimed = fs.statSync(quarantine); } catch { /* handled below */ }
  if (sameFile(claimed, observed)) {
    try { fs.unlinkSync(quarantine); } catch { /* already gone */ }
    return true;
  }
  // We renamed a fresh lock that replaced the stale one between
  // stat and rename. Restore it without overwriting any lock
  // created in the meantime; that owner also verifies inode
  // identity after acquiring and backs off if its path moved.
  try { fs.linkSync(quarantine, lockPath); } catch { /* path retaken */ }
  try { fs.unlinkSync(quarantine); } catch { /* already gone */ }
  return false;
}

export function withFileLockSync(filePath, fn, {
  timeoutMs = 10_000, staleMs = 30_000,
} = {}) {
  const lockPath = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const waitMs = Number.isFinite(timeoutMs) && timeoutMs >= 0
    ? timeoutMs : 10_000;
  const staleAfterMs = Number.isFinite(staleMs) && staleMs >= 0
    ? staleMs : 30_000;
  const deadline = Date.now() + waitMs;
  const token = `${process.pid} ${Date.now()} ${crypto.randomUUID()}\n`;
  let fd = null;
  let owned = null;
  while (fd === null) {
    try {
      const candidate = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(candidate, token);
        const mine = fs.fstatSync(candidate);
        // If a stealer moved our file aside before we verified,
        // the path no longer names our inode: back off and retry
        // instead of entering the critical section unprotected.
        if (!sameFile(fs.statSync(lockPath), mine)) {
          fs.closeSync(candidate);
          continue;
        }
        fd = candidate;
        owned = mine;
      } catch (e) {
        try { fs.closeSync(candidate); } catch { /* already closed */ }
        if (e?.code === 'ENOENT') continue;
        throw e;
      }
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
      let observed = null;
      try { observed = fs.statSync(lockPath); } catch { /* raced release */ }
      if (observed && Date.now() - observed.mtimeMs > staleAfterMs &&
          !ownerPidAlive(lockPath) &&
          stealStaleLock(lockPath, observed)) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for file lock ${lockPath}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    // Unlink only our own lock: if the path now holds a
    // successor's inode or token, it is theirs to release.
    try {
      if (sameFile(fs.statSync(lockPath), owned) &&
          fs.readFileSync(lockPath, 'utf8') === token) {
        fs.unlinkSync(lockPath);
      }
    } catch { /* lock already gone or replaced */ }
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}
