// Shared helpers for the scripts: start node processes, wait for them, sync them.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Start a script as a child process with a bounded heap and wait for its "listening" line. */
export function startProcess(script, args, { label, heapMb = 128, quiet = false } = {}) {
  const child = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, join(ROOT, script), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => {
    err += d;
    if (!quiet) process.stderr.write(d);
  });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`${label} did not start within 15 s: ${err}`)), 15000);
    child.stdout.on('data', (d) => {
      out += d;
      const line = out.split('\n').find((l) => l.includes('"listening"'));
      if (line) {
        clearTimeout(timer);
        resolve({ child, info: JSON.parse(line) });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${label} exited with code ${code}: ${err.trim()}`));
    });
  });
}

export function startNode({ key, name, description, port, dataDir, peers, adminToken, syncInterval = 0, quiet, profileDirs = [] }) {
  const args = ['--name', name, '--description', description, '--port', String(port), '--data', dataDir, '--admin-token', adminToken,
    '--sync-interval', String(syncInterval), '--relay-interval', '1000', ...peers.flatMap((p) => ['--peer', p]), ...profileDirs.flatMap((d) => ['--profile-dir', d])];
  return startProcess('src/node/cli.js', args, { label: `node ${key}`, quiet });
}

export async function adminSync(url, token) {
  const r = await fetch(url + '/admin/sync', { method: 'POST', headers: { authorization: 'Bearer ' + token } });
  if (!r.ok) throw new Error(`sync at ${url} failed: HTTP ${r.status}`);
  return r.json();
}

export async function adminStatus(url, token) {
  const r = await fetch(url + '/admin/status', { headers: { authorization: 'Bearer ' + token } });
  return r.json();
}

export function stopAll(children) {
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
}
