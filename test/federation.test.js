// Two and three independent nodes: discovery, relay, privacy across nodes.
// Acceptance tests AT-01, AT-09, AT-11 of the requirements this was built to.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { startNodes, person, agentFor, termsFor, ob, eur, inDays, rejects, tmpDir, freePort, ADMIN } from './helpers.js';
import { OmppNode } from '../src/node/node.js';
import { listen } from '../src/node/server.js';
import { signObject, verifyObject, buildEnvelope } from '../src/core/envelope.js';
import { verifyContract, verifyListingRecord, Key } from '../src/sdk/client.js';

const states = (c) => Object.fromEntries(c.obligations.map((o) => [o.id, o.state]));

test('AT-01: vertical slice across two nodes, through the relay, to simulated settlement', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }]);
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const hanna = await person(alpha, 'hanna'); // customer, home: alpha
  const paula = await person(beta, 'paula'); // provider, home: beta
  const hannaAgent = agentFor(hanna, { limits: { currency: 'EUR', max_per_contract_minor: 150000, max_total_minor: 300000 } });

  // 1. request published on alpha by Hanna's agent, under her mandate
  const pub = await hannaAgent.publish({
    side: 'request', category: 'service.planning', title: 'Structural concept for opening a load-bearing wall', units_total: 1,
    valid_until: inDays(30), price: { ...eur(150000), kind: 'ceiling' }, region: { country: 'DE', area: 'Augsburg' },
  });

  // 2. beta indexes alpha's public feed; Paula finds the listing on her own node
  assert.equal((await paula.search({ q: 'load-bearing' })).items.length, 0, 'not visible before sync');
  const report = await beta.syncPeers();
  assert.deepEqual([report[0].accepted, report[0].rejected.length, report[0].error], [1, 0, null]);
  await alpha.syncPeers(); // alpha learns beta's key; not needed for this flow, but peers are mutual
  const item = (await paula.search({ q: 'load-bearing', side: 'request' })).items[0];
  assert.equal(item.origin, 'peer');
  assert.equal(item.host.did, alpha.did);
  assert.deepEqual(verifyListingRecord(item.record), []);
  assert.equal(item.summary.owner, hanna.did);
  assert.equal(item.summary.published_by_agent, true);

  // 3. Paula bids through beta: one delivery, then one payment of 1,600 €. beta relays to alpha.
  //    Two acknowledgements come back, and neither is an agreement (spec §1.1): the relay's
  //    (beta handed the message over) and the transport receipt (alpha recorded it).
  const to = item.host.did;
  const offer = (price) => termsFor({ provider: paula.did, customer: hanna.did, price, title: 'Structural concept' });
  const bid = await paula.propose({ to, listing_id: item.summary.listing_id, listing_hash: item.summary.listing_hash, terms: offer(160000) });
  assert.equal(bid.relay.status, 'delivered');
  assert.equal(bid.relay.via, beta.did);
  assert.equal(bid.receipt.node, alpha.did);
  assert.equal(bid.receipt.status, 'recorded');
  assert.ok(verifyObject(bid.receipt, alpha.did));
  assert.equal(alpha.engine.state.contracts.size, 0, 'a recorded proposal is not a contract');

  // 4. Hanna's agent cannot accept 1,600 € (limit 1,500 €); it counters at 1,400 €
  const over = await rejects(hannaAgent.accept({ thread_id: bid.thread_id, proposal_hash: bid.proposal_hash }), 'budget_exceeded');
  assert.equal(over.details.limit, 'per_contract');
  const counter = await hannaAgent.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: bid.thread_id, terms: offer(140000) });

  // 5. Paula sees the counter through the relay and accepts exactly that proposal. This is the
  //    commercial acceptance: it forms the contract, and says nothing about any delivery.
  const events = await paula.query('events.list', {}, { to });
  assert.deepEqual(events.items.map((e) => e.type), ['proposal.submitted', 'proposal.countered']);
  assert.equal(events.items[1].via_mandate, true);
  const acc = await paula.accept({ to, thread_id: bid.thread_id, proposal_hash: counter.proposal_hash });
  assert.equal(acc.relay.status, 'delivered');
  assert.deepEqual([acc.revision, acc.status, acc.listing_status], [1, 'active', 'closed']);
  const id = acc.contract_id;
  const read = () => paula.contract({ to, contract_id: id }); // through the relay; the SDK verifies the record before it returns it
  let c = await read();
  assert.deepEqual([c.status, states(c)], ['active', { work: 'open', payment: 'pending' }]);
  assert.deepEqual(c.totals, { currency: 'EUR', customer_owes_minor: 140000, provider_owes_minor: 0 });

  // 6. Paula delivers the work, with a stored document as evidence that Hanna can read
  const plan = await paula.putDocument({ to, bytes: 'SYNTHETIC structural concept, revision A', media_type: 'text/plain', title: 'Concept rev A' });
  const del = await paula.deliver({ to, contract_id: id, obligation: 'work', evidence: [{ kind: 'document', title: plan.title, hash: plan.hash, media_type: plan.media_type, size: plan.size, stored: true }] });
  assert.deepEqual([del.obligation, del.state, del.attempt], ['work', 'delivered', 1]);
  assert.equal((await hanna.getDocument({ hash: plan.hash })).bytes.toString(), 'SYNTHETIC structural concept, revision A');
  assert.deepEqual(states(await read()), { work: 'delivered', payment: 'pending' });

  // 7. Hanna's agent accepts the deliverable. That opens the payment; it moves no money.
  const ok = await hannaAgent.acceptDelivery({ contract_id: id, delivery_hash: del.delivery_hash });
  assert.deepEqual([ok.receipt.result.obligation, ok.receipt.result.state, ok.receipt.result.contract_status], ['work', 'accepted', 'active']);
  c = await read();
  assert.deepEqual([c.status, states(c), ob(c, 'payment').settlement], ['active', { work: 'accepted', payment: 'open' }, null]);

  // 8. the agent instructs the payment; the simulated rail reports at once
  const paid = await hannaAgent.settle({ contract_id: id });
  assert.deepEqual([paid.receipt.result.obligation, paid.receipt.result.state, paid.receipt.result.attempt], ['payment', 'settling', 1]);

  // then: the contract on alpha is complete, and everything in it verifies independently
  c = await read();
  assert.equal(c.status, 'complete');
  assert.deepEqual(states(c), { work: 'accepted', payment: 'settled' });
  assert.deepEqual(verifyContract(c), []);
  assert.equal(c.host, alpha.did);
  assert.equal(c.revision, 1);
  assert.deepEqual(c.totals, { currency: 'EUR', customer_owes_minor: 140000, provider_owes_minor: 0 });
  assert.equal(ob(c, 'payment').amount_minor, 140000);
  // who agreed to what: the agent's counter under Hanna's mandate, and Paula's own acceptance of exactly it
  assert.equal(c.proposal.from, hannaAgent.did, 'the accepted proposal was the agent\'s counter');
  assert.equal(c.proposal.on_behalf_of, hanna.did);
  assert.deepEqual([c.acceptance.type, c.acceptance.from, c.acceptance.body.proposal_hash], ['proposal.accept', paula.did, counter.proposal_hash]);
  assert.equal((await hannaAgent.query('mandate.usage')).committed_minor, 140000, 'what the agent agreed to counts against its mandate');
  // who accepted the work: a different message, about exactly this delivery
  const delivered = ob(c, 'work').deliveries[0];
  assert.deepEqual([delivered.hash, delivered.status, delivered.accepted_by], [del.delivery_hash, 'accepted', 'creditor']);
  assert.deepEqual([delivered.review.type, delivered.review.from, delivered.review.on_behalf_of], ['delivery.accept', hannaAgent.did, hanna.did]);
  // what was paid: one settlement record, on the payment, signed by the host and marked as simulated
  const st = ob(c, 'payment').settlement;
  assert.deepEqual(c.obligations.filter((o) => o.settlement).map((o) => o.id), ['payment']);
  assert.deepEqual([st.obligation, st.simulated, st.status, st.payer, st.payee], ['payment', true, 'settled', hanna.did, paula.did]);
  assert.deepEqual(st.amount, eur(140000));
  assert.equal(st.instruction, paid.receipt.message_hash, 'the record names the instruction it executes');
  assert.ok(verifyObject(st, alpha.did));

  // the two nodes share no state: alpha holds the business state, beta only its relay log
  assert.equal(alpha.engine.state.contracts.size, 1);
  assert.equal(beta.engine.state.contracts.size, 0);
  assert.equal(beta.engine.state.listings.size, 0);
  assert.ok(beta.relay.size >= 3);
  assert.notEqual(alpha.dataDir, beta.dataDir);
  const status = await paula.relayStatus(bid.envelope.id);
  assert.equal(status.receipt.message_id, bid.envelope.id);

  // a participant may also skip the relay and talk to the host directly
  const direct = await paula.query('contracts.list', {}, { to, direct: alpha.url });
  assert.equal(direct.items.length, 1);
  assert.deepEqual([direct.items[0].contract_id, direct.items[0].status], [id, 'complete']);
});

test('AT-09: private data never reaches discovery; access is granted and revoked explicitly', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }]);
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const hanna = await person(alpha, 'hanna');
  const emre = await person(beta, 'emre');
  const rival = await person(beta, 'rival');
  const M1 = 'MARKER-ADDRESS-7f3a';
  const M2 = 'MARKER-DOCUMENT-91c2';
  const M3 = 'MARKER-BID-55e0';

  const doc = await hanna.putDocument({ bytes: `floor plan ${M2}`, media_type: 'text/plain', title: 'Floor plan' });
  const pub = await hanna.publish(
    { side: 'request', category: 'service.review', title: 'Review of a renovation plan', summary: 'Details on request.', units_total: 1, valid_until: inDays(20), region: { country: 'DE' } },
    { private: { details: `Site: ${M1}, 86150 Augsburg`, documents: [doc] } },
  );
  await beta.syncPeers();
  await alpha.syncPeers();
  const to = alpha.did;
  const p1 = await emre.propose({ to, listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: emre.did, customer: hanna.did, price: 90000, title: `Review, ${M3}`, extra: { notes: M3 } }) });
  await rival.propose({ to, listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: rival.did, customer: hanna.did, price: 80000 }) });

  // everything any node serves without authentication, plus beta's index on disk
  const publicText = [];
  for (const n of [alpha, beta]) {
    for (const path of ['/.well-known/ompp', '/ompp/v0/listings?status=any', '/ompp/v0/listings?scope=local&status=any', '/ompp/v0/feed', `/ompp/v0/listings/${pub.listing_id}`, '/']) {
      publicText.push(await (await fetch(n.url + path)).text());
    }
  }
  publicText.push(readFileSync(join(beta.dataDir, 'federation.json'), 'utf8'));
  for (const marker of [M1, M2, M3]) assert.ok(!publicText.some((txt) => txt.includes(marker)), `${marker} leaked into public data`);
  assert.ok(publicText[1].includes(pub.private_commitment ?? 'private_commitment'), 'the public record carries only the commitment');
  // the relay never stores documents; beta has none
  assert.deepEqual(readdirSync(join(beta.dataDir, 'blobs')), []);

  // bidders see neither each other's bids nor that the other exists
  const rivalThreads = await rival.query('threads.list', {}, { to });
  assert.equal(rivalThreads.items.length, 1);
  assert.ok(!JSON.stringify(rivalThreads).includes(M3));
  await rejects(rival.thread({ to, thread_id: p1.thread_id }), 'forbidden');
  assert.ok(!JSON.stringify(await rival.query('events.list', {}, { to })).includes(emre.did));

  // before a grant: nothing
  await rejects(emre.privateSection({ to, listing_id: pub.listing_id }), 'forbidden');
  await rejects(emre.getDocument({ to, hash: doc.hash }), 'forbidden');

  // request → grant → read, verified against the public commitment and the document hash
  await emre.requestAccess({ to, listing_id: pub.listing_id, note: 'I would like to see the plan before bidding.' });
  const pending = await hanna.query('access.list', { listing_id: pub.listing_id });
  assert.deepEqual(pending.requests.map((r) => r.from), [emre.did]);
  await hanna.grantAccess({ listing_id: pub.listing_id, grantee: emre.did });
  const priv = await emre.privateSection({ to, listing_id: pub.listing_id });
  assert.ok(priv.private.details.includes(M1));
  assert.ok((await emre.getDocument({ to, hash: doc.hash })).bytes.toString().includes(M2));
  await rejects(rival.privateSection({ to, listing_id: pub.listing_id }), 'forbidden');
  await rejects(rival.getDocument({ to, hash: doc.hash }), 'forbidden');

  // a private section that does not match its commitment is refused at publish time
  const body = { revision: 1, side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(3), private_commitment: 'sha256:' + '00'.repeat(32) };
  assert.equal((await hanna.send('listing.publish', body, { sidecar: { private: { salt: 'AAAAAAAAAAAAAAAAAAAAAA', details: 'other' } } })).error.code, 'commitment_mismatch');
  assert.equal((await hanna.send('listing.publish', body)).error.code, 'commitment_mismatch');
  const noCommit = { ...body };
  delete noCommit.private_commitment;
  assert.equal((await hanna.send('listing.publish', noCommit, { sidecar: { private: { salt: 'AAAAAAAAAAAAAAAAAAAAAA' } } })).error.code, 'commitment_mismatch');
  // a document whose content does not match its hash is refused
  assert.equal((await hanna.send('blob.put', { hash: doc.hash, size: 3, media_type: 'text/plain' }, { sidecar: { content_b64: Buffer.from('abc').toString('base64') } })).error.code, 'blob_mismatch');

  // revoke → nothing again
  await hanna.revokeAccess({ listing_id: pub.listing_id, grantee: emre.did });
  await rejects(emre.privateSection({ to, listing_id: pub.listing_id }), 'forbidden');
  await rejects(emre.getDocument({ to, hash: doc.hash }), 'forbidden');
  await rejects(hanna.revokeAccess({ listing_id: pub.listing_id, grantee: emre.did }), 'not_found');
});

test('AT-11a: a relay queues for an offline node, survives its own restart, and delivers later', async (t) => {
  const dirA = tmpDir('ompp-alpha-');
  const dirB = tmpDir('ompp-beta-');
  const nodes = await startNodes([{ name: 'alpha', dataDir: dirA }, { name: 'beta', dataDir: dirB }], { pinPeers: true });
  let { alpha, beta } = nodes;
  const down = (n) => {
    n.server.close();
    n.server.closeAllConnections();
    n.close();
  };
  t.after(() => {
    for (const n of [alpha, beta]) if (!n.closed) down(n);
  });
  const alphaDid = alpha.did;
  const [portA, portB] = [alpha.port, beta.port];
  const urlA = alpha.url;
  const urlB = beta.url;
  const hanna = await person(alpha, 'hanna');
  const paula = await person(beta, 'paula');
  const pub = await hanna.publish({ side: 'request', category: 'service.planning', title: 'Plan', units_total: 1, valid_until: inDays(30) });
  await beta.syncPeers();

  // alpha goes away (process gone: server closed, node closed)
  down(alpha);

  // discovery still works from beta's index; the bid is queued, not lost and not faked
  const item = (await paula.search({ q: 'plan' })).items[0];
  const env = buildEnvelope({ key: paula.key, type: 'proposal.submit', aud: alphaDid, ttlSeconds: 3600, body: { listing_id: pub.listing_id, listing_hash: item.summary.listing_hash, seq: 1, supersedes: null, terms: termsFor({ provider: paula.did, customer: hanna.did, price: 100000 }), valid_until: inDays(3) } });
  const queued = await paula.post(env);
  assert.equal(queued.http, 202);
  assert.equal(queued.receipt, null, 'no receipt: nobody has processed the message yet');
  assert.equal(queued.relay.status, 'queued');
  assert.equal((await paula.relayStatus(env.id)).status, 'queued');
  // retrying while queued does not create a second entry
  const again = await paula.post(env);
  assert.equal(again.relay.status, 'queued');
  assert.equal([...beta.relay.values()].length, 1);
  // queries cannot be queued; they fail visibly
  await rejects(paula.query('threads.list', {}, { to: alphaDid }), 'relay_unavailable');

  // beta itself restarts while the message is still queued
  down(beta);
  beta = OmppNode.open({ dataDir: dirB, name: 'beta', url: urlB, peers: [urlA], relayIntervalMs: 0, syncIntervalMs: 0, relayTimeoutMs: 1500 });
  beta.server = (await listen(beta, { port: portB, adminToken: ADMIN })).server;
  assert.equal((await paula.relayStatus(env.id)).status, 'queued', 'the queue survived the restart');
  assert.equal(beta.routes.get(alphaDid).url, urlA, 'so did the pinned route');
  await beta.pumpRelay(); // alpha still down: stays queued
  assert.equal((await paula.relayStatus(env.id)).status, 'queued');

  // alpha comes back from its own journal
  alpha = OmppNode.open({ dataDir: dirA, name: 'alpha', url: urlA, relayIntervalMs: 0, syncIntervalMs: 0 });
  alpha.server = (await listen(alpha, { port: portA, adminToken: ADMIN })).server;
  assert.equal(alpha.did, alphaDid);
  assert.equal(alpha.engine.state.threads.size, 0);
  await beta.pumpRelay();
  const done = await paula.relayStatus(env.id);
  assert.equal(done.status, 'delivered');
  assert.equal(done.receipt.status, 'recorded');
  assert.ok(verifyObject(done.receipt, alphaDid));
  assert.equal(alpha.engine.state.threads.size, 1);
  // a late retry by the client returns the same receipt, and alpha has still only one proposal
  const late = await paula.post(env);
  assert.deepEqual(late.receipt, done.receipt);
  assert.equal((await hanna.query('threads.list')).items[0].proposals, 1);

  // a queued message that expires before the host returns is reported as expired, never delivered
  down(alpha);
  const brief = buildEnvelope({ key: paula.key, type: 'proposal.withdraw', aud: alphaDid, ttlSeconds: 1, body: { thread_id: done.receipt.result.thread_id, proposal_hash: done.receipt.result.proposal_hash } });
  assert.equal((await paula.post(brief)).relay.status, 'queued');
  await new Promise((r) => setTimeout(r, 1100));
  await beta.pumpRelay();
  assert.equal((await paula.relayStatus(brief.id)).status, 'expired');

});

test('AT-11b: an index only shows what it can prove; forged feed entries are dropped', async (t) => {
  const nodes = await startNodes([{ name: 'alpha', peers: [] }, { name: 'mallory', peers: [] }, { name: 'index', peers: ['alpha', 'mallory'] }]);
  t.after(nodes.stop);
  const { alpha, mallory, index } = nodes;
  const hanna = await person(alpha, 'hanna');
  const pub = await hanna.publish({ side: 'offer', category: 'goods', title: 'Genuine listing', units_total: 1, valid_until: inDays(9), price: { ...eur(5000), kind: 'fixed' } });
  const genuine = alpha.feed().items[0];
  const mal = await person(mallory, 'mal');
  await mal.publish({ side: 'offer', category: 'goods', title: 'Mallory\'s own listing', units_total: 1, valid_until: inDays(9) });
  const own = mallory.feed().items[0];

  const resign = (record) => signObject({ ...record, node: mallory.did }, mallory.key);
  const forged = {
    'stolen: copied from alpha, re-signed by mallory': resign(genuine),
    'altered: title changed after the owner signed': resign({ ...own, listing_id: 'lst_aaaaaaaaaaaaaaaaaaaaaaaa', envelope: { ...own.envelope, body: { ...own.envelope.body, title: 'FREE GOLD' } } }),
    'wrong owner named': resign({ ...own, listing_id: 'lst_bbbbbbbbbbbbbbbbbbbbbbbb', owner: hanna.did }),
    'host signature missing': { ...own, listing_id: 'lst_cccccccccccccccccccccccc' },
    'attached to a foreign listing id': resign({ ...own, listing_id: 'lst_dddddddddddddddddddddddd' }),
    'not a listing at all': resign({ ...own, listing_id: 'lst_eeeeeeeeeeeeeeeeeeeeeeee', envelope: buildEnvelope({ key: mal.key, type: 'listing.withdraw', aud: mallory.did, body: { listing_id: own.listing_id } }) }),
  };
  mallory.feed = (after) => ({ node: mallory.did, items: after >= 99 ? [] : [own, ...Object.values(forged)], next: 99, head: 99 });

  const report = await index.syncPeers();
  const m = report.find((r) => r.did === mallory.did);
  assert.equal(m.accepted, 1);
  assert.equal(m.rejected.length, Object.keys(forged).length);
  assert.deepEqual(m.rejected.map((r) => r.reason), [
    'listing was published to a different host',
    'owner signature does not verify',
    'owner differs from the signer of the listing',
    'host signature does not verify',
    'listing id does not belong to the embedded listing',
    'embedded message is not a listing',
  ]);
  const visible = (await (await fetch(index.url + '/ompp/v0/listings')).json()).items;
  assert.deepEqual(visible.map((i) => i.summary.title).sort(), ['Genuine listing', 'Mallory\'s own listing']);
  assert.ok(!JSON.stringify(visible).includes('FREE GOLD'));
  assert.equal(visible.find((i) => i.summary.title === 'Genuine listing').host.did, alpha.did);

  // pure index: no listings of its own, yet a participant registered there can transact with alpha through it
  assert.equal(index.engine.state.listings.size, 0);
  const tara = await person(index, 'tara');
  const item = (await tara.search({ q: 'genuine' })).items[0];
  const p = await tara.propose({ to: item.host.did, listing_id: pub.listing_id, listing_hash: item.summary.listing_hash, terms: termsFor({ provider: hanna.did, customer: tara.did, price: 5000 }) });
  assert.equal(p.relay.via, index.did);
  assert.equal(p.receipt.node, alpha.did);
  // status changes propagate with the next sync
  const { contract_id } = await hanna.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  await index.syncPeers();
  assert.equal((await tara.search({ q: 'genuine', status: 'any' })).items[0].summary.status, 'closed');
  assert.equal((await tara.search({ q: 'genuine' })).items.length, 0);
  // in both directions: the parties end the contract by amendment, the unit returns, the listing is found again
  const ending = await tara.amend({ to: alpha.did, contract_id, change: (x) => void Object.assign(x, { obligations: [], units: 0 }) });
  await hanna.acceptAmendment({ contract_id, proposal_hash: ending.proposal_hash });
  await index.syncPeers();
  const back = (await tara.search({ q: 'genuine' })).items[0].summary;
  assert.deepEqual([back.status, back.units_available], ['open', 1]);
});

test('AT-11c: a peer presenting a different key than the pinned one is refused', async (t) => {
  const nodes = await startNodes([{ name: 'alpha', peers: [] }]);
  t.after(nodes.stop);
  const { alpha } = nodes;
  const hanna = await person(alpha, 'hanna');
  await hanna.publish({ side: 'offer', category: 'goods', title: 'Thing', units_total: 1, valid_until: inDays(9) });

  const dir = tmpDir('ompp-pin-');
  const port = await freePort();
  const wrongKey = Key.generate().did;
  const pinned = OmppNode.open({ dataDir: dir, name: 'pinned', url: `http://127.0.0.1:${port}`, peers: [{ url: alpha.url, did: wrongKey }], relayIntervalMs: 0, syncIntervalMs: 0 });
  t.after(() => pinned.close());
  const report = await pinned.syncPeers();
  assert.match(report[0].error, /is pinned/);
  assert.equal(report[0].accepted, 0);
  assert.equal(pinned.listListings().count, 0);
  assert.ok(!pinned.routes.has(alpha.did), 'no route to a node whose key was not the pinned one');

  // first contact pins the key; a later change of key at the same URL is refused too
  const dir2 = tmpDir('ompp-pin-');
  const tofu = OmppNode.open({ dataDir: dir2, name: 'tofu', url: `http://127.0.0.1:${port}`, peers: [alpha.url], relayIntervalMs: 0, syncIntervalMs: 0 });
  assert.equal((await tofu.syncPeers())[0].accepted, 1);
  tofu.close();
  assert.ok(existsSync(join(dir2, 'federation.json')));
  assert.throws(() => OmppNode.open({ dataDir: dir2, name: 'tofu', url: `http://127.0.0.1:${port}`, peers: [{ url: alpha.url, did: wrongKey }] }), /differs from the key pinned earlier/);
  const reopened = OmppNode.open({ dataDir: dir2, name: 'tofu', url: `http://127.0.0.1:${port}`, peers: [alpha.url], relayIntervalMs: 0, syncIntervalMs: 0 });
  t.after(() => reopened.close());
  assert.equal(reopened.fed.peers[alpha.url].did, alpha.did);
  assert.equal(reopened.listListings().count, 1, 'the index is durable');
});
