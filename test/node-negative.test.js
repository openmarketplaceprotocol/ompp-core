// What the node must refuse from peers, relays and its own disk, and how search narrows.
// Each case is one lie or fault; everything else about it is valid.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startNodes, person, agentFor, eur, inDays, rejects, termsFor, tmpDir, ob } from './helpers.js';
import { OmppNode } from '../src/node/node.js';
import { Key } from '../src/sdk/client.js';
import { signObject, buildEnvelope, contentHash } from '../src/core/envelope.js';
import { hashOf } from '../src/core/canonical.js';

const listing = (extra = {}) => ({ revision: 1, side: 'offer', category: 'goods', title: 'x', units_total: 1, valid_until: inDays(5), ...extra });

test('index: every way a feed record can be false is refused, with its reason', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const [peer, owner, other] = [Key.generate(), Key.generate(), Key.generate()];
  const make = (change = {}, status = {}, { key = owner, host = peer } = {}) => {
    const env = buildEnvelope({ key, type: 'listing.publish', aud: peer.did, body: listing(), ...change });
    const hash = contentHash(env);
    return signObject({ ompp: '0.1', object: 'listing-status', node: peer.did, listing_id: 'lst_' + hash.slice(7, 31), listing_hash: hash, revision: 1, owner: key.did, status: 'open', units_available: 1, updated_seq: 1, as_of: new Date().toISOString(), envelope: env, ...status }, host);
  };
  assert.equal(alpha.verifyPeerRecord(make(), peer.did), null);
  const agent = Key.generate();
  const m = signObject({ ompp: '0.1', object: 'mandate', principal: owner.did, agent: agent.did, scopes: ['listing:write'], not_before: inDays(-1), expires_at: inDays(1) }, owner);
  const lies = {
    'does not match the schema': make({}, { status: 'fine' }),
    'not a real point in time': make({}, { as_of: '2027-02-30T00:00:00Z' }),
    'names a different host': make({}, { node: other.did }),
    'host signature does not verify': make({}, {}, { host: other }),
    'not a listing': make({ type: 'listing.withdraw', body: { listing_id: 'lst_000000000000000000000000' } }),
    'published to a different host': make({ aud: other.did }),
    'owner signature does not verify': (() => { const r = make(); r.envelope.body.title = 'y'; return signObject({ ...r, listing_hash: contentHash(r.envelope), listing_id: 'lst_' + contentHash(r.envelope).slice(7, 31), sig: undefined }, peer); })(),
    'mandate on the listing does not verify': make({ mandate: { ...m, scopes: ['read'] } }, { owner: owner.did }, { key: agent }),
    'owner differs': make({}, { owner: other.did }),
    'hash differs': make({}, { listing_hash: 'sha256:' + '00'.repeat(32) }),
    'body does not match the schema': make({ body: { ...listing(), title: '' } }),
    'id does not belong': make({}, { listing_id: 'lst_000000000000000000000000' }),
    'revision differs': make({}, { revision: 2 }),
    'addressed to named parties': make({ body: listing({ visibility: 'addressed' }) }),
  };
  for (const [why, record] of Object.entries(lies)) assert.match(String(alpha.verifyPeerRecord(record, peer.did)), new RegExp(why), why);
});

test('peers: a descriptor or feed that is not what it should be is reported and nothing is indexed', async (t) => {
  const answers = {};
  const url = 'http://127.0.0.1:9';
  const key = Key.generate();
  const nodeKey = Key.generate();
  const node = OmppNode.open({ dataDir: tmpDir('ompp-peer-'), name: 'n', url: 'http://127.0.0.1:8', key: nodeKey, peers: [url], relayIntervalMs: 0, syncIntervalMs: 0,
    fetchImpl: async (u) => { const a = answers[String(u).includes('well-known') ? 'descriptor' : 'feed']; return new Response(JSON.stringify(a?.body ?? a), { status: a?.status ?? 200 }); } });
  t.after(() => node.close());
  const good = (k) => signObject({ ...(({ sig, ...d }) => d)(node.descriptor()), node: k.did, url }, k); // eslint-disable-line no-unused-vars
  const says = async (descriptor, feed) => {
    Object.assign(answers, { descriptor, feed });
    const [r] = await node.syncPeers();
    assert.equal(Object.keys(node.fed.index).length, 0);
    return r.error;
  };
  assert.match(await says({ status: 503, body: {} }), /HTTP 503/);
  assert.match(await says({ hello: 1 }), /does not match the schema/);
  assert.match(await says({ ...good(key), name: 'altered' }), /signature does not verify/);
  assert.match(await says(good(node.key)), /this node itself/);
  assert.match(await says(good(key), { node: Key.generate().did, items: [] }), /malformed or from a different node/);
  assert.match(await says(good(key), { node: key.did, items: 'many' }), /malformed/);
  assert.equal(await says(good(key), { node: key.did, items: [], next: 0 }), null);
  assert.match(await says(good(Key.generate()), { node: key.did, items: [] }), /is pinned/);
});

test('relay: for registered participants only, one content per id, and off when the operator says so', async (t) => {
  const { alpha, beta, stop } = await startNodes([{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma', policies: { relay: 'off' } }], { pinPeers: true });
  t.after(stop);
  const known = await person(alpha, 'known');
  const unknown = await person(alpha, 'unknown', { register: false });
  await rejects(unknown.must('participant.register', {}, { to: beta.did }), 'wrong_audience');
  assert.ok((await known.send('participant.register', {}, { to: beta.did, id: 'm-same-id-0001' })).ok);
  assert.equal((await known.send('participant.register', { display_name: 'other' }, { to: beta.did, id: 'm-same-id-0001' })).error.code, 'id_reuse_conflict');
  const far = await person({ url: (await known.query('peers.list')).items.find((p) => p.name === 'gamma').url }, 'far');
  assert.equal((await far.send('participant.register', {}, { to: beta.did })).error.code, 'wrong_audience');
});

test('journal: a forged receipt, result or relayed message stops the node from starting', async () => {
  const dirs = [tmpDir('ompp-j-'), tmpDir('ompp-j-')];
  const { alpha, beta, stop } = await startNodes([{ name: 'alpha', dataDir: dirs[0] }, { name: 'beta', dataDir: dirs[1] }], { pinPeers: true });
  const p = await person(alpha, 'p');
  await p.publish(listing());
  await p.must('participant.register', {}, { to: beta.did }); // relayed: alpha records the message and beta's receipt
  const [file, key] = [join(dirs[0], 'journal.jsonl'), alpha.key];
  stop();
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const open = () => OmppNode.open({ dataDir: dirs[0], name: 'alpha', url: alpha.url, relayIntervalMs: 0, syncIntervalMs: 0 });
  open().close();
  const forged = (kind, change) => {
    const copy = structuredClone(lines);
    change(copy.findLast(kind));
    let prev = null;
    for (const e of copy) { // the whole chain is computed again, as somebody with disk access would
      if (prev !== null) e.prev = prev;
      delete e.hash;
      e.hash = hashOf(e);
      prev = e.hash;
    }
    writeFileSync(file, copy.map((e) => JSON.stringify(e)).join('\n') + '\n');
  };
  const message = (e) => e.kind === 'message';
  const relay = (op) => (e) => e.kind === 'relay' && e.op === op;
  const stranger = Key.generate();
  for (const [what, kind, change, why] of [
    ['receipt by another key', message, (e) => (e.receipt = signObject({ ...e.receipt, sig: undefined }, stranger)), /not signed by this node/],
    ['another result, signed by the node', message, (e) => (e.receipt = signObject({ ...e.receipt, result: { ...e.receipt.result, listing_id: 'lst_000000000000000000000000' }, sig: undefined }, key)), /different result/],
    ['altered relayed message', relay('enqueue'), (e) => (e.envelope.body = { display_name: 'x' }), /does not verify against its sender/],
    ['altered stored receipt', relay('done'), (e) => (e.receipt.result = {}), /does not verify against the addressed node/],
    ['unknown entry', message, (e) => (e.kind = 'other'), /unknown entry kind/],
  ]) {
    forged(kind, change);
    assert.throws(open, why, what);
  }
});

test('settlement: a rail that is gone leaves the payment waiting, and one that is back completes it', async () => {
  const dataDir = tmpDir('ompp-rail-');
  const RAIL = 'https://openmarketplaceprotocol.org/rails/simulated';
  const silent = { [RAIL]: { id: RAIL, simulated: true, settle: async () => { throw new Error('no outcome'); } } };
  const { alpha, stop } = await startNodes([{ name: 'alpha', dataDir, rails: silent }]);
  alpha.log = () => {};
  const [seller, buyer] = [await person(alpha, 'seller'), await person(alpha, 'buyer')];
  const pub = await seller.publish(listing());
  const p = await buyer.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: seller.did, customer: buyer.did, price: 100 }) });
  const { contract_id } = await seller.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  const d = await seller.deliver({ contract_id, evidence: [{ kind: 'note', title: 'x' }] });
  await buyer.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
  await buyer.settle({ contract_id });
  stop();
  const state = async (rails) => {
    const logged = [];
    const node = OmppNode.open({ dataDir, name: 'alpha', url: alpha.url, relayIntervalMs: 0, syncIntervalMs: 0, rails, log: (...x) => logged.push(x.join(' ')) });
    await node.start();
    await new Promise((r) => setTimeout(r, 20));
    const s = ob(node.engine.state.contracts.get(contract_id), 'payment').state;
    node.close();
    return [s, logged.some((l) => l.includes('no longer configured'))];
  };
  assert.deepEqual(await state({}), ['settling', true]);
  assert.deepEqual(await state(undefined), ['settled', false]);
});

test('search: every filter narrows, and they combine', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const [a, b] = [await person(alpha, 'a'), await person(alpha, 'b')];
  // a profile this node does not offer: its data is carried as it is, and a search can still ask for listings that name it
  const LABELLED = 'https://openmarketplaceprotocol.org/example-profiles/labelled/0.1';
  await a.publish(listing({ title: 'Steel beam', category: 'goods.steel', price: { ...eur(500), kind: 'fixed' }, region: { country: 'DE', area: 'Augsburg' }, profiles: { [LABELLED]: { colour: 'green' } } }));
  await b.publish(listing({ title: 'Oak beam', category: 'goods.wood', side: 'request', price: { ...eur(900), kind: 'ceiling' }, region: { country: 'AT' } }));
  await agentFor(b, {}).publish(listing({ title: 'Advice', category: 'service' }));
  const find = async (q) => (await a.search(q)).items.map((i) => i.summary.title).sort();
  for (const [q, want] of [
    [{}, ['Advice', 'Oak beam', 'Steel beam']], [{ q: 'beam' }, ['Oak beam', 'Steel beam']], [{ q: 'beam augsburg' }, ['Steel beam']], [{ side: 'request' }, ['Oak beam']],
    [{ category: 'goods' }, ['Oak beam', 'Steel beam']], [{ category: 'goods.st' }, []], [{ country: 'DE' }, ['Steel beam']], [{ owner: b.did }, ['Advice', 'Oak beam']],
    [{ host: b.did }, []], [{ profile: LABELLED }, ['Steel beam']], [{ max_price: 600 }, ['Steel beam']], [{ min_price: 600 }, ['Oak beam']], [{ status: 'closed' }, []], [{ limit: 1, q: 'beam', owner: a.did }, ['Steel beam']],
  ]) assert.deepEqual(await find(q), want, JSON.stringify(q));
});
