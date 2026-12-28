#!/usr/bin/env node
// Bounded load and fault test: two real node processes, many complete contracts at once,
// one node killed without warning in the middle of it.
//
//   npm run load                      60 contracts, 6 at a time
//   npm run load -- --contracts 500 --parallel 12
//
// What it proves: every message a client got a receipt for is on record after the kill;
// retries produce no second contract and no second payment; every record still verifies.
// The numbers are for this machine and this size. They are no statement about capacity.

import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import net from 'node:net';
import { startNode, adminStatus, adminSync, stopAll } from './lib.js';
import { Agent, Key, simpleTerms, verifyContract } from '../src/sdk/client.js';

const { values: a } = parseArgs({ options: { contracts: { type: 'string' }, parallel: { type: 'string' } } });
const total = Number(a.contracts ?? 60);
const parallel = Number(a.parallel ?? 6);
const freePort = () => new Promise((res) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = /** @type {net.AddressInfo} */ (s.address());
    s.close(() => res(port));
  });
});
const dir = mkdtempSync(join(tmpdir(), 'ompp-load-'));
const token = 'load';
const names = ['a', 'b'];
const ports = { a: await freePort(), b: await freePort() };
const urls = { a: `http://127.0.0.1:${ports.a}`, b: `http://127.0.0.1:${ports.b}` };
const procs = {};
const launch = async (n) => (procs[n] = await startNode({ key: n, name: n, description: 'load test', port: ports[n], dataDir: join(dir, n), peers: [urls[n === 'a' ? 'b' : 'a']], adminToken: token, quiet: true }));
const must = (ok, text) => {
  if (!ok) throw new Error(text);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const latencies = [];
let retries = 0;

/** What any client has to do: the same signed message again until the host answers. */
async function sure(agent, type, body, to) {
  let envelope = null;
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    try {
      const r = envelope ? await agent.post(envelope) : await agent.send(type, body, { to });
      envelope = r.envelope;
      if (r.ok) {
        latencies.push(performance.now() - t0);
        return { ...r.receipt.result, receipt: r.receipt };
      }
      if (r.relay?.status !== 'queued') throw new Error(`${type}: ${r.error?.code} ${r.error?.message}`);
    } catch (e) {
      if (e.code !== 'unreachable') throw e;
      envelope = e.envelope ?? envelope;
    }
    retries++;
    await sleep(50);
  }
  throw new Error(`${type}: no answer`);
}

let failed = false;
try {
  await Promise.all(names.map(launch));
  for (const n of names) await adminSync(urls[n], token);
  const host = procs.a.info.node;
  const receipts = [];
  const buyer = new Agent({ key: Key.generate(), home: urls.a });
  await buyer.register({});
  const sellers = await Promise.all(Array.from({ length: parallel }, async () => {
    const s = new Agent({ key: Key.generate(), home: urls.b }); // every seller goes through the other node
    await s.register({});
    return s;
  }));
  const started = performance.now();
  let next = 0;
  let killed = false;
  const outage = async () => {
    killed = true;
    procs.a.child.kill('SIGKILL');
    await new Promise((r) => procs.a.child.once('exit', r));
    const t0 = performance.now();
    await launch('a');
    return performance.now() - t0;
  };
  let restart = null;
  const contracts = [];
  await Promise.all(sellers.map(async (seller) => {
    while (next < total) {
      const n = next++;
      if (!killed && n >= total / 2) restart = outage();
      const keep = (r) => (receipts.push(r.receipt), r);
      const pub = keep(await sure(buyer, 'listing.publish', { revision: 1, side: 'request', category: 'service', title: `job ${n}`, units_total: 1, valid_until: new Date(Date.now() + 86400_000).toISOString() }));
      const terms = simpleTerms({ provider: seller.did, customer: buyer.did, title: `job ${n}`, amount_minor: 1000 + n, cancellation: { by: 'none' } });
      const p = keep(await sure(seller, 'proposal.submit', { listing_id: pub.listing_id, listing_hash: pub.listing_hash, seq: 1, supersedes: null, terms, valid_until: new Date(Date.now() + 3600_000).toISOString() }, host));
      const c = keep(await sure(buyer, 'proposal.accept', { thread_id: p.thread_id, proposal_hash: p.proposal_hash, terms_hash: p.terms_hash }));
      const d = keep(await sure(seller, 'delivery.submit', { contract_id: c.contract_id, obligation: 'work', evidence: [{ kind: 'note', title: 'done' }] }, host));
      keep(await sure(buyer, 'delivery.accept', { contract_id: c.contract_id, delivery_hash: d.delivery_hash }));
      keep(await sure(buyer, 'settlement.instruct', { contract_id: c.contract_id, obligation: 'payment', amount: { currency: 'EUR', amount_minor: 1000 + n } }));
      contracts.push(c.contract_id);
    }
  }));
  const restartMs = await restart;
  const seconds = (performance.now() - started) / 1000;

  // ── nothing acknowledged was lost, nothing happened twice ──
  const listed = (await buyer.query('contracts.list')).items;
  must(listed.length === total && new Set(contracts).size === total, `${listed.length} contracts on record, ${total} wanted`);
  must(listed.every((c) => c.status === 'complete'), 'a contract did not complete');
  for (const id of contracts) {
    const c = await buyer.contract({ contract_id: id });
    must(verifyContract(c).length === 0 && c.obligations[1].attempts === 1, `contract ${id} does not verify, or was paid twice`);
  }
  const seqs = receipts.map((r) => r.seq);
  must(new Set(seqs).size === seqs.length, 'two receipts name the same place in the record');
  const before = await adminStatus(urls.a, token);
  must(Math.max(...seqs) <= before.journal.seq, 'a receipt names a place the record does not have');

  // ── a second restart, of the whole history, gives the same state ──
  procs.a.child.kill('SIGKILL');
  await new Promise((r) => procs.a.child.once('exit', r));
  const t0 = performance.now();
  await launch('a');
  const replayMs = performance.now() - t0;
  must((await adminStatus(urls.a, token)).state_digest === before.state_digest, 'the state differs after a restart');

  latencies.sort((x, y) => x - y);
  const at = (q) => Math.round(latencies[Math.floor((latencies.length - 1) * q)]);
  console.log(JSON.stringify({
    contracts: total, parallel, messages: receipts.length, seconds: Number(seconds.toFixed(1)), messages_per_second: Math.round(receipts.length / seconds),
    latency_ms: { p50: at(0.5), p95: at(0.95), max: at(1) }, retries_during_outage: retries, restart_under_load_ms: Math.round(restartMs), journal_entries: before.journal.seq,
    replay_ms: Math.round(replayMs), journal_kb: Math.round(statSync(join(dir, 'a', 'journal.jsonl')).size / 1024),
  }));
  console.log('LOAD OK');
} catch (e) {
  failed = true;
  console.error('LOAD FAILED: ' + e.stack);
} finally {
  stopAll(Object.values(procs).map((p) => p.child));
  rmSync(dir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
