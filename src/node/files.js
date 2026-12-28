// Small files a node depends on (its key, documents, what it knows of its peers), written whole
// or not at all, and a lock so that two processes never write one journal.

import { openSync, writeSync, fsyncSync, closeSync, renameSync, rmSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Write next to the target, flush, then rename. If anything fails the target is as it was and nothing is left behind. */
export function writeWhole(file, data, { mode = 0o644, write = writeSync } = {}) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, 'w', mode);
  try {
    try {
      for (let done = 0; done < bytes.length;) {
        const n = write(fd, bytes, done);
        if (n <= 0) throw new Error('nothing was written');
        done += n;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  const dir = openSync(dirname(file), 'r'); // the new name has to survive a loss of power too
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

const held = new Set(); // directories in use by this process

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // somebody else's process
  }
};

/**
 * Take a data directory for this process. Returns the function that gives it back. A lock left by
 * a process that is gone is taken over, and so is one with our own number: in a container the
 * node gets the same number after every restart.
 */
export function lockDirectory(dataDir) {
  const dir = realpathSync(dataDir);
  const file = join(dir, 'node.lock');
  if (held.has(dir)) throw new Error(`${dir} is already in use by this process`);
  for (let first = true; ; first = false) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST' || !first) throw e;
      const pid = Number(readFileSync(file, 'utf8'));
      if (pid > 0 && pid !== process.pid && alive(pid)) throw new Error(`${dir} is in use by process ${pid}; if that is not an OMPP node, delete ${file}`, { cause: e });
      rmSync(file, { force: true });
    }
  }
  held.add(dir);
  return () => {
    if (!held.delete(dir)) return;
    rmSync(file, { force: true });
  };
}
