// What the exact measurement (scripts/untried.js) found that no test had run, although the
// coverage report of Node showed it as tried. Each test states what must come out.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, agentFor, termsFor, eur, inDays, rejects, fakeClock, tmpDir, ALL_SCOPES, EXAMPLES, EXAMPLE } from './helpers.js';
import { Agent, Key, verifyContract, mandateId, sha256 } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';
import { lockDirectory } from '../src/node/files.js';
import { buildEnvelope, buildMandate, signObject } from '../src/core/envelope.js';
import { SchemaRegistry } from '../src/core/schema.js';
import { unsigned } from '../src/core/canonical.js';

const note = [{ kind: 'note', title: 'x' }];
const DAY = 86_400_000;
const publish = (who, extra = {}, o) => who.publish({ side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5, who.clock()), ...extra }, o);
const bid = (who, pub, owner, price = 1000, extra) => who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: who.principal, customer: owner.principal, price, extra }) });
const cite = (p) => ({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
const until = async (done) => { while (!done()) await new Promise((r) => setTimeout(r, 2)); };
async function world(t, spec = {}, options = {}) {
  const nodes = await startNodes([{ name: 'alpha', ...spec }], options);
  t.after(nodes.stop);
  nodes.alpha.log = () => {};
  const [owner, maker, other] = [await person(nodes.alpha, 'owner', options), await person(nodes.alpha, 'maker', options), await person(nodes.alpha, 'other', options)];
  const contract = async (price = 1000, extra) => (await owner.accept(cite(await bid(maker, await publish(owner), owner, price, extra)))).contract_id;
  return { alpha: nodes.alpha, owner, maker, other, contract };
}
const ceiling = (o) => ({ id: 'extras', kind: 'pay', debtor: 'customer', what: 'extras', up_to_minor: 300, ...o });

// ───────────────────────────── mandates ─────────────────────────────

test('mandate: an agent speaks for the principal who signed it, and nobody signs one for himself', async (t) => {
  const { alpha, owner, maker } = await world(t);
  const agent = agentFor(owner);
  const refusal = async (envelope) => {
    const { error } = (await alpha.handleMessage({ envelope })).body.receipt;
    return [error.code, error.message];
  };
  const honest = unsigned(buildEnvelope({ key: agent.key, type: 'participant.register', body: {}, aud: alpha.did, mandate: agent.mandate }));
  const [code, why] = await refusal(signObject({ ...honest, on_behalf_of: maker.did }, agent.key));
  assert.equal(code, 'mandate_invalid');
  assert.match(why, /must equal the mandate principal/);
  const own = buildMandate({ principalKey: owner.key, agent: owner.did, scopes: ALL_SCOPES, notBefore: Date.now() - DAY, expiresAt: Date.now() + DAY });
  const self = await refusal(buildEnvelope({ key: owner.key, type: 'participant.register', body: {}, aud: alpha.did, mandate: own }));
  assert.equal(self[0], 'mandate_invalid');
  assert.match(self[1], /does not need a mandate for itself/);
});

test('mandate: used for an amendment only, it is known, reserves while the proposal lives and is charged when it is accepted', async (t) => {
  const { owner, maker, contract } = await world(t);
  const contract_id = await contract(1000);
  const agent = agentFor(owner, { limits: { currency: 'EUR', max_per_contract_minor: 700, max_total_minor: 700 } });
  const usage = async () => { const u = await owner.query('mandate.usage', { mandate_id: mandateId(agent.mandate) }); return u.committed_minor; };
  await rejects(usage(), 'forbidden');
  const add = (amount_minor) => (x) => void x.obligations.push({ id: 'more', kind: 'pay', debtor: 'customer', what: 'more', amount_minor, after: ['work'] });
  assert.equal((await rejects(agent.amend({ contract_id, change: add(701) }), 'budget_exceeded')).details.limit, 'per_contract');
  const p = await agent.amend({ contract_id, change: add(500) });
  assert.equal(await usage(), 500);
  await maker.acceptAmendment({ contract_id, proposal_hash: p.proposal_hash });
  assert.equal(await usage(), 500, 'what the principal owed before is not charged to this agent');
});

test('mandate: a ceiling to be paid before anything is delivered counts in full as unsecured', async (t) => {
  const { owner, maker } = await world(t);
  const limits = (max_unsecured_minor) => ({ currency: 'EUR', max_per_contract_minor: 5000, max_total_minor: 5000, max_unsecured_minor });
  const terms = termsFor({ provider: maker.did, customer: owner.did, price: 1000 });
  const p = await bid(maker, await publish(owner), owner, 1000, { obligations: [...terms.obligations, ceiling()] });
  const e = await rejects(agentFor(owner, { limits: limits(299) }).accept(cite(p)), 'budget_exceeded');
  assert.deepEqual([e.details.limit, e.details.amount_minor], ['unsecured', 300]);
  assert.ok((await agentFor(owner, { limits: limits(300) }).accept(cite(p))).contract_id);
});

// ───────────────────────────── listings, proposals, profiles ─────────────────────────────

test('listing: not below what is contracted, no malformed private section, no link to a revision that is past', async (t) => {
  const { alpha, owner, maker, other } = await world(t);
  const pub = await publish(owner, { units_total: 3 });
  for (const who of [maker, other]) await owner.accept(cite(await bid(who, pub, owner)));
  assert.match((await rejects(publish(owner, { listing_id: pub.listing_id, revision: 2, units_total: 1 }), 'invalid_state')).message, /below units already contracted/);
  assert.equal((await publish(owner, { listing_id: pub.listing_id, revision: 2, units_total: 2 })).revision, 2);

  const salt = 'A'.repeat(22);
  const sent = (priv) => owner.send('listing.publish', { revision: 1, side: 'offer', category: 'goods', title: 'x', units_total: 1, valid_until: inDays(5), private_commitment: 'sha256:' + '00'.repeat(32) }, { sidecar: { private: priv } });
  for (const [priv, why] of [[{ details: 'no salt' }, /private section is invalid/], [{ salt, weight: 1.5 }, /not canonicalisable/]]) {
    const { error } = await sent(priv);
    assert.equal(error.code, 'schema_invalid');
    assert.match(error.message, why);
  }
  const link = (hash) => ({ links: [{ rel: 'part-of', target: { kind: 'listing', host: alpha.did, id: pub.listing_id, hash } }] });
  assert.match((await rejects(publish(maker, link(pub.listing_hash)), 'terms_invalid')).message, /current listing revision/);
  const now = (await owner.search({ status: 'any' })).items.find((i) => i.summary.listing_id === pub.listing_id).summary.listing_hash;
  assert.ok((await publish(maker, link(now))).listing_id);
});

test('access: whoever asks again replaces the own question, not that of somebody else', async (t) => {
  const { alpha, owner, maker, other } = await world(t);
  const { listing_id } = await publish(owner);
  for (const [who, text] of [[maker, 'first'], [other, 'mine'], [maker, 'second']]) await who.requestAccess({ listing_id, note: text });
  assert.deepEqual(alpha.engine.state.listings.get(listing_id).access_requests.map((r) => [r.from, r.note]), [[other.did, 'mine'], [maker.did, 'second']]);
});

test('proposal: the owner answers in a thread of this listing, and a chain begins at one', async (t) => {
  const { owner, maker } = await world(t);
  const [one, two] = [await publish(owner), await publish(owner)];
  const elsewhere = await bid(maker, two, owner);
  const body = (x) => ({ listing_id: one.listing_id, listing_hash: one.listing_hash, seq: 1, supersedes: null, terms: termsFor({ provider: maker.did, customer: owner.did, price: 1 }), valid_until: inDays(1), ...x });
  for (const thread_id of [elsewhere.thread_id, 'thr_' + '0'.repeat(24)]) assert.match((await rejects(owner.must('proposal.submit', body({ thread_id })), 'not_found')).message, /no such thread on this listing/);
  assert.deepEqual((await rejects(maker.must('proposal.submit', body({ seq: 2 })), 'sequence_conflict')).details, { expected_seq: 1, latest: null });
});

test('profiles: a restricting profile is passed over where it says nothing, and its rule is given the data of the profile it restricts', async (t) => {
  const [P, X] = [EXAMPLE.stated, EXAMPLE['stated-briefly']];
  const { alpha, owner, maker } = await world(t, EXAMPLES);
  const hash = sha256(Buffer.from('SYNTHETIC document'));
  const data = { statement_obligation: 'statement', documents: [{ hash, title: 'A made-up document' }] };
  const profile = alpha.engine.profiles.get(X);
  assert.deepEqual([profile.restricts, profile.parts.includes('listing')], [P, false]);
  // neither profile says anything about a listing: what a listing carries for them is passed over
  const pub = await publish(owner, { category: 'example.statement', profiles: { [P]: { note: 'not looked at' }, [X]: {} } });
  const seen = [];
  const rule = profile.onDelivery;
  profile.onDelivery = (given) => {
    seen.push([given.termsData, given.data]);
    return rule(given);
  };
  const obligations = [{ id: 'statement', kind: 'deliver', debtor: 'provider', what: 'Statement' }, { id: 'fee', kind: 'pay', debtor: 'customer', amount_minor: 1, after: ['statement'] }];
  const { contract_id } = await owner.accept(cite(await bid(maker, pub, owner, 1, { obligations, profiles: { [P]: data, [X]: {} }, critical: [P, X] })));
  const statement = { documents: [hash], finding: 'not-as-described', note: 'SYNTHETIC statement.' };
  await maker.deliver({ contract_id, evidence: [{ kind: 'note', title: 'x' }], profiles: { [P]: { statement } } });
  assert.deepEqual(seen, [[data, { statement }]]);
});

// ───────────────────────────── the node ─────────────────────────────

test('node: documents, revocations and inquiries are part of the state a restart rebuilds', async (t) => {
  const dataDir = tmpDir('ompp-exact-');
  const { alpha, owner, maker } = await world(t, { dataDir });
  assert.deepEqual(await (await fetch(alpha.url + '/healthz')).json(), { ok: true, node: alpha.did });
  await owner.putDocument({ bytes: 'SYNTHETIC', media_type: 'text/plain' });
  await owner.revokeMandate({ mandate: agentFor(owner).mandate });
  await owner.inquire({ recipient: maker.did, text: 'x' });
  const [digest, { blobs, revoked, inquiries }] = [alpha.engine.digest(), alpha.engine.snapshot()];
  assert.deepEqual([blobs.length, revoked.length, inquiries.length], [1, 1, 1]);
  alpha.close();
  const open = () => OmppNode.open({ dataDir, name: 'alpha', url: alpha.url, relayIntervalMs: 0, syncIntervalMs: 0 });
  const again = open();
  assert.equal(again.engine.digest(), digest);
  again.close();
});

test('node: a round of background work that fails is logged, and the next one runs', async () => {
  const logged = [];
  const node = OmppNode.open({ dataDir: tmpDir('ompp-rounds-'), name: 'x', url: 'http://127.0.0.1:7', peers: ['http://127.0.0.1:9'], relayIntervalMs: 3, syncIntervalMs: 3, log: (...x) => logged.push(x.join(' ')) });
  let rounds = 0;
  node.pumpRelay = async () => { throw new Error('no relay today'); };
  node.syncPeers = async () => { if (++rounds < 4) throw new Error('no peers today'); };
  node.start();
  await until(() => rounds > 4 && logged.filter((x) => x === 'relay pump no relay today').length > 1);
  node.close();
  assert.equal(logged.filter((x) => x === 'peer sync no peers today').length, 3);
});

test('node: a data directory that cannot be locked is an error, not an unlocked node', () => {
  assert.throws(() => lockDirectory('/proc'), { code: /^(ENOENT|EACCES|EPERM|EROFS)$/ });
});

test('relay: what never arrived expires and is said to have expired; documents and questions are not kept', async (t) => {
  const clock = fakeClock();
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { clock, pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const user = await person(beta, 'user', { clock });
  const to = alpha.did;
  await user.must('participant.register', {}, { to });
  await rejects(user.relayStatus('m-never-sent'), 'not_found');

  beta.fetch = async () => { throw Object.assign(new Error('slow'), { name: 'TimeoutError' }); };
  const sent = await user.send('participant.register', { display_name: 'late' }, { to, ttlSeconds: 60 });
  assert.deepEqual([sent.relay.status, sent.relay.last_error], ['queued', 'TimeoutError']);
  assert.match((await rejects(user.query('threads.list', {}, { to }), 'relay_unavailable')).message, /unreachable \(TimeoutError\)/);
  const seq = beta.journal.seq;
  assert.match((await rejects(user.putDocument({ to, bytes: 'x', media_type: 'text/plain' }), 'relay_unavailable')).message, /did not answer with a valid receipt/);
  assert.equal(beta.journal.seq, seq);
  clock.advance(120_000);
  await beta.pumpRelay();
  const again = await user.post(sent.envelope);
  assert.deepEqual([again.ok, again.error.code, again.receipt.node], [false, 'message_expired', beta.did]);
  assert.equal((await user.relayStatus(sent.envelope.id)).status, 'expired');

  beta.fetch = async () => new Response('<html>');
  assert.match((await rejects(user.query('threads.list', {}, { to }), 'relay_unavailable')).message, /unreadable answer/);
});

test('schema: a reference into nothing is an error in the schema, not a value that passes', () => {
  const reg = new SchemaRegistry().add({ $id: 'https://x.example/s', $ref: '#/$defs/missing' });
  assert.throws(() => reg.validate('https://x.example/s', 1), /unresolvable \$ref #\/\$defs\/missing/);
});

// ───────────────────────────── the client ─────────────────────────────

test('client: no key when it is serialised, no other node than the one meant, and an answer that is none', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }]);
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const user = await person(alpha, 'user');
  const agent = agentFor(user);
  assert.deepEqual(JSON.parse(JSON.stringify(agent)), { name: 'user-agent', did: agent.did, principal: user.did, home: alpha.url, under_mandate: true });
  await rejects(user.query('threads.list', {}, { to: alpha.did, direct: beta.url }), 'wrong_node');
  const stranger = new Agent({ key: Key.generate(), home: alpha.url });
  assert.deepEqual((await stranger.addressedListings()).items, []);
  user.fetch = async () => new Response('<html>', { status: 502 });
  assert.match((await rejects(user.query('threads.list'), 'unknown')).message, /HTTP 502/);
});

test('contract record: every message has to be there, fit its place and say what is shown', async (t) => {
  const { alpha, owner, maker, contract } = await world(t);
  const get = (contract_id) => owner.contract({ contract_id });
  const sign = (who, type, body) => buildEnvelope({ key: who.key, type, body, aud: alpha.did });
  const lie = (honest, change, pattern) => {
    assert.deepEqual(verifyContract(honest), []);
    const x = structuredClone(honest);
    change(x);
    assert.ok(verifyContract(x).some((p) => pattern.test(p)), `${pattern} in ${JSON.stringify(verifyContract(x))}`);
  };

  const gone = await contract();
  await owner.cancel({ contract_id: gone, reason: 'x' });
  lie(await get(gone), (x) => (x.cancellation.by = maker.did), /cancellation: signed for a different party than shown/);

  const id = await contract();
  const first = await maker.deliver({ contract_id: id, evidence: note });
  await owner.rejectDelivery({ contract_id: id, delivery_hash: first.delivery_hash, reason: 'x' });
  const second = await maker.deliver({ contract_id: id, evidence: note });
  const reviewed = await get(id);
  const at = (x, i) => x.obligations[0].deliveries[i];
  lie(reviewed, (x) => delete at(x, 1).envelope, /delivery for work: the message is missing/);
  lie(reviewed, (x) => (at(x, 1).revision = 9), /made under a revision that does not exist/);
  lie(reviewed, (x) => Object.assign(at(x, 1), { status: 'accepted', accepted_by: 'amendment', amendment: x.proposal_hash }), /marked accepted without the message that accepts it/);
  lie(reviewed, (x) => (at(x, 1).review = at(x, 0).review), /a review is on record but the delivery is shown as submitted/);
  lie(reviewed, (x) => (at(x, 1).status = 'lost'), /unexpected status lost/);
  lie(reviewed, (x) => Object.assign(at(x, 0), { status: 'submitted', review: null }), /another delivery follows one that was not rejected/);

  await owner.acceptDelivery({ contract_id: id, delivery_hash: second.delivery_hash });
  await owner.settle({ contract_id: id });
  const paid = await get(id);
  const payment = (x) => x.obligations[1];
  lie(paid, (x) => (payment(x).instruction = sign(owner, 'settlement.instruct', { contract_id: id, obligation: 'payment', amount: eur(999) })), /names a different payment/);
  lie(paid, (x) => delete payment(x).instruction.body, /names a different payment/);

  const open = await contract();
  for (const notes of ['one', 'two']) await maker.amend({ contract_id: open, change: (x) => void (x.notes = notes) });
  await owner.must('contract.notice', { contract_id: open, text: 'x' });
  const amended = await get(open);
  assert.deepEqual([amended.amendments.map((p) => p.status), amended.notices.length], [['superseded', 'live'], 1]);
  lie(amended, (x) => delete x.amendments[1].envelope, /amendment proposal 2: the message is missing/);
  lie(amended, (x) => (x.amendments[0].status = 'live'), /shown as live although a later one replaced it/);
  lie(amended, (x) => (x.notices[0].principal = maker.did), /notice: hash or sender mismatch/);
});
