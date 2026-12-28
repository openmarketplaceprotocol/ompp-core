// Bounded security checks that are safe to run locally. They back the
// "verified" column of docs/security/release-readiness.md; they are not a
// penetration test.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { startNodes, person, termsFor, eur, inDays, rejects, ROOT, ADMIN, tmpDir } from './helpers.js';
import { OmppNode } from '../src/node/node.js';
import { listen } from '../src/node/server.js';
import { buildEnvelope } from '../src/core/envelope.js';
import { Key } from '../src/sdk/client.js';

test('resource limits: oversized requests and documents are refused before they are stored', async (t) => {
  const nodes = await startNodes([{ name: 'alpha', policies: { max_blob_bytes: 2000 } }]);
  t.after(nodes.stop);
  const { alpha } = nodes;
  const hanna = await person(alpha, 'hanna');
  const seq = alpha.journal.seq;
  const big = await fetch(alpha.url + '/ompp/v0/messages', { method: 'POST', body: JSON.stringify({ envelope: {}, sidecar: { content_b64: 'A'.repeat(4 * 1024 * 1024) } }) }).then((r) => r.status, () => 'connection closed');
  assert.ok(big === 413 || big === 'connection closed', 'a 4 MB request body is cut off: ' + big);
  await assert.rejects(hanna.putDocument({ bytes: Buffer.alloc(2001), media_type: 'application/octet-stream' }), (e) => e.code === 'too_large');
  assert.equal((await hanna.send('listing.publish', { revision: 1, side: 'offer', category: 'goods', title: 'x'.repeat(201), units_total: 1, valid_until: inDays(2) })).error.code, 'schema_invalid');
  assert.equal((await hanna.send('listing.publish', { revision: 1, side: 'offer', category: 'goods', title: 'x', units_total: 1, valid_until: inDays(2), links: Array(17).fill({ rel: 'part-of', target: { kind: 'listing', host: alpha.did, id: 'lst_000000000000' } }) })).error.code, 'schema_invalid');
  assert.equal(alpha.journal.seq, seq);
});

test('no request forgery through the node: it only ever contacts its configured peers', async (t) => {
  const contacted = [];
  const spy = (url, init) => {
    contacted.push(String(url));
    return fetch(url, init);
  };
  const nodes = await startNodes([{ name: 'peer', peers: [] }]);
  t.after(nodes.stop);
  const dir = tmpDir('ompp-ssrf-');
  const node = OmppNode.open({ dataDir: dir, name: 'alpha', url: 'http://127.0.0.1:1', peers: [nodes.peer.url], fetchImpl: spy, relayIntervalMs: 0, syncIntervalMs: 0 });
  const { server, port } = await listen(node, { adminToken: ADMIN });
  node.url = `http://127.0.0.1:${port}`;
  t.after(() => {
    server.close();
    server.closeAllConnections();
    node.close();
  });
  await node.syncPeers();
  const hanna = await person(node, 'hanna');
  const sven = await person(node, 'sven');
  const INTERNAL = 'http://169.254.169.254/latest/meta-data/';
  // URLs in every free-text and reference field a participant controls
  const pub = await sven.publish({ side: 'offer', category: 'goods', title: `Paint ${INTERNAL}`, summary: INTERNAL, units_total: 3, valid_until: inDays(5), price: { ...eur(100), kind: 'fixed' },
    links: [{ rel: 'part-of', target: { kind: 'contract', host: Key.generate().did, id: 'ctr_elsewhere0001' } }], profiles: { 'com.example:callback/1': { webhook: INTERNAL, url: INTERNAL } } }, { private: { details: INTERNAL, callback: INTERNAL } });
  const terms = termsFor({ provider: sven.did, customer: hanna.did, price: 100, title: `Paint ${INTERNAL}`, extra: { notes: INTERNAL, profiles: { [INTERNAL]: { url: INTERNAL } } } });
  for (const o of terms.obligations) o.what = INTERNAL; // what is to be delivered, and what a payment is for, are free text too
  const bid = (t) => hanna.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: t });
  // rails and profiles are named by URI: one the node does not know is refused or carried along, never looked up
  await rejects(bid({ ...terms, rail: INTERNAL }), 'unsupported_rail');
  await rejects(bid({ ...terms, critical: [INTERNAL] }), 'unsupported_critical_profile');
  const p = await bid(terms);
  const { contract_id } = await sven.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  // the contract runs to its end, and each message on the way carries such a URL
  const external = [{ kind: 'document', title: 'external file', uri: INTERNAL }, { kind: 'note', title: 'see', text: INTERNAL }];
  const d = await sven.deliver({ contract_id, evidence: external, statement: INTERNAL });
  await hanna.notify({ contract_id, obligation: 'work', delivery_hash: d.delivery_hash, text: INTERNAL, evidence: external });
  await hanna.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash, note: INTERNAL });
  await hanna.settle({ contract_id });
  assert.equal((await sven.contract({ contract_id })).status, 'complete');
  // a message addressed to a node that is not a pinned peer is not forwarded anywhere
  const stray = buildEnvelope({ key: hanna.key, type: 'listing.withdraw', aud: Key.generate().did, body: { listing_id: pub.listing_id } });
  assert.equal((await hanna.post(stray)).error.code, 'unknown_route');
  await node.pumpRelay();
  await node.syncPeers();
  assert.ok(contacted.length >= 4);
  assert.deepEqual([...new Set(contacted.map((u) => new URL(u).origin))], [nodes.peer.url], 'every outbound request went to the one configured peer');
  assert.ok(!contacted.some((u) => u.includes('169.254')));
});

test('admin endpoints need the operator token, and are off when none is configured', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }]);
  t.after(nodes.stop);
  const { alpha } = nodes;
  const get = (headers) => fetch(alpha.url + '/admin/status', { headers }).then((r) => r.status);
  assert.equal(await get({}), 401);
  assert.equal(await get({ authorization: 'Bearer wrong' }), 401);
  assert.equal(await get({ authorization: ADMIN }), 401);
  assert.equal(await get({ authorization: 'Bearer ' + ADMIN }), 200);
  assert.equal((await fetch(alpha.url + '/admin/sync', { method: 'POST' })).status, 401);
  const dir = tmpDir('ompp-noadmin-');
  const open = OmppNode.open({ dataDir: dir, name: 'no-admin', url: 'http://127.0.0.1:1', relayIntervalMs: 0, syncIntervalMs: 0 });
  const { server, port } = await listen(open, {});
  t.after(() => {
    server.close();
    server.closeAllConnections();
    open.close();
  });
  for (const auth of [undefined, 'Bearer ', 'Bearer undefined', 'Bearer null']) {
    assert.equal((await fetch(`http://127.0.0.1:${port}/admin/status`, { headers: auth ? { authorization: auth } : {} })).status, 401, String(auth));
  }
  // the node's own key file is not served, and is readable by the owner only
  assert.equal((await fetch(alpha.url + '/node-key.json')).status, 404);
  assert.equal((await fetch(alpha.url + '/ompp/v0/schemas/..%2F..%2Fpackage.json')).status, 404);
  assert.equal(statSync(join(alpha.dataDir, 'node-key.json')).mode & 0o077, 0);
  assert.ok(!JSON.stringify(alpha.status()).includes(alpha.key.exportSecret().seed));
});

test('repository hygiene: no real contact data, no private key material, no machine paths', () => {
  const skip = new Set(['.git', '.data', 'node_modules']);
  const files = [];
  const walk = (dir) => {
    for (const f of readdirSync(dir)) {
      if (skip.has(f)) continue;
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(js|mjs|ts|json|md|py|html|css|svg|xml|yml|yaml|txt)$|^LICENSE$|^\.gitignore$/.test(f)) files.push(p);
    }
  };
  walk(ROOT);
  assert.ok(files.length > 50);
  const findings = [];
  const rules = [
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'e-mail address', (m, file) => /^noreply@|@example\.(com|org)$|@modelcontextprotocol\//.test(m) || (m.startsWith('security@') && file === 'SECURITY.md')],
    [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, 'PEM private key', () => false],
    [/\/home\/[a-z0-9_-]+\//g, 'absolute home path', () => false],
    [/\b(ghp|gho|github_pat|sk-ant|sk-proj|AKIA)[A-Za-z0-9_-]{16,}/g, 'access token', () => false],
  ];
  for (const file of files) {
    const rel = relative(ROOT, file);
    const text = readFileSync(file, 'utf8');
    for (const [re, what, allowed] of rules) {
      for (const m of text.match(re) ?? []) if (!allowed(m, rel)) findings.push(`${rel}: ${what}: ${m}`);
    }
  }
  assert.deepEqual(findings, []);
  // the only seeds in the repository are the published test-vector seeds, derived from a public string
  const withSeeds = files.filter((f) => /"seed(_hex)?"\s*:\s*"[A-Za-z0-9_-]{40,}"/.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f));
  assert.deepEqual(withSeeds, ['spec/test-vectors/vectors.json']);
  // no third-party code is vendored; the product needs nothing from a registry, development two pinned tools
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual([pkg.dependencies ?? {}, pkg.license], [{}, 'MIT']);
  assert.deepEqual(Object.keys(pkg.devDependencies).sort(), ['@eslint/js', '@types/node', 'eslint', 'typescript']);
  for (const v of Object.values(pkg.devDependencies)) assert.match(v, /^\d+\.\d+\.\d+$/, 'pinned to one version');
});
