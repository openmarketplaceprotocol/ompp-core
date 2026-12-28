// Test harness: real nodes on real localhost sockets, each with its own
// temporary data directory. Nothing is mocked between client and node.
//
// Packages that build on the core use it too, by the name `ompp-core/testing`: a package of
// profiles starts nodes with it that are told of its profiles, exactly as an operator tells one.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OmppNode } from '../src/node/node.js';
import { listen } from '../src/node/server.js';
import { Agent, Key, simpleTerms } from '../src/sdk/client.js';
import { EXAMPLE_PROFILES } from '../src/profiles/index.js';
import { omppRules } from '../spec/example-profiles/rules.js';

// What a test stands in for a party or a provider with: a signature of its own, and the mock of a payment provider.
export { signObject } from '../src/core/envelope.js';
export { mockPsp, RAILS } from '../src/node/rails.js';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** The example profiles of this repository with the code of their rules: what a node needs to be told to offer them. No node here offers a profile unless a test says so. */
export const EXAMPLES = { profileDirs: [EXAMPLE_PROFILES], rules: [omppRules] };
export const EXAMPLE = Object.fromEntries(['labelled', 'stated', 'stated-briefly', 'first-recorded'].map((n) => [n, `https://openmarketplaceprotocol.org/example-profiles/${n}/0.1`]));
export const ADMIN = 'test-admin-token';
export const ALL_SCOPES = ['read', 'inquiry:write', 'listing:write', 'access:request', 'access:grant', 'proposal:write', 'proposal:accept', 'contract:amend', 'contract:cancel', 'contract:notice', 'delivery:submit', 'delivery:review', 'settlement:instruct'];

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/**
 * The first of `n` free ports in a row. Below the range the system hands out by itself, so that no
 * other test and no outgoing connection takes one of them in between.
 */
export async function freePortRow(n) {
  const free = (port) => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
  for (;;) {
    const base = 20000 + Math.floor(Math.random() * 10000);
    let ok = true;
    for (let i = 0; ok && i < n; i++) ok = await free(base + i);
    if (ok) return base;
  }
}

export function tmpDir(prefix = 'ompp-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A clock tests can move. Starts at real time so envelopes built by real clocks also pass. */
export function fakeClock(start = Date.now()) {
  let t = start;
  const clock = () => t;
  clock.advance = (ms) => (t += ms);
  clock.set = (v) => (t = v);
  return clock;
}

/**
 * Start in-process nodes that know each other as peers.
 * @param {Array<{name:string, peers?:string[], policies?:object, rails?:object}>} specs
 */
export async function startNodes(specs, options = {}) {
  for (let tries = 5; ; tries--) {
    try {
      return await tryNodes(specs, options);
    } catch (e) {
      // A free port can be taken by another process between asking for it and listening on it.
      if (e.code !== 'EADDRINUSE' || tries === 0) throw e;
    }
  }
}

async function tryNodes(specs, { clock, pinPeers = false } = {}) {
  const ports = [];
  while (ports.length < specs.length) ports.push(await freePort());
  const urls = specs.map((_, i) => `http://127.0.0.1:${ports[i]}`);
  const nodes = {};
  const cleanup = [];
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const dataDir = s.dataDir ?? tmpDir(`ompp-${s.name}-`);
    const peers = (s.peers ?? specs.filter((x) => x !== s).map((x) => x.name)).map((n) => ({ url: urls[specs.findIndex((x) => x.name === n)] }));
    const node = OmppNode.open({ dataDir, name: s.name, url: urls[i], peers, policies: s.policies, rails: s.rails, profileDirs: s.profileDirs, rules: s.rules, clock, relayIntervalMs: 0, syncIntervalMs: 0, relayTimeoutMs: 1500, syncTimeoutMs: 1500 });
    const { server } = await listen(node, { port: ports[i], adminToken: ADMIN }).catch((e) => {
      node.close();
      cleanup.forEach((f) => f());
      throw e;
    });
    nodes[s.name] = Object.assign(node, { server, port: ports[i], dataDir });
    cleanup.push(() => {
      server.close();
      server.closeAllConnections();
      node.close();
      if (!s.dataDir) rmSync(dataDir, { recursive: true, force: true });
    });
  }
  if (pinPeers) for (const n of Object.values(nodes)) await n.syncPeers();
  nodes.stop = () => cleanup.forEach((f) => f());
  return nodes;
}

/** A person (own key) registered at a home node. */
export async function person(home, name, { clock, register = true } = {}) {
  const a = new Agent({ key: Key.generate(), home: home.url, name, clock });
  if (register) await a.register({ display_name: name, kind: 'person' });
  return a;
}

/** An agent key acting for `principal` under a fresh mandate. */
export function agentFor(principal, { scopes, limits, constraints, expiresInSeconds, name } = {}) {
  const key = Key.generate();
  const mandate = principal.delegate({
    agent: key.did,
    scopes: scopes ?? ALL_SCOPES,
    limits, constraints, expiresInSeconds: expiresInSeconds ?? 30 * 86400,
  });
  return new Agent({ key, mandate, home: principal.home, name: name ?? principal.name + '-agent', clock: principal.clock });
}

export const inDays = (d, from = Date.now()) => new Date(from + d * 86400_000).toISOString();
export const eur = (amount_minor) => ({ currency: 'EUR', amount_minor });

/**
 * Minimal valid terms: one delivery, then one payment of `price`. Either party
 * may cancel before anything is accepted or paid, unless `extra` says otherwise.
 */
export function termsFor({ provider, customer, price, title = 'Work', units = 1, extra = {} }) {
  return simpleTerms({ provider, customer, title, amount_minor: price, units, due_by: inDays(14), cancellation: { by: 'either' }, extra });
}

/** The obligation with this id from a contract record. */
export const ob = (contract, id) => contract.obligations.find((o) => o.id === id);

export async function rejects(promise, code) {
  try {
    await promise;
  } catch (e) {
    if (e.code !== code) throw new Error(`expected rejection "${code}", got "${e.code}": ${e.message}`, { cause: e });
    return e;
  }
  throw new Error(`expected rejection "${code}", but the call succeeded`);
}

/** Spawn a node as a separate OS process (for kill/restart tests). Resolves once it is listening. */
export function spawnNode({ name, port, dataDir, peers = [], extraArgs = [] }) {
  const args = ['--max-old-space-size=128', join(ROOT, 'src/node/cli.js'), '--name', name, '--port', String(port), '--data', dataDir, '--admin-token', ADMIN,
    '--relay-interval', '300', '--sync-interval', '0', ...peers.flatMap((p) => ['--peer', p]), ...extraArgs];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL'); // the caller has no handle on it yet
      reject(new Error(`node ${name} did not start: ${stderr}`));
    }, 10000);
    child.stdout.on('data', (d) => {
      out += d;
      const line = out.split('\n').find((l) => l.includes('"listening"'));
      if (line) {
        clearTimeout(timer);
        resolve({ child, info: JSON.parse(line), url: `http://127.0.0.1:${port}`, stderr: () => stderr });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`node ${name} exited with code ${code}: ${stderr.trim()}`), { exitCode: code, stderr }));
    });
  });
}

export function kill(child, signal = 'SIGKILL') {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill(signal);
  });
}

export async function adminStatus(url) {
  const r = await fetch(url + '/admin/status', { headers: { authorization: 'Bearer ' + ADMIN } });
  return r.json();
}
export async function adminSync(url) {
  const r = await fetch(url + '/admin/sync', { method: 'POST', headers: { authorization: 'Bearer ' + ADMIN } });
  return r.json();
}
