// Durability: real node processes, killed with SIGKILL and restarted; a journal
// that was torn or edited; a settlement interrupted before the rail answered.
// Acceptance test AT-10 of the requirements this was built to.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, appendFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnNode, kill, freePort, tmpDir, adminStatus, adminSync, termsFor, ob, eur, inDays, startNodes, person } from './helpers.js';
import { Agent, Key } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';
import { listen } from '../src/node/server.js';
import { simulatedRail } from '../src/node/rails.js';
import { hashOf } from '../src/core/canonical.js';

const RAIL = simulatedRail.id;
const states = (c) => Object.fromEntries(c.obligations.map((o) => [o.id, o.state]));
const deliver = (id, what, extra = {}) => ({ id, kind: 'deliver', debtor: 'provider', what, ...extra });
const pay = (id, amount_minor, extra = {}) => ({ id, kind: 'pay', debtor: 'customer', amount_minor, ...extra });

/** The journal after `alter` went over every entry and the chain of hashes was recomputed: what anyone who can write the file can produce. */
function rehashed(text, alter) {
  let prev = null;
  return text.trimEnd().split('\n').map((line) => {
    const e = alter(JSON.parse(line));
    delete e.hash;
    if (prev) e.prev = prev;
    prev = hashOf(e);
    return JSON.stringify({ ...e, hash: prev });
  }).join('\n') + '\n';
}

test('AT-10: kill -9 mid-flow, restart, same state, flow continues to settlement', async (t) => {
  const [portA, portB] = [await freePort(), await freePort()];
  const [dirA, dirB] = [tmpDir('ompp-proc-a-'), tmpDir('ompp-proc-b-')];
  const urlA = `http://127.0.0.1:${portA}`;
  const urlB = `http://127.0.0.1:${portB}`;
  const procs = [];
  t.after(() => Promise.all(procs.map((p) => kill(p.child))));
  const up = async (name, port, dataDir, peers) => {
    const p = await spawnNode({ name, port, dataDir, peers });
    procs.push(p);
    return p;
  };

  let a = await up('alpha', portA, dirA, [urlB]);
  await up('beta', portB, dirB, [urlA]);
  const hanna = new Agent({ key: Key.generate(), home: urlA, name: 'hanna' });
  const paula = new Agent({ key: Key.generate(), home: urlB, name: 'paula' });
  await hanna.register({ display_name: 'Hanna' });
  await paula.register({ display_name: 'Paula' });
  const pub = await hanna.publish({ side: 'request', category: 'service.planning', title: 'Plan', units_total: 1, valid_until: inDays(30), price: { ...eur(200000), kind: 'ceiling' } }, { private: { details: 'kept across restarts' } });
  await adminSync(urlB);
  const to = a.info.node;

  // two milestones, each paid once it is accepted: 600 € after the concept, 900 € after the drawings
  const terms = {
    provider: paula.did, customer: hanna.did, title: 'Plan', units: 1, currency: 'EUR', rail: RAIL, cancellation: { by: 'either' },
    obligations: [
      deliver('concept', 'Structural concept'), pay('fee-concept', 60000, { after: ['concept'] }),
      deliver('drawings', 'Execution drawings', { after: ['concept'] }), pay('fee-drawings', 90000, { after: ['drawings'] }),
    ],
  };
  const bid = await paula.propose({ to, listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms });
  const acc = await hanna.accept({ thread_id: bid.thread_id, proposal_hash: bid.proposal_hash });
  const id = acc.contract_id;

  // before the kill the record holds facts of several kinds: the first milestone is delivered, accepted
  // and paid; Paula has proposed a change order that Hanna has not answered; Hanna has given a notice
  const d1 = await paula.deliver({ to, contract_id: id, obligation: 'concept', evidence: [{ kind: 'note', title: 'Concept', text: 'done' }] });
  await hanna.acceptDelivery({ contract_id: id, delivery_hash: d1.delivery_hash });
  const paid = await hanna.settle({ contract_id: id, obligation: 'fee-concept' });
  const change = await paula.amend({ to, contract_id: id, change: (x) => void x.obligations.push(deliver('site-visit', 'Site visit during the works', { after: ['drawings'] }), pay('fee-site-visit', 20000, { after: ['site-visit'] })) });
  const notice = await hanna.notify({ contract_id: id, obligation: 'drawings', text: 'The drawings are needed before the builder starts on site.' });
  const seen = await hanna.contract({ contract_id: id });
  assert.deepEqual(states(seen), { concept: 'accepted', 'fee-concept': 'settled', drawings: 'open', 'fee-drawings': 'pending' });
  assert.deepEqual([seen.status, seen.revision, seen.amendments.map((p) => p.status), seen.notices.length], ['active', 1, ['live'], 1]);
  assert.deepEqual([ob(seen, 'fee-concept').settlement.simulated, ob(seen, 'fee-concept').settlement.status], [true, 'settled']);

  // ── kill alpha without warning, right after it acknowledged the notice ──
  const before = await adminStatus(urlA);
  assert.equal(before.counts.contracts, 1);
  await kill(a.child, 'SIGKILL');
  await assert.rejects(fetch(urlA + '/healthz'));

  a = await up('alpha', portA, dirA, [urlB]);
  assert.equal(a.info.node, to, 'same identity');
  assert.equal(a.info.journal_seq, before.journal.seq);
  assert.equal(a.info.state_digest, before.state_digest, 'state after restart is identical, bit for bit');
  const after = await adminStatus(urlA);
  assert.equal(after.journal.head, before.journal.head);

  // every acknowledged message is still exactly once: retrying it returns the stored receipt.
  // That holds for the acceptance, for the payment instruction and for the last message before the kill
  for (const sent of [acc, paid, notice]) {
    const retry = await hanna.post(sent.envelope);
    assert.ok(retry.duplicate);
    assert.deepEqual(retry.receipt, sent.receipt);
  }
  // and for what came through the relay, asked of the host itself
  const retried = await paula.post(change.envelope, { url: urlA });
  assert.ok(retried.duplicate);
  assert.deepEqual(retried.receipt, change.receipt);
  // the retries added nothing, and a party is shown what it was shown before the kill:
  // obligation states, the one settlement record, the open change order, the notice
  assert.equal((await adminStatus(urlA)).state_digest, before.state_digest);
  assert.deepEqual(await hanna.contract({ contract_id: id }), seen);
  assert.equal((await hanna.privateSection({ listing_id: pub.listing_id })).private.details, 'kept across restarts');

  // ── the flow continues across the restart, through the other node ──
  // the change order that was open when the node died can still be accepted
  const amended = await hanna.acceptAmendment({ contract_id: id, proposal_hash: change.proposal_hash });
  assert.equal(amended.revision, 2);
  for (const [work, fee] of [['drawings', 'fee-drawings'], ['site-visit', 'fee-site-visit']]) {
    const d = await paula.deliver({ to, contract_id: id, obligation: work, evidence: [{ kind: 'note', title: work, text: 'done' }] });
    await hanna.acceptDelivery({ contract_id: id, delivery_hash: d.delivery_hash });
    await hanna.settle({ contract_id: id, obligation: fee });
  }
  const end = await paula.contract({ to, contract_id: id }); // the SDK verifies the record before it returns it
  assert.equal(end.status, 'complete');
  assert.deepEqual(states(end), { concept: 'accepted', 'fee-concept': 'settled', drawings: 'accepted', 'fee-drawings': 'settled', 'site-visit': 'accepted', 'fee-site-visit': 'settled' });
  assert.deepEqual([end.revision, end.totals.customer_owes_minor, end.amendments.map((p) => p.status), end.notices.length], [2, 170000, ['accepted'], 1]);
  assert.deepEqual(end.obligations.filter((o) => o.settlement).map((o) => [o.id, o.settlement.simulated, o.settlement.status]), [['fee-concept', true, 'settled'], ['fee-drawings', true, 'settled'], ['fee-site-visit', true, 'settled']]);
  assert.deepEqual(ob(end, 'fee-concept').settlement, ob(seen, 'fee-concept').settlement, 'the payment made before the kill was not made again');

  // ── a torn final write (crash while appending) is cut off; everything acknowledged survives ──
  const complete = await adminStatus(urlA);
  await kill(a.child, 'SIGKILL');
  const journal = join(dirA, 'journal.jsonl');
  copyFileSync(journal, journal + '.bak');
  appendFileSync(journal, '{"seq":' + (complete.journal.seq + 1) + ',"prev":"sha256:0000","at":"2026-');
  a = await up('alpha', portA, dirA, [urlB]);
  assert.equal(a.info.state_digest, complete.state_digest);
  assert.match(a.stderr(), /discarded \d+ bytes of an unfinished write/);

  // ── an altered journal is refused: the node will not start from a history that was edited ──
  await kill(a.child, 'SIGKILL');
  const original = readFileSync(journal, 'utf8');
  assert.ok(original.includes('"amount_minor":90000'));
  writeFileSync(journal, original.replace('"amount_minor":90000', '"amount_minor":90'));
  const refused = await spawnNode({ name: 'alpha', port: portA, dataDir: dirA }).then(
    (p) => (procs.push(p), null),
    (e) => e,
  );
  assert.ok(refused, 'the node must not start');
  assert.equal(refused.exitCode, 2);
  assert.match(refused.stderr, /refusing to start: journal line \d+: entry hash mismatch/);

  // even a consistently re-hashed forgery fails, because replay re-verifies the signature on every message
  writeFileSync(journal, rehashed(original, (entry) => JSON.parse(JSON.stringify(entry).replace('"amount_minor":90000', '"amount_minor":90'))));
  const refused2 = await spawnNode({ name: 'alpha', port: portA, dataDir: dirA }).then(
    (p) => (procs.push(p), null),
    (e) => e,
  );
  assert.ok(refused2, 'the node must not start from a re-hashed forgery either');
  assert.match(refused2.stderr, /refusing to start: journal seq \d+/);

  // restoring the true journal restores the node
  writeFileSync(journal, original);
  a = await up('alpha', portA, dirA, [urlB]);
  assert.equal(a.info.state_digest, complete.state_digest);
});

test('AT-10: a re-hashed journal is refused as well when the altered entry is the node\'s own settlement record', async (t) => {
  const dir = tmpDir('ompp-forged-');
  const nodes = await startNodes([{ name: 'alpha', dataDir: dir }]);
  let closed = false;
  t.after(() => closed || nodes.stop());
  const { alpha } = nodes;
  const hanna = await person(alpha, 'hanna');
  const sven = await person(alpha, 'sven');
  const pub = await sven.publish({ side: 'offer', category: 'goods', title: 'Paint', units_total: 1, valid_until: inDays(5), price: { ...eur(4000), kind: 'fixed' } });
  const p = await hanna.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: sven.did, customer: hanna.did, price: 4000, title: 'Paint' }) });
  const id = (await sven.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash })).contract_id;
  const d = await sven.deliver({ contract_id: id, evidence: [{ kind: 'note', title: 'shipped' }] });
  await hanna.acceptDelivery({ contract_id: id, delivery_hash: d.delivery_hash });
  await hanna.settle({ contract_id: id });
  const [url, digest] = [alpha.url, alpha.engine.digest()];
  nodes.stop();
  closed = true;

  // A settlement record is written by the node itself when the rail reports; no participant's signature covers it.
  // Whoever can write the journal can also recompute its chain of hashes, so the node's own signature on the
  // record is all that protects it (spec §15: the node refuses to start if any signature in the journal fails).
  const journal = join(dir, 'journal.jsonl');
  const original = readFileSync(journal, 'utf8');
  assert.equal(rehashed(original, (entry) => entry), original, 're-hashing alone reproduces the journal: the refusals below are about the record');
  let records = 0;
  const forged = (change) => rehashed(original, (entry) => {
    if (entry.kind !== 'internal') return entry;
    records++;
    change(entry.internal.settlement);
    return entry;
  });
  const startsFrom = (text) => {
    writeFileSync(journal, text);
    try {
      const node = OmppNode.open({ dataDir: dir, name: 'alpha', url, relayIntervalMs: 0, syncIntervalMs: 0 });
      const same = node.engine.digest() === digest;
      node.close();
      return same ? 'started, same state' : 'started, other state';
    } catch (e) {
      return 'refused: ' + e.message;
    }
  };
  const forgeries = {
    'presented as real money': (st) => void (st.simulated = false),
    'turned into a failure, so that a paid obligation is open again': (st) => void (st.status = 'failed'),
    'given another reference': (st) => void (st.reference = 'sim_00000000000000000000'),
  };
  const outcome = Object.fromEntries(Object.entries(forgeries).map(([what, change]) => [what, startsFrom(forged(change)).split(':')[0]]));
  assert.equal(records, 3, 'each forgery altered the one settlement record in the journal');
  assert.deepEqual(outcome, Object.fromEntries(Object.keys(forgeries).map((what) => [what, 'refused'])));
  assert.equal(startsFrom(original), 'started, same state', 'the true journal still starts the node');
});

test('a settlement interrupted between instruction and rail result is completed after restart', async (t) => {
  // A rail that does what the simulated rail does, except that it can be out of reach. It keeps what it was handed.
  let reachable = false;
  const handed = [];
  const flaky = { [RAIL]: { ...simulatedRail, async settle(given) {
    handed.push(given);
    if (!reachable) throw new Error('rail unreachable');
    return simulatedRail.settle(given);
  } } };
  const dir = tmpDir('ompp-rail-');
  const nodes = await startNodes([{ name: 'alpha', dataDir: dir, rails: flaky }]);
  let closed = false;
  t.after(() => closed || nodes.stop());
  const { alpha } = nodes;
  const hanna = await person(alpha, 'hanna');
  const sven = await person(alpha, 'sven');
  const pub = await sven.publish({ side: 'offer', category: 'goods', title: 'Paint', units_total: 1, valid_until: inDays(5), price: { ...eur(4000), kind: 'fixed' } });
  // two payments that become open together, so that one can be interrupted while the other is not touched
  const terms = {
    provider: sven.did, customer: hanna.did, title: 'Paint', units: 1, currency: 'EUR', rail: RAIL, cancellation: { by: 'either' },
    obligations: [deliver('paint', 'Paint, 10 litres'), pay('for-paint', 4000, { after: ['paint'] }), pay('for-carriage', 600, { after: ['paint'], what: 'carriage' })],
  };
  const p = await hanna.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms });
  const id = (await sven.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash })).contract_id;
  const d = await sven.deliver({ contract_id: id, evidence: [{ kind: 'note', title: 'shipped' }] });
  await hanna.acceptDelivery({ contract_id: id, delivery_hash: d.delivery_hash });
  const r = await hanna.settle({ contract_id: id, obligation: 'for-paint' });
  assert.deepEqual([r.receipt.result.obligation, r.receipt.result.state, r.receipt.result.attempt], ['for-paint', 'settling', 1]);
  let c = await hanna.contract({ contract_id: id });
  assert.deepEqual([c.status, states(c)], ['active', { paint: 'accepted', 'for-paint': 'settling', 'for-carriage': 'open' }], 'instruction recorded, rail did not answer');
  assert.deepEqual(c.obligations.map((o) => o.settlement), [null, null, null], 'no settlement record is invented');
  // the host recorded with the instruction exactly what it handed to the rail (spec §9.6)
  const instruction = r.receipt.message_hash;
  const kept = ob(c, 'for-paint').settling;
  assert.deepEqual(handed, [{ contract_id: id, obligation: 'for-paint', instruction, amount: eur(4000), payer: hanna.did, payee: sven.did }]);
  assert.deepEqual([kept.instruction, kept.terms_hash, kept.amount, kept.payer, kept.payee, kept.rail], [instruction, c.terms_hash, eur(4000), hanna.did, sven.did, RAIL]);
  // while the payment hangs the parties agree a date for the carriage, so the current terms are no longer the ones it was instructed under
  const dated = await sven.amend({ contract_id: id, change: (x) => void (x.obligations.find((o) => o.id === 'for-carriage').due = { within_days: 30 }) });
  await hanna.acceptAmendment({ contract_id: id, proposal_hash: dated.proposal_hash });
  const before = { digest: alpha.engine.digest(), seq: alpha.journal.seq };
  const [url, port] = [alpha.url, alpha.port];
  nodes.stop();
  closed = true;

  reachable = true;
  const again = OmppNode.open({ dataDir: dir, name: 'alpha', url, rails: flaky, relayIntervalMs: 0, syncIntervalMs: 0 });
  let server = null;
  t.after(() => {
    server?.close();
    server?.closeAllConnections();
    again.close();
  });
  assert.deepEqual([again.engine.digest(), again.journal.seq, handed.length], [before.digest, before.seq, 1], 'the journal replays to the interrupted state without calling the rail');
  ({ server } = await listen(again, { port }));
  again.start();
  await new Promise((res) => setTimeout(res, 100));

  // the interrupted payment, and only that one, was taken up again, with exactly what was recorded for it
  assert.equal(handed.length, 2);
  assert.deepEqual(handed[1], handed[0]);
  assert.equal(again.journal.seq, before.seq + 1, 'one rail report went into the journal');
  c = await hanna.contract({ contract_id: id });
  assert.deepEqual([c.status, c.revision, states(c)], ['active', 2, { paint: 'accepted', 'for-paint': 'settled', 'for-carriage': 'open' }]);
  assert.deepEqual(c.obligations.filter((o) => o.settlement).map((o) => o.id), ['for-paint'], 'exactly one settlement record');
  const st = ob(c, 'for-paint').settlement;
  assert.equal(st.reference, (await simulatedRail.settle({ instruction })).reference, 'the reference an uninterrupted run gives');
  assert.deepEqual([st.simulated, st.status, st.instruction, st.amount, st.payer, st.payee], [true, 'settled', instruction, eur(4000), hanna.did, sven.did]);
  assert.equal(st.terms_hash, kept.terms_hash, 'the terms in force when the payment was instructed');
  assert.notEqual(c.terms_hash, kept.terms_hash);

  // the other payment is instructed in its own time, and the contract ends as it would have without the interruption
  await hanna.settle({ contract_id: id });
  c = await hanna.contract({ contract_id: id });
  assert.deepEqual([c.status, states(c)], ['complete', { paint: 'accepted', 'for-paint': 'settled', 'for-carriage': 'settled' }]);
  assert.deepEqual(handed.map((h) => h.obligation), ['for-paint', 'for-paint', 'for-carriage']);
});
