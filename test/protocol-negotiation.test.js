// Negotiation, contract formation, cancellation and domain coverage.
// Acceptance tests AT-02, AT-03, AT-08, AT-14 of the requirements this was built to.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, termsFor, ob, eur, inDays, rejects, fakeClock, EXAMPLES, EXAMPLE } from './helpers.js';
import { buildEnvelope, termsHash } from '../src/core/envelope.js';
import { verifyContract, totalsOf } from '../src/sdk/client.js';

const RAIL = 'https://openmarketplaceprotocol.org/rails/simulated';

async function world(t, opts = {}) {
  const clock = opts.clock;
  const nodes = await startNodes([{ name: 'alpha', ...opts.node }], { clock });
  t.after(nodes.stop);
  const owner = await person(nodes.alpha, 'owner', { clock });
  const bidder = await person(nodes.alpha, 'bidder', { clock });
  const rival = await person(nodes.alpha, 'rival', { clock });
  return { alpha: nodes.alpha, owner, bidder, rival };
}

const request = (owner, extra = {}) =>
  owner.publish({ side: 'request', category: 'service.planning', title: 'Plan a wall opening', units_total: 1, valid_until: inDays(30, owner.clock()), price: { ...eur(200000), kind: 'ceiling' }, ...extra });

// A bid or a counter is the usual pair of obligations: the work, then its payment of `price`.
const bid = (bidder, pub, owner, price, extra = {}) =>
  bidder.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: bidder.did, customer: owner.did, price }), ...extra });

const counter = (owner, pub, thread_id, bidder, price) =>
  owner.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id, terms: termsFor({ provider: bidder.did, customer: owner.did, price }) });

const states = (c) => Object.fromEntries(c.obligations.map((o) => [o.id, o.state]));
const note = (title) => [{ kind: 'note', title }];

test('AT-02a: retrying the same acceptance yields one contract and identical receipts', async (t) => {
  const { alpha, owner, bidder } = await world(t);
  const pub = await request(owner);
  const p = await bid(bidder, pub, owner, 150000);
  const env = buildEnvelope({ key: owner.key, type: 'proposal.accept', aud: alpha.did, body: { thread_id: p.thread_id, proposal_hash: p.proposal_hash, terms_hash: p.terms_hash } });
  const seqBefore = alpha.journal.seq;
  const [r1, r2, r3] = [await owner.post(env), await owner.post(env), await owner.post(env)];
  assert.ok(r1.ok && r2.ok && r3.ok);
  assert.equal(r1.duplicate, false);
  assert.ok(r2.duplicate && r3.duplicate);
  assert.deepEqual(r2.receipt, r1.receipt);
  assert.deepEqual(r3.receipt, r1.receipt);
  assert.equal(alpha.journal.seq, seqBefore + 1, 'exactly one journal entry');
  assert.equal((await owner.query('contracts.list')).items.length, 1);
});

test('AT-02b: a second, different acceptance of the same proposal is refused', async (t) => {
  const { owner, bidder } = await world(t);
  const pub = await request(owner, { units_total: 5 });
  const p = await bid(bidder, pub, owner, 150000);
  const first = await owner.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  const e = await rejects(owner.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash }), 'already_accepted');
  assert.equal(e.details.contract_id, first.contract_id);
  assert.equal((await owner.query('contracts.list')).items.length, 1);
});

test('AT-02c: two proposals on a one-unit listing accepted at once yield exactly one contract', async (t) => {
  const { owner, bidder, rival } = await world(t);
  const pub = await request(owner);
  const p1 = await bid(bidder, pub, owner, 150000);
  const p2 = await bid(rival, pub, owner, 140000);
  const results = await Promise.allSettled([
    owner.accept({ thread_id: p1.thread_id, proposal_hash: p1.proposal_hash }),
    owner.accept({ thread_id: p2.thread_id, proposal_hash: p2.proposal_hash }),
  ]);
  const won = results.filter((r) => r.status === 'fulfilled');
  const lost = results.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.equal(lost[0].reason.code, 'listing_closed');
  assert.equal((await owner.query('contracts.list')).items.length, 1);
  const listing = (await owner.search({ status: 'any' })).items.find((i) => i.summary.listing_id === pub.listing_id);
  assert.equal(listing.summary.status, 'closed');
  assert.equal(listing.summary.units_available, 0);
  // the losing bidder is told the listing closed
  const loser = won[0].value.thread_id === p1.thread_id ? rival : bidder;
  assert.ok((await loser.query('events.list')).items.some((e) => e.type === 'listing.closed'));
});

test('AT-03: stale, expired, unknown and altered proposals cannot be accepted', async (t) => {
  const clock = fakeClock();
  const { alpha, owner, bidder } = await world(t, { clock });
  const pub = await request(owner);

  // stale: replaced by a counter
  const p1 = await bid(bidder, pub, owner, 180000);
  const c1 = await counter(owner, pub, p1.thread_id, bidder, 150000);
  const stale = await rejects(owner.accept({ thread_id: p1.thread_id, proposal_hash: p1.proposal_hash }), 'proposal_stale');
  assert.equal(stale.details.latest, c1.proposal_hash);
  // the thread shows the counter, with what the customer would owe under it
  const latest = (await bidder.query('threads.list')).items[0].latest;
  assert.deepEqual([latest.proposal_hash, latest.status, latest.totals.customer_owes_minor], [c1.proposal_hash, 'live', 150000]);

  // a counter that cites an outdated proposal
  const raw = (body) => bidder.send('proposal.submit', body);
  const terms = termsFor({ provider: bidder.did, customer: owner.did, price: 160000 });
  const outdated = await raw({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: p1.thread_id, seq: 2, supersedes: p1.proposal_hash, terms, valid_until: inDays(3, clock()) });
  assert.equal(outdated.error.code, 'sequence_conflict');
  assert.equal(outdated.error.details.expected_seq, 3);

  // unknown hash: nothing with that hash exists in the thread
  const mism = await bidder.send('proposal.accept', { thread_id: p1.thread_id, proposal_hash: 'sha256:' + 'ab'.repeat(32), terms_hash: c1.terms_hash });
  assert.equal(mism.error.code, 'proposal_mismatch');

  // right proposal, wrong terms hash
  const wrongTerms = await bidder.send('proposal.accept', { thread_id: p1.thread_id, proposal_hash: c1.proposal_hash, terms_hash: termsHash({ ...terms, notes: 'cheaper' }) });
  assert.equal(wrongTerms.error.code, 'proposal_mismatch');

  // the author cannot accept their own proposal
  await rejects(owner.accept({ thread_id: p1.thread_id, proposal_hash: c1.proposal_hash }), 'forbidden');

  // an envelope in which the amount of the payment was changed after signing
  const signed = buildEnvelope({ key: bidder.key, type: 'proposal.submit', aud: alpha.did, now: clock(), body: { listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: p1.thread_id, seq: 3, supersedes: c1.proposal_hash, terms, valid_until: inDays(3, clock()) } });
  const tampered = structuredClone(signed);
  tampered.body.terms.obligations.find((o) => o.id === 'payment').amount_minor = 1;
  assert.equal((await bidder.post(tampered)).error.code, 'bad_signature');

  // expired: valid for one hour, accepted after two
  const p3 = await bidder.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: p1.thread_id, terms, validSeconds: 3600 });
  clock.advance(2 * 3600_000);
  await rejects(owner.accept({ thread_id: p1.thread_id, proposal_hash: p3.proposal_hash }), 'proposal_expired');
  assert.equal((await owner.query('contracts.list')).items.length, 0);

  // withdrawn and declined proposals are not live
  const p4 = await bidder.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: p1.thread_id, terms });
  await rejects(owner.withdrawProposal({ thread_id: p1.thread_id, proposal_hash: p4.proposal_hash }), 'forbidden');
  await bidder.withdrawProposal({ thread_id: p1.thread_id, proposal_hash: p4.proposal_hash });
  const dead = await rejects(owner.accept({ thread_id: p1.thread_id, proposal_hash: p4.proposal_hash }), 'proposal_not_live');
  assert.equal(dead.details.status, 'withdrawn');
  const p5 = await bidder.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: p1.thread_id, terms });
  await rejects(bidder.declineProposal({ thread_id: p1.thread_id, proposal_hash: p5.proposal_hash }), 'forbidden');
  await owner.declineProposal({ thread_id: p1.thread_id, proposal_hash: p5.proposal_hash, reason: 'too slow' });
  await rejects(owner.accept({ thread_id: p1.thread_id, proposal_hash: p5.proposal_hash }), 'proposal_not_live');
});

test('contract: immutable terms, both signatures, verifiable without trusting the node', async (t) => {
  const { alpha, owner, bidder, rival } = await world(t);
  const pub = await request(owner);
  const p = await bid(bidder, pub, owner, 150000);
  const acc = await owner.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  assert.deepEqual([acc.terms_hash, acc.revision, acc.status, acc.listing_status], [p.terms_hash, 1, 'active', 'closed']);
  const c = await bidder.contract({ contract_id: acc.contract_id });
  assert.deepEqual(verifyContract(c), []);
  assert.equal(c.terms_hash, termsHash(c.terms));
  assert.equal(c.provider, bidder.did);
  assert.equal(c.customer, owner.did);
  // where it was formed, and its identifier, which is derived from the accepting message
  assert.deepEqual([c.host, c.listing_id, c.thread_id], [alpha.did, pub.listing_id, p.thread_id]);
  assert.equal(c.id, 'ctr_' + acc.receipt.message_hash.slice(7, 31));

  // one revision, and it holds exactly the two messages the parties signed
  assert.deepEqual([c.status, c.revision, c.revisions.length], ['active', 1, 1]);
  const [r] = c.revisions;
  assert.deepEqual([r.revision, r.terms_hash, r.proposal_hash, r.checks, r.at], [1, c.terms_hash, p.proposal_hash, [], c.created_at]);
  assert.deepEqual(r.proposal, p.envelope);
  assert.deepEqual(r.acceptance, acc.envelope);
  assert.deepEqual(r.proposal.body.terms, c.terms);
  assert.deepEqual(r.acceptance.body, { thread_id: p.thread_id, proposal_hash: p.proposal_hash, terms_hash: c.terms_hash });
  // the copies at the top of the record are those of the current revision
  assert.deepEqual([c.proposal, c.acceptance, c.proposal_hash], [r.proposal, r.acceptance, r.proposal_hash]);
  // there is no price: what each party owes is derived from the obligations, and state lives on them
  assert.deepEqual(c.totals, { currency: 'EUR', customer_owes_minor: 150000, provider_owes_minor: 0 });
  assert.deepEqual(c.totals, totalsOf(c.terms));
  assert.deepEqual(c.obligations.map((o) => [o.id, o.state, o.revision_added]), [['work', 'open', 1], ['payment', 'pending', 1]]);
  assert.deepEqual([c.amendments, c.notices, c.cancellation], [[], [], null]);

  // A node (or anyone) altering the stored terms is caught by the client-side check,
  const forged = structuredClone(c);
  forged.terms.obligations.find((o) => o.id === 'payment').amount_minor = 1;
  assert.ok(verifyContract(forged).includes('contract terms differ from the terms both parties signed'));
  // also when it rewrites the hash of the terms to fit,
  forged.terms_hash = termsHash(forged.terms);
  assert.ok(verifyContract(forged).includes('current revision is not the last revision on record'));
  // and the hash in the revision as well: both signatures are over other terms.
  forged.revisions[0].terms_hash = forged.terms_hash;
  assert.ok(verifyContract(forged).includes('revision 1: terms hash mismatch'));
  assert.ok(verifyContract(forged).includes('revision 1: acceptance cites different terms'));

  // The signed proposal cannot be altered either,
  const forged2 = structuredClone(c);
  forged2.revisions[0].proposal.body.terms.obligations.find((o) => o.id === 'payment').amount_minor = 1;
  const problems = verifyContract(forged2);
  assert.ok(problems.includes('revision 1 proposal: signature does not verify'));
  assert.ok(problems.includes('revision 1: proposal hash mismatch'));
  assert.ok(problems.includes('revision 1: terms hash mismatch'));
  // and an acceptance that somebody else signed, validly, is not the other party's.
  const forged3 = structuredClone(c);
  forged3.revisions[0].acceptance = buildEnvelope({ key: rival.key, type: 'proposal.accept', aud: alpha.did, body: r.acceptance.body });
  const strangers = verifyContract(forged3);
  assert.ok(strangers.includes('revision 1: signers are not the two parties'));
  assert.ok(!strangers.some((x) => x.includes('signature does not verify')), 'the signature itself is good');

  // the thread shows the proposal as accepted and names the contract; summaries carry the same derived totals
  const thread = await owner.thread({ thread_id: p.thread_id });
  assert.equal(thread.proposals[0].status, 'accepted');
  assert.equal(thread.proposals[0].contract_id, acc.contract_id);
  assert.deepEqual(thread.proposals[0].totals, c.totals);
  const [summary] = (await owner.query('contracts.list')).items;
  assert.deepEqual([summary.contract_id, summary.status, summary.revision, summary.terms_hash, summary.totals], [c.id, 'active', 1, c.terms_hash, c.totals]);
});

test('terms must name exactly the two parties in the roles the listing implies', async (t) => {
  const { owner, bidder, rival } = await world(t);
  const pub = await request(owner);
  const send = (terms) => bidder.send('proposal.submit', { listing_id: pub.listing_id, listing_hash: pub.listing_hash, seq: 1, supersedes: null, terms, valid_until: inDays(2) });
  const mine = (extra) => termsFor({ provider: bidder.did, customer: owner.did, price: 1000, extra });
  // roles swapped: on a request the owner is the customer
  assert.equal((await send(termsFor({ provider: owner.did, customer: bidder.did, price: 1000 }))).error.code, 'terms_invalid');
  // a third party smuggled in
  assert.equal((await send(termsFor({ provider: rival.did, customer: owner.did, price: 1000 }))).error.code, 'terms_invalid');
  // an obligation names its debtor by role, so nobody else can be made to owe anything
  assert.equal((await send(mine({ obligations: [{ id: 'work', kind: 'deliver', debtor: rival.did, what: 'Work' }] }))).error.code, 'schema_invalid');
  // a currency other than the listing's, a rail the node does not offer
  assert.equal((await send(mine({ currency: 'USD' }))).error.code, 'terms_invalid');
  assert.equal((await send(mine({ rail: 'sepa:credit-transfer' }))).error.code, 'unsupported_rail');
  // fractional amounts cannot be signed at all, and a node cannot verify them
  const fractional = termsFor({ provider: bidder.did, customer: owner.did, price: 10.5 });
  await assert.rejects(send(fractional), TypeError);
  const forgedEnv = { ...buildEnvelope({ key: bidder.key, type: 'proposal.submit', aud: (await bidder.describe()).node, body: {} }) };
  forgedEnv.body = { listing_id: pub.listing_id, listing_hash: pub.listing_hash, seq: 1, supersedes: null, terms: fractional, valid_until: inDays(2) };
  assert.equal((await bidder.post(forgedEnv)).error.code, 'bad_signature');
  // the owner cannot open a thread with themselves
  const self = await owner.send('proposal.submit', { listing_id: pub.listing_id, listing_hash: pub.listing_hash, seq: 1, supersedes: null, terms: termsFor({ provider: owner.did, customer: owner.did, price: 1 }), valid_until: inDays(2) });
  assert.equal(self.error.code, 'schema_invalid');
  // a bidder cannot write into another bidder's thread
  const p = await bid(rival, pub, owner, 1000);
  const intrude = await bidder.send('proposal.submit', { listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: p.thread_id, seq: 2, supersedes: p.proposal_hash, terms: termsFor({ provider: bidder.did, customer: owner.did, price: 1 }), valid_until: inDays(2) });
  assert.equal(intrude.error.code, 'forbidden');
});

test('listing revisions, withdrawal and expiry', async (t) => {
  const clock = fakeClock();
  const { owner, bidder } = await world(t, { clock });
  const pub = await request(owner, { valid_until: inDays(2, clock()) });
  const base = { side: 'request', category: 'service.planning', title: 'Plan a wall opening (rev 2)', units_total: 1, valid_until: inDays(2, clock()) };

  assert.equal((await bidder.send('listing.publish', { ...base, listing_id: pub.listing_id, revision: 2 })).error.code, 'forbidden');
  assert.equal((await owner.send('listing.publish', { ...base, listing_id: pub.listing_id, revision: 3 })).error.code, 'revision_conflict');
  assert.equal((await owner.send('listing.publish', { ...base, revision: 2 })).error.code, 'revision_conflict');
  assert.equal((await owner.send('listing.publish', { ...base, listing_id: pub.listing_id, revision: 2, side: 'offer' })).error.code, 'invalid_state');
  const rev2 = await owner.must('listing.publish', { ...base, listing_id: pub.listing_id, revision: 2 });
  assert.equal(rev2.receipt.result.listing_id, pub.listing_id);

  // a proposal against the old revision is refused; against the new one it is fine
  await rejects(bid(bidder, pub, owner, 1000), 'listing_revision_mismatch');
  const current = { listing_id: pub.listing_id, listing_hash: rev2.receipt.result.listing_hash };
  const p = await bid(bidder, current, owner, 1000);

  // expiry is evaluated against the host's clock
  clock.advance(3 * 86400_000);
  await rejects(owner.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash }), 'proposal_expired');
  const late = await bidder.send('proposal.submit', { ...current, thread_id: p.thread_id, seq: 2, supersedes: p.proposal_hash, terms: termsFor({ provider: bidder.did, customer: owner.did, price: 1000 }), valid_until: inDays(1, clock()) });
  assert.equal(late.error.code, 'listing_expired');
  assert.equal((await owner.search({ status: 'expired' })).items.length, 1);

  // withdrawal
  const pub2 = await request(owner, { valid_until: inDays(30, clock()) });
  await rejects(bidder.withdrawListing(pub2.listing_id), 'forbidden');
  await owner.withdrawListing(pub2.listing_id, 'no longer needed');
  await rejects(bid(bidder, pub2, owner, 1000), 'listing_closed');
  await rejects(owner.withdrawListing(pub2.listing_id), 'invalid_state');
  assert.equal((await owner.send('listing.publish', { ...base, valid_until: inDays(30, clock()), listing_id: pub2.listing_id, revision: 2 })).error.code, 'invalid_state');
});

test('AT-08: cancellation and conflicting actions are decided by arrival order', async (t) => {
  const { owner, bidder, rival } = await world(t);
  const pub = await request(owner);
  const award = async (who, price) => {
    const p = await bid(who, pub, owner, price);
    return owner.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  };
  const listing = async () => {
    const { status, units_available } = (await owner.search({ status: 'any' })).items.find((i) => i.summary.listing_id === pub.listing_id).summary;
    return [status, units_available];
  };
  const pay = (who, contract_id, amount) => who.send('settlement.instruct', { contract_id, obligation: 'payment', amount });

  // ── first contract: the provider steps back before anything was delivered ──
  const first = await award(bidder, 150000);
  const id = first.contract_id;
  assert.deepEqual(await listing(), ['closed', 0]);

  // strangers cannot touch it, and learn nothing about whether it exists
  const probe = (contract_id) => rival.send('contract.cancel', { contract_id, terms_hash: first.terms_hash, reason: 'x' });
  const [existing, missing] = [await probe(id), await probe('ctr_doesnotexist0000')];
  assert.equal(existing.error.code, 'forbidden');
  assert.deepEqual(missing.error, existing.error);
  await rejects(rival.contract({ contract_id: id }), 'forbidden');
  await rejects(rival.contract({ contract_id: 'ctr_doesnotexist0000' }), 'forbidden');

  // settlement before anything was delivered: the payment is pending until the work is accepted
  const early = await pay(owner, id, eur(150000));
  assert.deepEqual([early.error.code, early.error.details.state], ['invalid_state', 'pending']);

  // cancel while active: every obligation becomes void, capacity returns and the listing reopens
  const cancelled = await bidder.cancel({ contract_id: id, reason: 'capacity problem' });
  assert.deepEqual(await listing(), ['open', 1]);
  const gone = await owner.contract({ contract_id: id });
  assert.equal(gone.status, 'cancelled');
  assert.deepEqual(states(gone), { work: 'void', payment: 'void' });
  // the record holds the cancelling message itself: who signed it, and which terms it gave up
  assert.deepEqual(gone.cancellation.envelope, cancelled.envelope);
  assert.deepEqual([gone.cancellation.by, cancelled.envelope.from, cancelled.envelope.body.terms_hash], [bidder.did, bidder.did, gone.terms_hash]);
  // cancelled is final: nothing is delivered, paid or cancelled after it
  await rejects(bidder.deliver({ contract_id: id, obligation: 'work', evidence: note('late') }), 'invalid_state');
  assert.equal((await pay(owner, id, eur(150000))).error.code, 'invalid_state');
  await rejects(owner.cancel({ contract_id: id, reason: 'again' }), 'invalid_state');

  // ── second contract: the rival takes the reopened listing; the customer steps back while a delivery awaits review ──
  const id2 = (await award(rival, 155000)).contract_id;
  assert.deepEqual(await listing(), ['closed', 0]);
  const draft = await rival.deliver({ contract_id: id2, evidence: note('draft') });
  assert.equal(ob(await owner.contract({ contract_id: id2 }), 'work').state, 'delivered');
  // a delivery that was only submitted does not prevent it: it becomes void with the rest, and the unit returns
  await owner.cancel({ contract_id: id2, reason: 'changed plans' });
  const voided = await rival.contract({ contract_id: id2 });
  assert.deepEqual([voided.status, states(voided)], ['cancelled', { work: 'void', payment: 'void' }]);
  assert.deepEqual(ob(voided, 'work').deliveries.map((d) => d.status), ['void']);
  assert.deepEqual(await listing(), ['open', 1]);
  // a review that arrives after the cancellation finds nothing to review
  await rejects(owner.acceptDelivery({ contract_id: id2, delivery_hash: draft.delivery_hash }), 'invalid_state');
  await rejects(owner.rejectDelivery({ contract_id: id2, delivery_hash: draft.delivery_hash, reason: 'too late' }), 'invalid_state');

  // ── third contract: the first bidder is back, in the thread it already has ──
  const id3 = (await award(bidder, 155000)).contract_id;
  const thread = await bidder.thread({ thread_id: first.thread_id });
  assert.deepEqual(thread.proposals.map((x) => [x.seq, x.status, x.contract_id]), [[1, 'accepted', id], [2, 'accepted', id3]]);

  // only the debtor delivers, and the creditor, not the debtor, reviews
  await rejects(owner.deliver({ contract_id: id3, obligation: 'work', evidence: note('x') }), 'forbidden');
  const d1 = await bidder.deliver({ contract_id: id3, evidence: note('first attempt') });
  await rejects(bidder.acceptDelivery({ contract_id: id3, delivery_hash: d1.delivery_hash }), 'forbidden');
  await rejects(bidder.rejectDelivery({ contract_id: id3, delivery_hash: d1.delivery_hash, reason: 'x' }), 'forbidden');
  // submitted is not accepted: the payment is still pending
  const unaccepted = await pay(owner, id3, eur(155000));
  assert.deepEqual([unaccepted.error.code, unaccepted.error.details.state], ['invalid_state', 'pending']);

  // reject, redeliver, accept: of two reviews of one delivery, the first to arrive decides
  await owner.rejectDelivery({ contract_id: id3, delivery_hash: d1.delivery_hash, reason: 'drawing is missing' });
  const reopened = await owner.contract({ contract_id: id3 });
  assert.deepEqual([reopened.status, ob(reopened, 'work').state], ['active', 'open']);
  await rejects(owner.acceptDelivery({ contract_id: id3, delivery_hash: d1.delivery_hash }), 'invalid_state');
  const d2 = await bidder.deliver({ contract_id: id3, evidence: note('second attempt') });
  await rejects(owner.acceptDelivery({ contract_id: id3, delivery_hash: d1.delivery_hash }), 'invalid_state');
  await owner.acceptDelivery({ contract_id: id3, delivery_hash: d2.delivery_hash });
  await rejects(owner.rejectDelivery({ contract_id: id3, delivery_hash: d2.delivery_hash, reason: 'second thoughts' }), 'invalid_state');

  // the first accepted delivery ends the right to cancel, for both sides
  for (const who of [bidder, owner]) {
    const refused = await rejects(who.cancel({ contract_id: id3, reason: 'changed my mind' }), 'invalid_state');
    assert.deepEqual([refused.details.obligation, refused.details.state], ['work', 'accepted']);
  }

  // settlement: wrong amount, wrong currency, wrong party, then once and only once
  assert.equal((await pay(owner, id3, eur(1))).error.code, 'amount_mismatch');
  assert.equal((await pay(owner, id3, { currency: 'USD', amount_minor: 155000 })).error.code, 'amount_mismatch');
  assert.equal((await pay(bidder, id3, eur(155000))).error.code, 'forbidden');
  await owner.settle({ contract_id: id3 });
  assert.equal((await pay(owner, id3, eur(155000))).error.code, 'invalid_state');
  const done = await bidder.contract({ contract_id: id3 });
  assert.equal(done.status, 'complete');
  const settlement = ob(done, 'payment').settlement;
  assert.equal(settlement.simulated, true);
  assert.equal(settlement.rail, RAIL);
  assert.deepEqual(settlement.amount, eur(155000));
  assert.deepEqual([settlement.obligation, settlement.status, settlement.payer, settlement.payee], ['payment', 'settled', owner.did, bidder.did]);
  assert.deepEqual(ob(done, 'work').deliveries.map((d) => d.status), ['rejected', 'accepted']);
  // each delivery carries the review its creditor signed for it, and no other
  const [turnedDown, taken] = ob(done, 'work').deliveries;
  assert.deepEqual([turnedDown.hash, turnedDown.review.type, turnedDown.review.body.delivery_hash, turnedDown.accepted_by], [d1.delivery_hash, 'delivery.reject', d1.delivery_hash, null]);
  assert.deepEqual([taken.hash, taken.review.type, taken.review.body.delivery_hash, taken.accepted_by, taken.review.from], [d2.delivery_hash, 'delivery.accept', d2.delivery_hash, 'creditor', owner.did]);
  // a complete contract keeps its unit
  assert.deepEqual(await listing(), ['closed', 0]);
});

test('AT-08: nothing is performed ahead of the agreed order, and a message signed for an earlier state is refused on arrival', async (t) => {
  const { alpha, owner, bidder } = await world(t);
  const pub = await request(owner);
  const find = async () => (await owner.search({ status: 'any' })).items.find((i) => i.summary.listing_id === pub.listing_id).summary;
  // the concept, then its payment, then the signed originals
  const terms = termsFor({
    provider: bidder.did, customer: owner.did, price: 150000, title: 'Structural concept',
    extra: {
      obligations: [
        { id: 'work', kind: 'deliver', debtor: 'provider', what: 'Structural concept' },
        { id: 'payment', kind: 'pay', debtor: 'customer', amount_minor: 150000, after: ['work'] },
        { id: 'originals', kind: 'deliver', debtor: 'provider', what: 'Signed originals by post', after: ['payment'] },
      ],
    },
  });
  const p = await bidder.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms });
  const id = (await owner.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash })).contract_id;
  const get = () => owner.contract({ contract_id: id });
  const rev1 = await get();
  assert.deepEqual(states(rev1), { work: 'open', payment: 'pending', originals: 'pending' });

  // a pending obligation can be neither delivered nor paid, not even by the party that owes it
  const tooEarly = await bidder.send('delivery.submit', { contract_id: id, obligation: 'originals', evidence: note('posted') });
  assert.deepEqual([tooEarly.error.code, tooEarly.error.details.state], ['invalid_state', 'pending']);
  const unpaid = await owner.send('settlement.instruct', { contract_id: id, obligation: 'payment', amount: eur(150000) });
  assert.deepEqual([unpaid.error.code, unpaid.error.details.state], ['invalid_state', 'pending']);

  // The provider asks for a later date and then signs a cancellation of the terms it knows. The customer's
  // acceptance of the new date arrives first, so the cancellation cites terms that are no longer the current ones.
  const due = (days) => (x) => void (x.obligations.find((o) => o.id === 'work').due = { by: inDays(days) });
  const moved = await bidder.amend({ contract_id: id, change: due(30) });
  const cancel = buildEnvelope({ key: bidder.key, type: 'contract.cancel', aud: alpha.did, body: { contract_id: id, terms_hash: rev1.terms_hash, reason: 'no capacity before the old date' } });
  const agreed = await owner.acceptAmendment({ contract_id: id, proposal_hash: moved.proposal_hash });
  const seq = alpha.journal.seq;
  const outdated = await bidder.post(cancel);
  assert.equal(outdated.error.code, 'invalid_state');
  assert.deepEqual([outdated.error.details.current, outdated.error.details.revision], [agreed.terms_hash, 2]);
  assert.equal(alpha.journal.seq, seq, 'a refused message leaves no trace');
  assert.deepEqual([(await get()).status, (await get()).revision, (await find()).status], ['active', 2, 'closed']);

  // The mirror image: the provider signs its acceptance of a further change, and the customer's cancellation,
  // which cites the current terms, arrives first.
  const again = await owner.amend({ contract_id: id, change: due(45) });
  const accept = buildEnvelope({ key: bidder.key, type: 'proposal.accept', aud: alpha.did, body: { thread_id: p.thread_id, proposal_hash: again.proposal_hash, terms_hash: again.terms_hash } });
  await owner.cancel({ contract_id: id, reason: 'changed plans' });
  const tooLate = await bidder.post(accept);
  assert.deepEqual([tooLate.error.code, tooLate.error.details.status], ['proposal_stale', 'cancelled']);
  const end = await get();
  assert.deepEqual([end.status, end.revision, states(end)], ['cancelled', 2, { work: 'void', payment: 'void', originals: 'void' }]);
  assert.deepEqual([(await find()).status, (await find()).units_available], ['open', 1]);
});

test('AT-14: stock is counted, never oversold', async (t) => {
  const { owner: seller, bidder: buyer, rival } = await world(t);
  const LABEL = EXAMPLE.labelled; // a vocabulary this node does not offer: what is said in it is carried as it is
  const pub = await seller.publish({
    side: 'offer', category: 'goods.building-materials', title: 'Oak shelf board 80 x 20 cm', units_total: 10, unit: 'piece', valid_until: inDays(30),
    price: { ...eur(2400), kind: 'fixed', per: 'unit' },
    profiles: { [LABEL]: { colour: 'green', weight_g: 2400 } },
  });
  // an order: the boards are shipped, then paid; the terms say something in the vocabulary of that profile too
  const order = (who, units) => who.propose({
    listing_id: pub.listing_id, listing_hash: pub.listing_hash,
    terms: termsFor({ provider: seller.did, customer: who.did, price: 2400 * units, units, title: `${units} oak shelf boards`, extra: { profiles: { [LABEL]: { gift_wrapped: true } } } }),
  });
  const o1 = await order(buyer, 3);
  const acc = await seller.accept({ thread_id: o1.thread_id, proposal_hash: o1.proposal_hash });
  assert.equal(acc.listing_status, 'open');
  const stock = async () => (await buyer.search({ status: 'any' })).items[0].summary;
  assert.equal((await stock()).units_available, 7);
  const bought = await buyer.contract({ contract_id: acc.contract_id });
  assert.deepEqual([bought.terms.units, bought.totals.customer_owes_minor], [3, 7200]);

  // more than is left: refused when proposed
  const tooMany = await rejects(order(rival, 8), 'insufficient_units');
  assert.equal(tooMany.details.available, 7);

  // two orders that each fit but not together: the second acceptance is refused
  const o2 = await order(rival, 5);
  const o3 = await buyer.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: o1.thread_id, terms: termsFor({ provider: seller.did, customer: buyer.did, price: 2400 * 4, units: 4, title: '4 more' }) });
  await seller.accept({ thread_id: o2.thread_id, proposal_hash: o2.proposal_hash });
  const short = await rejects(seller.accept({ thread_id: o3.thread_id, proposal_hash: o3.proposal_hash }), 'insufficient_units');
  assert.deepEqual([short.details.available, short.details.requested], [2, 4]);
  assert.equal((await stock()).units_available, 2);
  assert.equal((await seller.query('contracts.list')).items.length, 2);

  // a cancelled order puts its boards back, and the order that did not fit can now be accepted
  await buyer.cancel({ contract_id: acc.contract_id, reason: 'four boards are needed, not three' });
  assert.equal((await stock()).units_available, 5);
  const fits = await seller.accept({ thread_id: o3.thread_id, proposal_hash: o3.proposal_hash });
  assert.equal(fits.listing_status, 'open');
  assert.deepEqual([(await stock()).units_available, (await stock()).status], [1, 'open']);
  assert.deepEqual((await seller.query('contracts.list')).items.map((i) => i.status).sort(), ['active', 'active', 'cancelled']);
});

test('AT-14: one flat, two applicants, exactly one reservation, under a vocabulary the listing says must be understood', async (t) => {
  const { owner: landlord, bidder: tara, rival: timo } = await world(t, { node: EXAMPLES });
  const RE = EXAMPLE.labelled; // the example vocabulary stands in for that of a sector; this node offers it
  const pub = await landlord.publish({
    side: 'offer', category: 'real-estate.rental', title: '2-room flat, 54 m², balcony', units_total: 1, unit: 'flat', valid_until: inDays(30),
    price: { ...eur(30000), kind: 'fixed' }, region: { country: 'DE', area: 'Augsburg' },
    profiles: { [RE]: { colour: 'blue', weight_g: 54 } },
    critical: [RE],
  }, { private: { details: 'Exact address: SYNTHETIC Beispielstraße 12, 3rd floor' } });
  // the landlord holds the flat for the applicant, who then pays the reservation fee
  const reservation = (who, data = { gift_wrapped: false }) =>
    termsFor({ provider: landlord.did, customer: who.did, price: 30000, title: 'Reservation of the 2-room flat', extra: { profiles: { [RE]: data }, critical: [RE] } });
  const apply = (who) => who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: reservation(who) });
  const flat = async () => {
    const { status, units_available } = (await tara.search({ status: 'any' })).items.find((i) => i.summary.listing_id === pub.listing_id).summary;
    return [status, units_available];
  };
  const a1 = await apply(tara);
  const a2 = await apply(timo);
  // applicants do not see each other
  assert.equal((await tara.query('threads.list')).items.length, 1);
  await rejects(tara.thread({ thread_id: a2.thread_id }), 'forbidden');

  // what is said in the vocabulary has to be what the vocabulary allows
  const revise = (terms) => tara.send('proposal.submit', { listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: a1.thread_id, seq: 2, supersedes: a1.proposal_hash, valid_until: inDays(2), terms });
  const lease = await revise(reservation(tara, { gift_wrapped: 'no' }));
  assert.deepEqual([lease.error.code, lease.error.details.profile], ['schema_invalid', RE]);

  const reserved = await landlord.accept({ thread_id: a2.thread_id, proposal_hash: a2.proposal_hash });
  await rejects(landlord.accept({ thread_id: a1.thread_id, proposal_hash: a1.proposal_hash }), 'listing_closed');
  assert.equal((await landlord.query('contracts.list')).items.length, 1);
  assert.deepEqual(await flat(), ['closed', 0]);
  // while the flat is reserved, nothing more can be proposed on it
  assert.equal((await revise(reservation(tara))).error.code, 'listing_closed');

  // the reservation is given up: the flat is free again, and the other applicant, whose proposal still stands, gets it
  await timo.cancel({ contract_id: reserved.contract_id, reason: 'found another flat' });
  assert.deepEqual(await flat(), ['open', 1]);
  await landlord.accept({ thread_id: a1.thread_id, proposal_hash: a1.proposal_hash });
  assert.deepEqual(await flat(), ['closed', 0]);
  assert.deepEqual((await landlord.query('contracts.list')).items.map((i) => i.status).sort(), ['active', 'cancelled'], 'still exactly one reservation');

  const invalidListing = await landlord.send('listing.publish', { revision: 1, side: 'offer', category: 'real-estate.sale', title: 'x', units_total: 1, valid_until: inDays(3), profiles: { [RE]: { colour: 'mauve' } } });
  assert.equal(invalidListing.error.code, 'schema_invalid');
});

test('AT-14 profiles: unknown ones are carried untouched unless marked critical', async (t) => {
  const { owner, bidder } = await world(t);
  const X = 'com.example:boat-charter/2';
  const pub = await owner.publish({ side: 'offer', category: 'service.charter', title: 'Sailing boat, weekly', units_total: 1, valid_until: inDays(9), profiles: { [X]: { berths: 6, skipper: true } } });
  const found = (await bidder.search({ profile: X })).items[0];
  assert.deepEqual(found.record.envelope.body.profiles[X], { berths: 6, skipper: true });
  const crit = await owner.send('listing.publish', { revision: 1, side: 'offer', category: 'service.charter', title: 'Boat', units_total: 1, valid_until: inDays(9), profiles: { [X]: { berths: 6 } }, critical: [X] });
  assert.equal(crit.error.code, 'unsupported_critical_profile');
  const dangling = await owner.send('listing.publish', { revision: 1, side: 'offer', category: 'service.charter', title: 'Boat', units_total: 1, valid_until: inDays(9), critical: [X] });
  assert.equal(dangling.error.code, 'schema_invalid');
  const terms = termsFor({ provider: owner.did, customer: bidder.did, price: 90000, extra: { profiles: { [X]: { weeks: 1 } }, critical: [X] } });
  await rejects(bidder.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms }), 'unsupported_critical_profile');
  delete terms.critical;
  const ok = await bidder.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms });
  assert.ok(ok.proposal_hash);
});
