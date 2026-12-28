// One regression test per finding of the last independent review before a release decision:
// durability, conflicts of interest, plans under a bid, budget and mandate, direct contact
// Each reproduces the fault as reported.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, rmdirSync, readdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startNodes, spawnNode, kill, freePort, person, agentFor, termsFor, inDays, rejects, fakeClock, tmpDir, ob, ALL_SCOPES } from './helpers.js';
import { Agent, Key, verifyContract, verifyListingRecord, sha256 } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';
import { Journal } from '../src/node/journal.js';
import { writeWhole, lockDirectory } from '../src/node/files.js';
import { signObject, contentHash, buildEnvelope, buildMandate } from '../src/core/envelope.js';

const note = [{ kind: 'note', title: 'x' }];
const DAY = 86_400_000;
const limits = (per, total = per) => ({ currency: 'EUR', max_per_contract_minor: per, max_total_minor: total });
const publish = (who, extra = {}, o) => who.publish({ side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5, who.clock()), ...extra }, o);
const bid = (who, pub, owner, price = 1000, extra) => who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: who.principal, customer: owner.principal, price, extra }) });
const cite = (p) => ({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
const reopen = (dataDir, url, extra = {}) => OmppNode.open({ dataDir, name: 'alpha', url, relayIntervalMs: 0, syncIntervalMs: 0, ...extra });
async function world(t, spec = {}, options = {}) {
  const nodes = await startNodes([{ name: 'alpha', ...spec }], options);
  t.after(nodes.stop);
  nodes.alpha.log = () => {}; // faults are caused on purpose here
  const [owner, maker, other] = [await person(nodes.alpha, 'owner', options), await person(nodes.alpha, 'maker', options), await person(nodes.alpha, 'other', options)];
  const contract = async (price = 1000, extra) => (await owner.accept(cite(await bid(maker, await publish(owner), owner, price, extra)))).contract_id;
  return { nodes, alpha: nodes.alpha, owner, maker, other, contract };
}
/** Replace a method for the duration of one test. */
const stub = (t, target, name, fn) => {
  const real = target[name];
  const undo = () => (target[name] = real);
  target[name] = function (...args) { return fn.call(this, () => real.apply(this, args), ...args); };
  t.after(undo);
  return undo;
};
const full = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };

// ───────────────────────────── durability ─────────────────────────────

test('durability: a document that cannot be written is not on record, leaves nothing behind, and can be sent again', async (t) => {
  const dataDir = tmpDir('ompp-blob-');
  const { alpha, owner } = await world(t, { dataDir });
  const bytes = 'SYNTHETIC plan';
  const inTheWay = join(dataDir, 'blobs', sha256(Buffer.from(bytes)).slice(7) + '.tmp');
  mkdirSync(inTheWay); // no file can be opened under this name
  const [seq, digest] = [alpha.journal.seq, alpha.engine.digest()];
  await assert.rejects(owner.putDocument({ bytes, media_type: 'text/plain' }));
  assert.deepEqual([alpha.journal.seq, alpha.engine.digest()], [seq, digest], 'not recorded, not applied');
  rmdirSync(inTheWay);
  const doc = await owner.putDocument({ bytes, media_type: 'text/plain' });
  assert.equal((await owner.getDocument({ hash: doc.hash })).bytes.toString(), bytes);
  const after = alpha.engine.digest();
  alpha.close();
  const again = reopen(dataDir, alpha.url);
  assert.equal(again.engine.digest(), after);
  again.close();
});

test('durability: a file is written whole or not at all', () => {
  const file = join(tmpDir('ompp-whole-'), 'x.json');
  writeWhole(file, 'before');
  let first = true;
  for (const write of [full, () => 0, (fd, b) => (first ? ((first = false), Math.min(3, b.length)) : full())]) {
    assert.throws(() => writeWhole(file, 'something longer', { write }));
    assert.deepEqual([readFileSync(file, 'utf8'), existsSync(file + '.tmp')], ['before', false]);
  }
});

test('durability: a node that cannot take back an unfinished entry records nothing more until it is restarted, and says so', async (t) => {
  const dataDir = tmpDir('ompp-stop-');
  const { alpha, owner } = await world(t, { dataDir });
  await publish(owner);
  const digest = alpha.engine.digest();
  let once = true;
  const undo = [
    stub(t, Journal.prototype, 'write', function (_real, fd, b, from) { return once ? ((once = false), 20) : (void [fd, b, from], full()); }),
    stub(t, Journal.prototype, 'truncate', full),
  ];
  await assert.rejects(publish(owner));
  undo.forEach((f) => f());
  assert.equal((await fetch(alpha.url + '/healthz')).status, 503);
  await assert.rejects(publish(owner)); // the disk has room again; the file is still not to be trusted
  assert.equal((await owner.query('listings.mine')).items.length, 1, 'reading goes on');
  alpha.close();
  const again = reopen(dataDir, alpha.url);
  assert.equal(again.engine.digest(), digest);
  again.close();
});

test('durability: what was recorded and could not be applied stops the node; a restart applies it', async (t) => {
  const dataDir = tmpDir('ompp-apply-');
  const { alpha, owner } = await world(t, { dataDir });
  const undo = stub(t, alpha.engine, 'commit', () => { throw new Error('a fault in the program'); });
  await assert.rejects(publish(owner));
  undo();
  await assert.rejects(publish(owner));
  alpha.close();
  const again = reopen(dataDir, alpha.url);
  assert.equal(again.engine.state.listings.size, 1);
  again.close();
});

test('durability: a relay that cannot note a delivery still hands over the host\'s receipt', async (t) => {
  const dataDir = tmpDir('ompp-relay-');
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta', dataDir }], { pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  beta.log = () => {};
  const [owner, maker] = [await person(alpha, 'owner'), await person(beta, 'maker')];
  const pub = await publish(owner);
  const p = await maker.propose({ to: alpha.did, listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: maker.did, customer: owner.did, price: 5 }) });
  const counter = await owner.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: p.thread_id, terms: termsFor({ provider: maker.did, customer: owner.did, price: 4 }) });
  const undo = stub(t, beta.journal, 'append', function (real, entry) { return entry.op === 'done' ? full() : real(); });
  const r = await maker.accept({ to: alpha.did, ...cite(counter) }); // the client checks whose receipt it is
  undo();
  assert.equal(r.receipt.node, alpha.did);
  beta.close();
  const again = OmppNode.open({ dataDir, name: 'beta', url: beta.url, peers: [alpha.url], relayIntervalMs: 0, syncIntervalMs: 0 });
  await again.pumpRelay(); // not noted, so sent again: answered the same, done once
  assert.deepEqual([...again.relay.values()].at(-1).receipt, r.receipt);
  assert.equal(alpha.engine.state.contracts.size, 1);
  again.close();
});

test('durability: a payment whose result cannot be written stays open to be completed, with the same instruction', async (t) => {
  const RAIL = 'https://openmarketplaceprotocol.org/rails/simulated';
  const asked = [];
  const rails = { [RAIL]: { id: RAIL, simulated: true, settle: async (x) => (asked.push(x.instruction), { ok: true, reference: 'sim_' + x.instruction.slice(7, 12) }) } };
  const dataDir = tmpDir('ompp-pay-');
  const { alpha, owner, maker, contract } = await world(t, { dataDir, rails });
  const contract_id = await contract();
  const d = await maker.deliver({ contract_id, evidence: note });
  await owner.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
  const undo = stub(t, alpha.journal, 'append', function (real, entry) { return entry.kind === 'internal' ? full() : real(); });
  await owner.settle({ contract_id });
  undo();
  assert.equal(ob(await owner.contract({ contract_id }), 'payment').state, 'settling');
  alpha.close();
  const again = reopen(dataDir, alpha.url, { rails });
  again.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ob(again.engine.state.contracts.get(contract_id), 'payment').state, 'settled');
  assert.deepEqual([asked.length, new Set(asked).size], [2, 1]);
  again.close();
});

test('time: a clock that was wrong for a moment, with nothing recorded, leaves nothing behind', async (t) => {
  const clock = fakeClock();
  const { alpha, owner } = await world(t, {}, { clock });
  clock.advance(365 * DAY);
  await (await fetch(alpha.url + '/ompp/v0/listings')).json();
  await fetch(alpha.url + '/.well-known/ompp');
  clock.advance(-365 * DAY);
  await publish(owner);
});

test('storage: one process per data directory; what a dead one left is taken over', async (t) => {
  const dataDir = tmpDir('ompp-lock-');
  const one = await spawnNode({ name: 'one', port: await freePort(), dataDir });
  t.after(() => kill(one.child));
  const second = await spawnNode({ name: 'two', port: await freePort(), dataDir }).then(async (p) => (await kill(p.child), null), (e) => e);
  assert.match(second.message, /is in use by process \d+/);
  await kill(one.child); // SIGKILL: the lock stays
  assert.ok(existsSync(join(dataDir, 'node.lock')));
  const third = await spawnNode({ name: 'three', port: await freePort(), dataDir });
  await kill(third.child, 'SIGTERM');
  assert.ok(!existsSync(join(dataDir, 'node.lock')), 'given back on an orderly stop');
  // in a container the node has the same process number after every start
  writeFileSync(join(dataDir, 'node.lock'), String(process.pid));
  const release = lockDirectory(dataDir);
  assert.throws(() => lockDirectory(dataDir), /already in use by this process/);
  release();
  release();
  lockDirectory(dataDir)();
});

test('peers: one that is no longer configured is neither shown nor relayed to; pins that cannot be read are not forgotten silently', async (t) => {
  const dataDir = tmpDir('ompp-fed-');
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta', dataDir }], { pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  await publish(await person(alpha, 'owner'));
  await beta.syncPeers();
  const user = await person(beta, 'user');
  assert.equal((await user.search()).items.length, 1);
  beta.close();
  const open = (extra) => OmppNode.open({ dataDir, name: 'beta', url: beta.url, relayIntervalMs: 0, syncIntervalMs: 0, ...extra });
  const kept = open({ peers: [alpha.url] });
  assert.deepEqual([kept.listListings().items.length, kept.routes.has(alpha.did)], [1, true]);
  kept.close();
  const dropped = open({});
  assert.deepEqual([dropped.listListings().items.length, dropped.routes.has(alpha.did)], [0, false]);
  dropped.close();
  writeFileSync(join(dataDir, 'federation.json'), '{"peers":');
  assert.throws(() => open({ peers: [alpha.url] }), /unreadable; delete it to pin/);
  assert.ok(!readdirSync(dataDir).includes('node.lock'), 'a failed start gives the directory back');
});

// ───────────────────────────── conflicts of interest ─────────────────────────────

test('conflict of interest: an agent that is the other party can do nothing in that contract, and cannot spoil its record', async (t) => {
  const { alpha, owner, maker, contract } = await world(t);
  const forOwner = new Agent({ key: maker.key, home: alpha.url, mandate: owner.delegate({ agent: maker.did, scopes: ALL_SCOPES, limits: limits(9999), expiresInSeconds: 20 * 86400 }) });
  const contract_id = await contract();
  await rejects(forOwner.notify({ contract_id, text: 'all is well' }), 'conflict_of_interest');
  assert.deepEqual(verifyContract(await owner.contract({ contract_id })), [], 'both can still read it');
  const pub = await publish(owner);
  const p = await bid(maker, pub, owner);
  await rejects(forOwner.declineProposal(cite(p)), 'conflict_of_interest');
  const counter = await owner.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: p.thread_id, terms: termsFor({ provider: maker.did, customer: owner.did, price: 5 }) });
  await rejects(forOwner.withdrawProposal(cite(counter)), 'conflict_of_interest');
  await maker.accept(cite(counter)); // for itself it can act as before
});

test('conflict of interest: one key with a mandate from each side cannot agree with itself', async (t) => {
  const { alpha, owner, maker } = await world(t);
  const key = Key.generate();
  const broker = (p) => new Agent({ key, home: alpha.url, mandate: p.delegate({ agent: key.did, scopes: ALL_SCOPES, limits: limits(9999), expiresInSeconds: 20 * 86400 }) });
  const [buying, selling] = [broker(owner), broker(maker)];
  const p = await bid(selling, await publish(owner), owner);
  await rejects(buying.accept(cite(p)), 'conflict_of_interest');
  const { contract_id } = await owner.accept(cite(p));
  const d = await selling.deliver({ contract_id, evidence: note });
  for (const act of [() => buying.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash }), () => buying.rejectDelivery({ contract_id, delivery_hash: d.delivery_hash, reason: 'x' })]) await rejects(act(), 'conflict_of_interest');
  const change = await selling.amend({ contract_id, change: (x) => void (x.notes = 'more') });
  await rejects(buying.acceptAmendment({ contract_id, proposal_hash: change.proposal_hash }), 'conflict_of_interest');
  // a host that let it through is found out
  const c = await owner.contract({ contract_id });
  const env = buildEnvelope({ key, type: 'proposal.accept', aud: alpha.did, body: c.acceptance.body, mandate: buying.mandate });
  c.acceptance = c.revisions[0].acceptance = env;
  c.id = 'ctr_' + contentHash(env).slice(7, 31);
  assert.ok(verifyContract(c).some((x) => x.includes('one key signed for both sides')));
});

// ───────────────────────────── plans under a bid ─────────────────────────────

test('documents: a hash remembered from a withdrawn access cannot be turned into the document through a contract with oneself', async (t) => {
  const { alpha, owner, maker, other } = await world(t);
  const plan = await owner.putDocument({ bytes: 'SYNTHETIC floor plan', media_type: 'text/plain', title: 'Plan' });
  const pub = await publish(owner, {}, { private: { documents: [plan] } });
  await owner.grantAccess({ listing_id: pub.listing_id, grantee: maker.did });
  await maker.getDocument({ hash: plan.hash });
  await owner.revokeAccess({ listing_id: pub.listing_id, grantee: maker.did });
  // named in a listing of their own, granted to a helper, contracted with the helper
  const own = await publish(maker, { side: 'offer' }, { private: { documents: [plan] } });
  await maker.grantAccess({ listing_id: own.listing_id, grantee: other.did });
  const p = await other.propose({ listing_id: own.listing_id, listing_hash: own.listing_hash, terms: termsFor({ provider: maker.did, customer: other.did, price: 1 }) });
  await maker.accept(cite(p));
  for (const who of [maker, other]) await rejects(who.getDocument({ hash: plan.hash }), 'forbidden');
  assert.ok(alpha.engine.state.contracts.size === 1);
  // while an owner who stored the document, even after the bid, passes it on
  const later = { hash: sha256(Buffer.from('SYNTHETIC later')), size: 15, media_type: 'text/plain', title: 'Later' };
  const q = await publish(owner, {}, { private: { documents: [later] } });
  await owner.grantAccess({ listing_id: q.listing_id, grantee: maker.did });
  const { contract_id } = await owner.accept(cite(await bid(maker, q, owner)));
  await owner.putDocument({ bytes: 'SYNTHETIC later', media_type: 'text/plain', title: 'Later' });
  await owner.revokeAccess({ listing_id: q.listing_id, grantee: maker.did });
  assert.equal((await maker.getDocument({ hash: later.hash })).title, 'Later');
  assert.ok(contract_id);
});

// ───────────────────────────── budget and mandate ─────────────────────────────

test('mandate: the category that counts is that of the listing agreed about, whatever it is revised to', async (t) => {
  const { owner, maker, other } = await world(t);
  const goods = agentFor(owner, { limits: limits(9999), constraints: { categories: ['goods'] } });
  const works = agentFor(owner, { limits: limits(9999), constraints: { categories: ['construction'] } });
  const pub = await publish(owner, { category: 'construction', units_total: 3 });
  const [a, b] = [await bid(maker, pub, owner), await bid(other, pub, owner)];
  const revise = (who, listing_id, revision, category, side = 'request') => who.publish({ side, category, title: 'x', units_total: 3, valid_until: inDays(5), listing_id, revision });
  await rejects(revise(goods, pub.listing_id, 2, 'goods'), 'constraint_violation'); // no agent moves a listing into its own field
  await revise(owner, pub.listing_id, 2, 'goods');
  await rejects(goods.accept(cite(a)), 'constraint_violation');
  const { contract_id } = await works.accept(cite(a));
  await owner.accept(cite(b));
  const change = { contract_id, change: (x) => void (x.notes = 'later') };
  await rejects(goods.amend(change), 'constraint_violation');
  assert.ok((await works.amend(change)).proposal_hash, 'and the agent it was meant for is not locked out');
});

test('budget: turning an amount into a ceiling, or a ceiling into an amount, counts like any other change', async (t) => {
  const { owner, maker, contract } = await world(t);
  const swap = (id, member) => ({ change: (x) => { const { amount_minor, up_to_minor, ...rest } = x.obligations.pop(); x.obligations.push({ ...rest, id, [member]: amount_minor ?? up_to_minor }); } });
  // what is owed becomes "at most", which nobody can be made to pay
  const a = await contract(1000);
  const seller = agentFor(maker, {});
  await rejects(seller.amend({ contract_id: a, ...swap('later', 'up_to_minor') }), 'budget_exceeded');
  const bounded = agentFor(maker, { limits: limits(1000) });
  await bounded.amend({ contract_id: a, ...swap('later', 'up_to_minor') });
  assert.equal((await bounded.query('mandate.usage')).committed_minor, 1000);
  // "at most" becomes an amount to pay
  const b = await contract(1, { obligations: [{ id: 'work', kind: 'deliver', debtor: 'provider', what: 'x' }, { id: 'cap', kind: 'pay', debtor: 'customer', up_to_minor: 100000, after: ['work'] }] });
  const bill = await maker.amend({ contract_id: b, ...swap('bill', 'amount_minor') });
  const buyer = agentFor(owner, {});
  await rejects(buyer.acceptAmendment({ contract_id: b, proposal_hash: bill.proposal_hash }), 'budget_exceeded');
  await owner.acceptAmendment({ contract_id: b, proposal_hash: bill.proposal_hash });
  // the client sees it too, when a host does not object
  const c = await owner.contract({ contract_id: b });
  const env = buildEnvelope({ key: buyer.key, type: 'proposal.accept', aud: c.host, body: c.revisions[1].acceptance.body, mandate: buyer.mandate });
  c.revisions[1].acceptance = c.acceptance = env;
  assert.ok(verifyContract(c).some((x) => x.includes('beyond the limits')));
  // agreed once under a mandate, a ceiling billed under the same one is not counted twice
  const agent = agentFor(owner, { limits: limits(5000) });
  const pub = await publish(owner);
  const p = await bid(maker, pub, owner, 1, { obligations: [{ id: 'work', kind: 'deliver', debtor: 'provider', what: 'x' }, { id: 'cap', kind: 'pay', debtor: 'customer', up_to_minor: 5000, after: ['work'] }] });
  const { contract_id } = await agent.accept(cite(p));
  const full5 = await maker.amend({ contract_id, ...swap('bill', 'amount_minor') });
  await agent.acceptAmendment({ contract_id, proposal_hash: full5.proposal_hash });
  assert.equal((await agent.query('mandate.usage')).committed_minor, 5000);
});

test('mandate: a listing published without the authority to do so is dropped by clients and indexes', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const owner = Key.generate();
  const agent = Key.generate();
  const record = (m) => {
    const mandate = buildMandate({ principalKey: owner, agent: agent.did, scopes: ['listing:write'], notBefore: Date.now() - DAY, expiresAt: Date.now() + DAY, ...m });
    const env = buildEnvelope({ key: agent, type: 'listing.publish', aud: alpha.did, mandate, body: { revision: 1, side: 'offer', category: 'goods', title: 'x', units_total: 1, valid_until: inDays(5) } });
    const hash = contentHash(env);
    return signObject({ ompp: '0.1', object: 'listing-status', node: alpha.did, listing_id: 'lst_' + hash.slice(7, 31), listing_hash: hash, revision: 1, owner: owner.did, status: 'open', units_available: 1, updated_seq: 1, as_of: new Date().toISOString(), envelope: env }, alpha.key);
  };
  assert.deepEqual([verifyListingRecord(record({})), beta.verifyPeerRecord(record({}), alpha.did)], [[], null]);
  for (const m of [{ scopes: ['read'] }, { notBefore: Date.now() - 9 * DAY, expiresAt: Date.now() - 8 * DAY }, { constraints: { nodes: [beta.did] } }]) {
    assert.equal(verifyListingRecord(record(m)).length, 1);
    assert.match(beta.verifyPeerRecord(record(m), alpha.did), /does not cover publishing/);
  }
});

// ───────────────────────────── direct contact ─────────────────────────────

test('receipts: a relay cannot answer for the host, and an old answer is none to a new message', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const user = await person(beta, 'user');
  const real = user.fetch;
  const answer = (make) => (user.fetch = async (url, init) => {
    if (!String(url).endsWith('/messages')) return real(url, init);
    return new Response(JSON.stringify(make(JSON.parse(init.body).envelope)), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const receipt = (env, key, extra) => signObject({ ompp: '0.1', object: 'receipt', node: key.did, message_id: env.id, message_hash: contentHash(env), message_type: env.type, from: env.from, received_at: new Date().toISOString(), ...extra }, key);
  const recorded = { status: 'recorded', principal: user.did, result: { contract_id: 'ctr_forged' }, seq: 1, prev: 'sha256:' + '00'.repeat(32) };
  const refused = { status: 'rejected', error: { code: 'forbidden', message: 'no' } };
  const relay = { status: 'refused', via: beta.did };
  const send = () => user.send('participant.register', {}, { to: alpha.did });
  answer((env) => ({ receipt: receipt(env, beta.key, recorded), relay }));
  await rejects(send(), 'bad_receipt');
  answer((env) => ({ receipt: receipt(env, beta.key, recorded), relay: { status: 'delivered', via: beta.did } }));
  await rejects(send(), 'bad_receipt');
  const stranger = Key.generate();
  answer((env) => ({ receipt: receipt(env, stranger, refused), relay: { status: 'refused', via: stranger.did } }));
  await rejects(send(), 'bad_receipt');
  answer((env) => ({ receipt: receipt({ ...env, id: 'm-another-message' }, alpha.key, refused), relay: { status: 'delivered', via: beta.did } }));
  await rejects(send(), 'bad_receipt');
  // what a relay may say in its own name: that it did not pass this message on
  answer((env) => ({ receipt: receipt(env, beta.key, refused), relay }));
  assert.equal((await send()).error.code, 'forbidden');
});

test('addresses: a copy of a node\'s descriptor under another address, and a redirect, lead nowhere', async (t) => {
  const nodes = await startNodes([{ name: 'alpha', peers: [] }, { name: 'beta', peers: [] }]);
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  let mode = 'copy';
  const reached = [];
  const trap = http.createServer(async (req, res) => {
    reached.push(req.url);
    if (mode === 'copy') return res.end(JSON.stringify(alpha.descriptor()));
    res.writeHead(307, { location: alpha.url + req.url });
    res.end();
  });
  const port = await freePort();
  await new Promise((r) => trap.listen(port, '127.0.0.1', r));
  t.after(() => (trap.close(), trap.closeAllConnections()));
  const evil = `http://127.0.0.1:${port}`;
  const user = await person(beta, 'user');
  await rejects(user.addHost(evil, alpha.did), 'bad_descriptor');
  const node = reopen(tmpDir('ompp-trap-'), 'http://127.0.0.1:1', { peers: [evil] });
  t.after(() => node.close());
  assert.match((await node.syncPeers())[0].error, /a copy of another node's/);
  assert.equal(node.routes.size, 0);
  mode = 'redirect';
  await rejects(user.addHost(evil, alpha.did), 'unreachable');
  assert.match((await node.syncPeers())[0].error, /REDIRECT_REFUSED/);
  assert.ok(reached.length >= 4);
  assert.equal((await user.addHost(alpha.url + '/')).did, alpha.did, 'a slash at the end is the same address');
});

test('inquiries: an answer about another conversation than the one asked for is refused', async (t) => {
  const { owner, maker, other } = await world(t);
  for (const who of [maker, other]) await who.inquire({ recipient: owner.did, text: 'x' });
  assert.equal((await owner.inquiries({ with: maker.did })).length, 1);
  const query = owner.query.bind(owner);
  owner.query = (q, params, o) => query(q, q === 'inquiries.list' ? {} : params, o);
  await rejects(owner.inquiries({ with: maker.did }), 'bad_inquiry');
});
