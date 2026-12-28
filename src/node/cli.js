#!/usr/bin/env node
// Start one OMPP node.
//
//   node src/node/cli.js --name "Werkhof" --port 4101 --data .data/werkhof \
//        --peer http://127.0.0.1:4102 [--peer http://host:port=did:key:...]
//
// A node offers no profile unless it is told to: --profile-dir names directories of profiles,
// and --rules names files with the code of those that declare rules (docs/profile-interface.md).
// That code runs inside the node. It is loaded from these files and from nowhere else.
//
// Every flag also reads from an environment variable: OMPP_NAME, OMPP_PORT,
// OMPP_HOST, OMPP_DATA, OMPP_URL, OMPP_PEERS (comma separated), OMPP_ADMIN_TOKEN.

import { parseArgs } from 'node:util';
import { OmppNode } from './node.js';
import { importRules } from '../profiles/index.js';
import { listen } from './server.js';

const { values: a } = parseArgs({
  options: {
    name: { type: 'string' },
    description: { type: 'string' },
    port: { type: 'string' },
    host: { type: 'string' },
    data: { type: 'string' },
    url: { type: 'string' },
    peer: { type: 'string', multiple: true },
    'profile-dir': { type: 'string', multiple: true },
    rules: { type: 'string', multiple: true },
    'admin-token': { type: 'string' },
    registration: { type: 'string' },
    relay: { type: 'string' },
    'relay-interval': { type: 'string' },
    'sync-interval': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (a.help) {
  console.log('usage: ompp-node --name NAME --port PORT --data DIR [--url PUBLIC_URL] [--peer URL[=DID]]... [--admin-token T]\n' +
    '                [--profile-dir DIR]... [--rules FILE]...\n' +
    '                [--registration open|closed] [--relay registered|off] [--relay-interval MS] [--sync-interval MS]\n' +
    'profiles: none unless named. --profile-dir: directories of profiles to offer. --rules: files with the code of the\n' +
    '          profiles that declare rules; it runs inside the node, so name only code you trust.');
  process.exit(0);
}

const env = process.env;
const port = Number(a.port ?? env.OMPP_PORT ?? 4101);
const host = a.host ?? env.OMPP_HOST ?? '127.0.0.1';
const name = a.name ?? env.OMPP_NAME ?? 'OMPP node';
const dataDir = a.data ?? env.OMPP_DATA ?? '.data/node';
const url = a.url ?? env.OMPP_URL ?? `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
const peers = [...(a.peer ?? []), ...(env.OMPP_PEERS ? env.OMPP_PEERS.split(',') : [])].filter(Boolean).map((p) => {
  const i = p.indexOf('=did:');
  return i === -1 ? { url: p } : { url: p.slice(0, i), did: p.slice(i + 1) };
});
const policies = {};
if (a.registration) policies.registration = a.registration;
if (a.relay) policies.relay = a.relay;

const log = (...m) => console.error(new Date().toISOString(), `[${name}]`, ...m);
let node;
try {
  node = OmppNode.open({
    dataDir, name, url, description: a.description ?? env.OMPP_DESCRIPTION, peers, policies, log, profileDirs: a['profile-dir'], rules: await importRules(a.rules ?? []),
    relayIntervalMs: a['relay-interval'] !== undefined ? Number(a['relay-interval']) : undefined,
    syncIntervalMs: a['sync-interval'] !== undefined ? Number(a['sync-interval']) : undefined,
  });
} catch (e) {
  log('refusing to start:', e.message);
  process.exit(2);
}
const { server } = await listen(node, { port, host, adminToken: a['admin-token'] ?? env.OMPP_ADMIN_TOKEN });
const stop = () => {
  server.close();
  server.closeAllConnections?.();
  node.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
node.start();
// One machine-readable line on stdout so scripts can wait for readiness.
console.log(JSON.stringify({ event: 'listening', name, url, node: node.did, journal_seq: node.journal.seq, state_digest: node.engine.digest() }));
