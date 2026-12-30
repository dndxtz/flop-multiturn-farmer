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

// Serialize stale-lock reclaim with an atomic .reclaim mutex so a
// 3-process race cannot move an active owner's lock file aside.
function stealStaleLock(lockPath, observed, deadOwnerGraceMs = 5_000) {
  const reclaimPath = `${lockPath}.reclaim`;
  let rfd = null;
  try {
    rfd = fs.openSync(reclaimPath, 'wx', 0o600);
    fs.writeFileSync(rfd, `${process.pid} ${Date.now()}\n`);
  } catch (e) {
    if (e?.code === 'EEXIST') {
      try {
        const rs = fs.statSync(reclaimPath);
        if (Date.now() - rs.mtimeMs > deadOwnerGraceMs && !ownerPidAlive(reclaimPath)) {
          fs.unlinkSync(reclaimPath);
        }
      } catch { /* raced */ }
    }
    return false;
  }
  try {
    let current = null;
    try { current = fs.statSync(lockPath); } catch { return false; }
    if (!sameFile(current, observed)) return false;
    if (ownerPidAlive(lockPath)) return false;
    try { fs.unlinkSync(lockPath); return true; } catch { return false; }
  } finally {
    try { fs.unlinkSync(reclaimPath); } catch { /* already gone */ }
    try { fs.closeSync(rfd); } catch { /* already closed */ }
  }
}

export function withFileLockSync(filePath, fn, {
  timeoutMs = 10_000, staleMs = 30_000, deadOwnerGraceMs = 5_000,
} = {}) {
  const lockPath = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const waitMs = Number.isFinite(timeoutMs) && timeoutMs >= 0
    ? timeoutMs : 10_000;
  const staleAfterMs = Number.isFinite(staleMs) && staleMs >= 0
    ? staleMs : 30_000;
  const deadGraceMs = Number.isFinite(deadOwnerGraceMs) && deadOwnerGraceMs >= 0
    ? deadOwnerGraceMs : 5_000;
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
      if (observed && Date.now() - observed.mtimeMs > Math.min(deadGraceMs, staleAfterMs) &&
          !ownerPidAlive(lockPath) &&
          stealStaleLock(lockPath, observed, deadGraceMs)) {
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
