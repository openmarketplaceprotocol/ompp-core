// Messaging and authorisation layers.
// Acceptance tests AT-04, AT-05, AT-06, AT-07 of the requirements this was built to.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, agentFor, termsFor, eur, inDays, rejects, fakeClock, ob, ALL_SCOPES } from './helpers.js';
import { buildEnvelope, buildMandate, signObject, mandateId } from '../src/core/envelope.js';
import { Agent, Key } from '../src/sdk/client.js';

async function world(t, opts = {}) {
  const clock = opts.clock;
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { clock, pinPeers: true });
  t.after(nodes.stop);
  const owner = await person(nodes.alpha, 'owner', { clock });
  const bidder = await person(nodes.alpha, 'bidder', { clock });
  return { ...nodes, owner, bidder };
}

const offer = (seller, extra = {}) =>
  seller.publish({ side: 'offer', category: 'goods.tools', title: 'Cordless drill', units_total: 20, valid_until: inDays(30, seller.clock()), price: { ...eur(10000), kind: 'fixed', per: 'unit' }, ...extra });

const DRILL = { id: 'work', kind: 'deliver', debtor: 'provider', what: 'Cordless drill' };
const pay = (id, amount_minor, after) => ({ id, kind: 'pay', debtor: 'customer', amount_minor, ...(after && { after }) });

/** A bid on an offer. `price` is an amount (one delivery, then one payment of it) or the list of obligations. */
const buy = (buyer, pub, seller, price, extra = {}) =>
  buyer.propose({
    listing_id: pub.listing_id, listing_hash: pub.listing_hash,
    terms: termsFor({ provider: seller.did, customer: buyer.principal, title: 'Cordless drill', ...(Array.isArray(price) ? { extra: { obligations: price } } : { price }) }),
    ...extra,
  });

const code = (r) => r.error?.code;
const usage = async (agent) => (await agent.query('mandate.usage')).committed_minor;

// The scope each message type needs (spec §5.4), written out here so that the node is checked against the specification and not against itself.
const SCOPE_OF = {
  'listing.publish': 'listing:write', 'listing.withdraw': 'listing:write',
  'access.request': 'access:request', 'access.grant': 'access:grant', 'access.revoke': 'access:grant',
  'proposal.submit': 'proposal:write', 'proposal.withdraw': 'proposal:write', 'proposal.decline': 'proposal:write', 'proposal.accept': 'proposal:accept or mechanism:award',
  'contract.cancel': 'contract:cancel', 'contract.notice': 'contract:notice',
  'delivery.submit': 'delivery:submit', 'delivery.lapse': 'delivery:submit', 'delivery.accept': 'delivery:review', 'delivery.reject': 'delivery:review',
  'settlement.instruct': 'settlement:instruct',
};

test('AT-04: unauthenticated, misdirected and malformed envelopes change nothing', async (t) => {
  const { alpha, beta, owner } = await world(t);
  const seq = alpha.journal.seq;
  const good = () => buildEnvelope({ key: owner.key, type: 'participant.register', aud: alpha.did, body: { display_name: 'x' } });
  const post = (envelope) => owner.post(envelope);
  const raw = async (payload) => {
    const res = await fetch(alpha.url + '/ompp/v0/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload });
    return { http: res.status, json: await res.json() };
  };

  // signature
  const { sig, ...unsigned } = good();
  assert.equal(code(await post(unsigned)), 'schema_invalid');
  assert.equal(code(await post({ ...unsigned, sig: { alg: 'ed25519', value: sig.value.slice(0, -4) + 'AAAA' } })), 'bad_signature');
  assert.equal(code(await post(signObject(unsigned, Key.generate()))), 'bad_signature', 'signed by a key other than "from"');
  assert.equal(code(await post({ ...good(), body: { display_name: 'y' } })), 'bad_signature');
  assert.equal(code(await post({ ...unsigned, sig: { alg: 'none', value: sig.value } })), 'schema_invalid');

  // audience
  const elsewhere = buildEnvelope({ key: owner.key, type: 'participant.register', aud: Key.generate().did, body: {} });
  const r = await post(elsewhere);
  assert.equal(code(r), 'unknown_route');

  // time
  const now = Date.now();
  assert.equal(code(await post(buildEnvelope({ key: owner.key, type: 'participant.register', aud: alpha.did, body: {}, now: now - 3600_000, ttlSeconds: 60 }))), 'message_expired');
  assert.equal(code(await post(buildEnvelope({ key: owner.key, type: 'participant.register', aud: alpha.did, body: {}, now: now + 3600_000 }))), 'clock_skew');
  assert.equal(code(await post(buildEnvelope({ key: owner.key, type: 'participant.register', aud: alpha.did, body: {}, ttlSeconds: 30 * 86400 }))), 'ttl_too_long');

  // times that have the right shape but name no instant must not slip through as "never expires"
  for (const impossible of ['2027-13-45T99:99:99Z', '2027-02-30T00:00:00Z', '2027-01-01T24:00:00Z']) {
    const r1 = await post(signObject({ ...unsigned, expires_at: impossible }, owner.key));
    assert.equal(code(r1), 'schema_invalid', impossible);
    const inBody = signObject({ ...unsigned, type: 'listing.publish', body: { revision: 1, side: 'offer', category: 'goods', title: 'x', units_total: 1, valid_until: impossible } }, owner.key);
    assert.equal(code(await post(inBody)), 'schema_invalid', impossible + ' in body');
  }

  // version and type
  assert.equal(code(await post(signObject({ ...unsigned, ompp: '9.9' }, owner.key))), 'unsupported_version');
  assert.equal(code(await post(signObject({ ...unsigned, type: 'listing.teleport' }, owner.key))), 'unsupported_type');
  assert.equal(code(await post(signObject({ ...unsigned, type: 'query', body: { q: 'whoami' } }, owner.key))), 'unsupported_type', 'queries do not go to the message endpoint');
  assert.equal(code(await post(signObject({ ...unsigned, object: 'mandate' }, owner.key))), 'schema_invalid');
  assert.equal(code(await post(signObject({ ...unsigned, surprise: true }, owner.key))), 'schema_invalid');
  assert.equal(code(await post(signObject({ ...unsigned, body: { display_name: 5 } }, owner.key))), 'schema_invalid');

  // transport-level garbage
  assert.equal((await raw('{not json')).json.error.code, 'invalid_json');
  assert.equal((await raw('[]')).json.receipt.error.code, 'schema_invalid');
  assert.equal((await raw('{}')).json.receipt.error.code, 'schema_invalid');
  assert.equal((await raw(JSON.stringify({ envelope: 'hello' }))).json.receipt.error.code, 'schema_invalid');

  // every rejection is itself a signed receipt from the node
  assert.equal(r.receipt.status, 'rejected');
  assert.equal(alpha.journal.seq, seq, 'no rejected message reached the journal');
  assert.equal(beta.journal.seq, 0);
});

test('AT-05: only the entitled party can read or act', async (t) => {
  const { owner, bidder, alpha } = await world(t);
  const stranger = await person(alpha, 'stranger');
  const doc = await owner.putDocument({ bytes: 'floor plan', media_type: 'text/plain', title: 'plan' });
  const pub = await owner.publish({ side: 'request', category: 'service.planning', title: 'Plan', units_total: 1, valid_until: inDays(9) }, { private: { details: 'private notes', documents: [doc] } });
  // On a request the owner is the customer: the bidder owes the work, the owner the payment that follows it,
  // and only the owner may step back. A review period of 0 days makes a lapse admissible at once, so that
  // nothing but the sender's role can stand in its way.
  const terms = termsFor({ provider: bidder.did, customer: owner.did, price: 5000, extra: { cancellation: { by: 'customer' } } });
  terms.obligations.find((o) => o.id === 'work').review_days = 0;
  const p = await bidder.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms });
  const accepting = { thread_id: p.thread_id, proposal_hash: p.proposal_hash, terms_hash: p.terms_hash };
  await rejects(bidder.must('proposal.accept', accepting), 'forbidden'); // a proposal is accepted by the other party, never by its author
  const acc = await owner.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  const id = acc.contract_id;
  const note = [{ kind: 'note', title: 'x' }];
  const { terms_hash } = await owner.contract({ contract_id: id });

  // ── between the parties: every obligation has one debtor and one creditor ──
  // Each refusal is asked for in the state in which the entitled party could act, so the role is the only reason.
  await rejects(owner.must('delivery.submit', { contract_id: id, obligation: 'work', evidence: note }), 'forbidden'); // only the debtor delivers
  await rejects(bidder.must('contract.cancel', { contract_id: id, terms_hash, reason: 'x' }), 'forbidden'); // the terms give that right to the customer alone
  const d = await bidder.deliver({ contract_id: id, evidence: note });
  const reviewing = { contract_id: id, delivery_hash: d.delivery_hash };
  await rejects(bidder.must('delivery.accept', reviewing), 'forbidden'); // only the creditor accepts
  await rejects(bidder.must('delivery.reject', { ...reviewing, reason: 'x' }), 'forbidden'); // or rejects
  await rejects(owner.must('delivery.lapse', reviewing), 'forbidden'); // only the debtor who delivered invokes the lapse

  // ── a stranger: no read and no act, and the same answer for a contract that exists and for one that does not ──
  for (const [what, act] of Object.entries({
    'read thread': () => stranger.thread({ thread_id: p.thread_id }),
    'read contract': () => stranger.contract({ contract_id: id }),
    'read private section': () => stranger.privateSection({ listing_id: pub.listing_id }),
    'read document': () => stranger.getDocument({ hash: doc.hash }),
    'list access': () => stranger.query('access.list', { listing_id: pub.listing_id }),
    'grant access': () => stranger.grantAccess({ listing_id: pub.listing_id, grantee: stranger.did }),
    'withdraw listing': () => stranger.withdrawListing(pub.listing_id),
    'accept in a foreign thread': () => stranger.must('proposal.accept', accepting),
  })) {
    await rejects(act(), 'forbidden').catch((e) => assert.fail(`${what}: ${e.message}`));
  }
  const nowhere = 'ctr_000000000000000000000000';
  const acts = (contract_id) => ({
    'delivery.submit': { contract_id, obligation: 'work', evidence: note },
    'delivery.accept': { contract_id, delivery_hash: d.delivery_hash },
    'delivery.reject': { contract_id, delivery_hash: d.delivery_hash, reason: 'x' },
    'delivery.lapse': { contract_id, delivery_hash: d.delivery_hash },
    'settlement.instruct': { contract_id, obligation: 'payment', amount: eur(5000) },
    'contract.cancel': { contract_id, terms_hash, reason: 'x' },
    'contract.notice': { contract_id, text: 'x' },
    'proposal.submit': { seq: 1, supersedes: null, valid_until: inDays(2), terms: { ...terms, amends: { contract_id, terms_hash } } }, // an amendment
  });
  for (const type of Object.keys(acts(id))) {
    const here = await stranger.send(type, acts(id)[type]);
    const there = await stranger.send(type, acts(nowhere)[type]);
    assert.deepEqual([here.http, code(here)], [403, 'forbidden'], type);
    assert.deepEqual(here.error, there.error, `${type}: the answer must not tell whether the contract exists`);
  }
  const unread = await rejects(stranger.contract({ contract_id: nowhere }), 'forbidden');
  assert.equal(unread.message, (await rejects(stranger.contract({ contract_id: id }), 'forbidden')).message);
  // lists are simply empty for a stranger
  assert.deepEqual((await stranger.query('threads.list')).items, []);
  assert.deepEqual((await stranger.query('contracts.list')).items, []);
  assert.deepEqual((await stranger.query('events.list')).items, []);
  // none of this left a trace: the delivery still awaits review, and those who are entitled can go on
  const before = await owner.contract({ contract_id: id });
  assert.deepEqual([before.status, ob(before, 'work').state, ob(before, 'payment').state, before.notices.length, before.amendments.length], ['active', 'delivered', 'pending', 0, 0]);
  await bidder.lapse(reviewing);
  await rejects(bidder.must('settlement.instruct', acts(id)['settlement.instruct']), 'forbidden'); // only the debtor of a payment instructs it
  await owner.settle({ contract_id: id });
  assert.equal((await bidder.contract({ contract_id: id })).status, 'complete');

  // the bidder, though a party to the contract, has no grant for the private section
  await rejects(bidder.privateSection({ listing_id: pub.listing_id }), 'forbidden');
  await rejects(bidder.getDocument({ hash: doc.hash }), 'forbidden');
  // publishing needs registration; storing documents needs some standing at the node
  const unregistered = await person(alpha, 'nobody', { register: false });
  assert.equal(code(await unregistered.send('listing.publish', { revision: 1, side: 'offer', category: 'goods', title: 'x', units_total: 1, valid_until: inDays(2) })), 'registration_required');
  await rejects(unregistered.putDocument({ bytes: 'spam', media_type: 'text/plain' }), 'forbidden');
  // a query signed for another node, or unsigned, is refused
  const q = buildEnvelope({ key: owner.key, type: 'query', aud: alpha.did, body: { q: 'contracts.list' } });
  const tampered = await fetch(alpha.url + '/ompp/v0/query', { method: 'POST', body: JSON.stringify({ envelope: { ...q, body: { q: 'threads.list' } } }) });
  assert.equal((await tampered.json()).error.code, 'bad_signature');
});

test('AT-06: an agent acts only inside its mandate', async (t) => {
  const clock = fakeClock();
  const { alpha, owner: seller, bidder: hanna } = await world(t, { clock });
  const pub = await offer(seller);
  const limits = { currency: 'EUR', max_per_contract_minor: 30000, max_total_minor: 50000 };

  // no mandate at all
  const rogue = Key.generate();
  const noMandate = signObject({ ...buildEnvelope({ key: rogue, type: 'query', aud: alpha.did, body: { q: 'whoami' }, now: clock() }), on_behalf_of: hanna.did }, rogue);
  const res = await fetch(alpha.url + '/ompp/v0/query', { method: 'POST', body: JSON.stringify({ envelope: noMandate }) });
  assert.equal((await res.json()).error.code, 'mandate_required');

  // mandate signed by someone who is not the principal
  const forger = Key.generate();
  const forgedMandate = { ...buildMandate({ principalKey: forger, agent: rogue.did, scopes: ['read', 'proposal:write'], limits, notBefore: clock() - 1000, expiresAt: clock() + 3600_000 }), principal: hanna.did };
  const viaForged = new Agent({ key: rogue, mandate: forgedMandate, home: alpha.url, clock });
  await rejects(buy(viaForged, pub, seller, 10000), 'mandate_invalid');

  // a valid mandate, but used by a different key than the one it names
  const agent = agentFor(hanna, { limits });
  const thief = new Agent({ key: Key.generate(), mandate: agent.mandate, home: alpha.url, clock });
  await rejects(buy(thief, pub, seller, 10000), 'mandate_invalid');

  // within limits: works, and the node records who actually signed
  const who = await agent.query('whoami');
  assert.deepEqual([who.principal, who.signer, who.via_mandate], [hanna.did, agent.did, true]);
  const p1 = await buy(agent, pub, seller, 20000);
  const view = (await seller.thread({ thread_id: p1.thread_id })).proposals[0];
  assert.deepEqual([view.author, view.signer, view.via_mandate], [hanna.did, agent.did, true]);
  // what counts is what the principal would come to owe: a live proposal reserves the sum of her payments
  assert.deepEqual([view.totals.customer_owes_minor, await usage(agent)], [20000, 20000]);

  // per-contract limit ...
  const over = await rejects(buy(agent, pub, seller, 30001), 'budget_exceeded');
  assert.equal(over.details.limit, 'per_contract');
  // ... which is held against all instalments together, not against each of them
  const split = await rejects(buy(agent, pub, seller, [DRILL, pay('first', 20000, ['work']), pay('second', 10001, ['work'])]), 'budget_exceeded');
  assert.deepEqual([split.details.limit, split.details.amount_minor], ['per_contract', 30001]);
  // replacing its own live proposal does not double-count ...
  const p2 = await buy(agent, pub, seller, [DRILL, pay('first', 20000, ['work']), pay('second', 10000, ['work'])]);
  assert.equal(await usage(agent), 30000);
  // ... but a second commitment on another listing must fit into what is left
  const pub2 = await offer(seller, { title: 'Circular saw' });
  const total = await rejects(buy(agent, pub2, seller, 20001), 'budget_exceeded');
  assert.deepEqual([total.details.limit, total.details.committed_minor], ['total', 30000]);
  const p3 = await buy(agent, pub2, seller, 20000);
  assert.equal(await usage(agent), 50000);

  // accepting as payer is also a commitment: seller counters, agent may only accept what fits
  const pub3 = await offer(seller, { title: 'Workbench' });
  const small = agentFor(hanna, { limits: { currency: 'EUR', max_per_contract_minor: 9000, max_total_minor: 9000 } });
  const first = await buy(small, pub3, seller, 5000);
  assert.equal(await usage(small), 5000);
  const counter = await seller.propose({ listing_id: pub3.listing_id, listing_hash: pub3.listing_hash, thread_id: first.thread_id, terms: termsFor({ provider: seller.did, customer: hanna.did, price: 9500, title: 'Workbench' }) });
  assert.equal(await usage(small), 0, 'a superseded proposal can no longer be accepted and reserves nothing');
  await rejects(small.accept({ thread_id: first.thread_id, proposal_hash: counter.proposal_hash }), 'budget_exceeded');
  // the human can still decide to accept it herself, and then none of it counts against her agents
  const byHand = await hanna.accept({ thread_id: first.thread_id, proposal_hash: counter.proposal_hash });
  const signed = (await hanna.contract({ contract_id: byHand.contract_id })).acceptance;
  assert.deepEqual([signed.from, signed.mandate], [hanna.did, undefined]);
  assert.deepEqual([await usage(small), await usage(agent)], [0, 50000]);

  // contracts keep counting against the total; cancelling releases it
  const acc = await seller.accept({ thread_id: p2.thread_id, proposal_hash: p2.proposal_hash });
  assert.equal(await usage(agent), 50000);
  await seller.cancel({ contract_id: acc.contract_id, reason: 'out of stock' });
  assert.equal(await usage(agent), 20000);

  // paying before the seller has delivered is an authority of its own (max_unsecured_minor, 0 when absent), whatever the limits leave
  const upFront = (deposit) => [pay('deposit', deposit), { ...DRILL, after: ['deposit'] }, pay('rest', 5000, ['work'])];
  const early = await rejects(buy(agent, pub, seller, upFront(1000)), 'budget_exceeded');
  assert.deepEqual([early.details.limit, early.details.max_minor, early.details.amount_minor], ['unsecured', 0, 1000]);
  const trusted = agentFor(hanna, { limits: { ...limits, max_unsecured_minor: 1000 } });
  assert.equal((await rejects(buy(trusted, pub, seller, upFront(1001)), 'budget_exceeded')).details.limit, 'unsecured');
  assert.ok((await buy(trusted, pub, seller, upFront(1000))).proposal_hash);

  // scopes
  const reader = agentFor(hanna, { scopes: ['read'], limits });
  assert.equal((await reader.query('threads.list')).items.length, 3);
  const e = await rejects(buy(reader, pub2, seller, 100), 'scope_missing');
  assert.equal(e.details.required, 'proposal:write');
  const noRead = agentFor(hanna, { scopes: ['proposal:write'], limits });
  await rejects(noRead.query('threads.list'), 'scope_missing');
  // every message type asks for its own scope, and the node asks before it looks at the body
  const without = (...scopes) => agentFor(hanna, { scopes: ALL_SCOPES.filter((s) => !scopes.includes(s)), limits });
  for (const [type, scope] of Object.entries(SCOPE_OF)) {
    const r = await without(...scope.split(' or ')).send(type, {});
    assert.deepEqual([code(r), r.error.details.required], ['scope_missing', scope], type);
  }
  // storing a document is open to an agent that may publish or deliver: with either scope it is the empty body that is refused
  assert.equal(code(await without('listing:write', 'delivery:submit').send('blob.put', {})), 'scope_missing');
  for (const one of ['listing:write', 'delivery:submit']) assert.equal(code(await agentFor(hanna, { scopes: [one] }).send('blob.put', {})), 'schema_invalid', one);

  // contracts that exist already have two scopes of their own. Without contract:amend an agent concludes contracts but cannot touch them ...
  const pub4 = await offer(seller, { title: 'Spirit level' });
  const noAmend = without('contract:amend');
  const p4 = await buy(noAmend, pub4, seller, 10000);
  const c4 = (await seller.accept({ thread_id: p4.thread_id, proposal_hash: p4.proposal_hash })).contract_id;
  assert.equal(await usage(noAmend), 10000);
  const later = (x) => void (x.obligations.find((o) => o.id === 'work').due = { by: inDays(40, clock()) });
  assert.equal((await rejects(noAmend.amend({ contract_id: c4, change: later }), 'scope_missing')).details.required, 'contract:amend');
  const newDate = await seller.amend({ contract_id: c4, change: later });
  assert.equal((await rejects(noAmend.acceptAmendment({ contract_id: c4, proposal_hash: newDate.proposal_hash }), 'scope_missing')).details.required, 'contract:amend');
  // ... which the scope allows; a new date makes nobody owe more, so it needs no limits
  assert.equal((await agentFor(hanna, {}).acceptAmendment({ contract_id: c4, proposal_hash: newDate.proposal_hash })).revision, 2);
  // ... and without contract:notice it cannot put a statement on the record of a contract
  const notice = { contract_id: c4, text: 'The spirit level arrived without its case.' };
  assert.equal((await rejects(without('contract:notice').notify(notice), 'scope_missing')).details.required, 'contract:notice');
  assert.ok((await noAmend.notify(notice)).ok);

  // no limits means no money
  await rejects(buy(agentFor(hanna, {}), pub2, seller, 100), 'budget_exceeded');
  await rejects(buy(agentFor(hanna, { limits: { ...limits, currency: 'USD' } }), pub2, seller, 100), 'budget_exceeded');
  // the selling side owes nothing and gives nothing up: it needs no budget, only the scope
  const sellerAgent = agentFor(seller, {});
  const sold = await sellerAgent.accept({ thread_id: p3.thread_id, proposal_hash: p3.proposal_hash });
  assert.ok(sold.contract_id);
  assert.equal(await usage(agent), 20000, 'what the proposal reserved is what the contract now counts');

  // constraints
  await rejects(buy(agentFor(hanna, { limits, constraints: { categories: ['service'] } }), pub2, seller, 100), 'constraint_violation');
  assert.ok((await buy(agentFor(hanna, { limits: { ...limits, max_total_minor: 500000 }, constraints: { categories: ['goods'] } }), pub2, seller, 100)).proposal_hash);
  await rejects(agentFor(hanna, { limits, constraints: { nodes: [Key.generate().did] } }).query('whoami'), 'constraint_violation');
  // a proposal must not outlive the mandate behind it
  await rejects(buy(agentFor(hanna, { limits, expiresInSeconds: 3600 }), pub2, seller, 100, { validSeconds: 7200 }), 'constraint_violation');

  // principal-only actions
  assert.equal(code(await agent.send('mandate.revoke', { mandate_id: mandateId(agent.mandate) })), 'principal_required');
  assert.equal(code(await agent.send('participant.register', {})), 'principal_required');

  // expiry: of a mandate, and of what a proposal reserves
  const brief = agentFor(hanna, { limits, expiresInSeconds: 60 });
  assert.ok((await brief.query('whoami')).via_mandate);
  await buy(agent, pub, seller, 5000, { validSeconds: 30 });
  assert.equal(await usage(agent), 25000);
  clock.advance(61_000);
  await rejects(brief.query('whoami'), 'mandate_expired');
  assert.equal(await usage(agent), 20000, 'a proposal reserves for as long as it can be accepted, and no longer');

  // revocation: only the principal can revoke; afterwards the agent is locked out and its open proposal cannot be accepted
  const pub5 = await offer(seller, { title: 'Ladder' });
  const fresh = agentFor(hanna, { limits: { currency: 'EUR', max_per_contract_minor: 30000, max_total_minor: 30000 } });
  const pending = await buy(fresh, pub5, seller, 7000);
  await seller.revokeMandate({ mandate: fresh.mandate }); // someone else's "revocation" has no effect
  assert.ok((await fresh.query('whoami')).via_mandate);
  await hanna.revokeMandate({ mandate: fresh.mandate });
  await rejects(fresh.query('whoami'), 'mandate_revoked');
  const dead = await rejects(seller.accept({ thread_id: pending.thread_id, proposal_hash: pending.proposal_hash }), 'proposal_not_live');
  assert.equal(dead.details.status, 'revoked');
  // what was agreed under a mandate before it was revoked stays agreed
  await hanna.revokeMandate({ mandate: noAmend.mandate });
  await rejects(noAmend.query('whoami'), 'mandate_revoked');
  const kept = await hanna.contract({ contract_id: c4 });
  assert.deepEqual([kept.status, kept.revision, kept.revisions[0].proposal.from], ['active', 2, noAmend.did]);
});

test('AT-05: what a mandate has committed is told only to its agent and its principal', async (t) => {
  const { alpha, owner: seller, bidder: hanna } = await world(t);
  const stranger = await person(alpha, 'stranger');
  const agent = agentFor(hanna, { limits: { currency: 'EUR', max_per_contract_minor: 30000, max_total_minor: 50000 } });
  const mandate_id = mandateId(agent.mandate);
  await buy(agent, await offer(seller), seller, 20000);
  assert.equal(await usage(agent), 20000);
  assert.equal((await hanna.query('mandate.usage', { mandate_id })).committed_minor, 20000);
  // The seller has the whole mandate, limits included, in the envelope of the bid. Told what is committed
  // under it, the seller would know how much further the buyer's agent can go (spec §13.3).
  await rejects(seller.query('mandate.usage', { mandate_id }), 'forbidden');
  const told = await rejects(stranger.query('mandate.usage', { mandate_id }), 'forbidden');
  // and the answer is the same for an id that no mandate has, so ids cannot be probed
  assert.equal((await rejects(stranger.query('mandate.usage', { mandate_id: 'sha256:' + '00'.repeat(32) }), 'forbidden')).message, told.message);
});

test('AT-06: a proposal under a revoked mandate reserves nothing', async (t) => {
  const { owner: seller, bidder: hanna } = await world(t);
  const agent = agentFor(hanna, { limits: { currency: 'EUR', max_per_contract_minor: 30000, max_total_minor: 30000 } });
  const mandate_id = mandateId(agent.mandate);
  const pending = await buy(agent, await offer(seller), seller, 7000);
  assert.equal((await hanna.query('mandate.usage', { mandate_id })).committed_minor, 7000);
  await hanna.revokeMandate({ mandate: agent.mandate });
  await rejects(seller.accept({ thread_id: pending.thread_id, proposal_hash: pending.proposal_hash }), 'proposal_not_live');
  // A proposal reserves for exactly as long as it can be accepted (spec §6.2), and this one no longer can (spec §6.4).
  const after = await hanna.query('mandate.usage', { mandate_id });
  assert.deepEqual([after.revoked, after.committed_minor], [true, 0]);
});

test('AT-07: idempotency and replay', async (t) => {
  const { alpha, beta, owner } = await world(t);
  const body = { revision: 1, side: 'offer', category: 'goods', title: 'Bricks', units_total: 100, valid_until: inDays(5) };
  const env = buildEnvelope({ key: owner.key, type: 'listing.publish', aud: alpha.did, body });
  const first = await owner.post(env);
  const seq = alpha.journal.seq;
  const digest = alpha.engine.digest();

  const again = await owner.post(env);
  assert.ok(again.ok && again.duplicate);
  assert.deepEqual(again.receipt, first.receipt);
  assert.equal(alpha.journal.seq, seq);
  assert.equal(alpha.engine.digest(), digest);
  assert.equal((await owner.query('listings.mine')).items.length, 1);

  // same id, different content
  const reuse = buildEnvelope({ key: owner.key, type: 'listing.publish', aud: alpha.did, id: env.id, body: { ...body, title: 'Gold bricks' } });
  assert.equal(code(await owner.post(reuse)), 'id_reuse_conflict');
  // ids are scoped to the sender: another key using the same id is a different message
  const other = await person(alpha, 'other');
  const sameId = buildEnvelope({ key: other.key, type: 'listing.publish', aud: alpha.did, id: env.id, body });
  assert.ok((await other.post(sameId)).ok);

  // a stored receipt is returned even after the envelope's own lifetime has passed
  const shortLived = buildEnvelope({ key: owner.key, type: 'listing.publish', aud: alpha.did, body: { ...body, title: 'Tiles' }, ttlSeconds: 1 });
  const r1 = await owner.post(shortLived);
  await new Promise((r) => setTimeout(r, 1100));
  const r2 = await owner.post(shortLived);
  assert.ok(r2.duplicate);
  assert.deepEqual(r2.receipt, r1.receipt);

  // replaying node A's message at node B: B will not process it. An eavesdropper
  // who is not a participant of B cannot even have it relayed.
  const eavesdropper = new Agent({ key: Key.generate(), home: beta.url });
  const replay = await eavesdropper.post(env, { url: beta.url });
  assert.equal(code(replay), 'wrong_audience');
  assert.equal(replay.receipt.node, beta.did);
  assert.equal(beta.journal.seq, 0);
  // Direct processing at B is impossible by construction: the audience is signed.
  assert.throws(() => beta.engine.plan(env, undefined, Date.now()), (e) => e.code === 'wrong_audience');
});
