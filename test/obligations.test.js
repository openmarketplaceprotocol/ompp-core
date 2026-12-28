// Obligations, acceptance by lapse, cancellation, amendments, notices and the
// spending rules that go with them (spec §6.2, §8.5, §9).

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, agentFor, termsFor, eur, inDays, rejects, fakeClock, ob, tmpDir, ALL_SCOPES } from './helpers.js';
import { verifyContract, totalsOf, dueAt, Key } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';

const RAIL = 'https://openmarketplaceprotocol.org/rails/simulated';
const DAY = 86_400_000;

async function world(t, { clock, policies } = {}) {
  const nodes = await startNodes([{ name: 'alpha', policies }], { clock });
  t.after(nodes.stop);
  const customer = await person(nodes.alpha, 'customer', { clock });
  const provider = await person(nodes.alpha, 'provider', { clock });
  const stranger = await person(nodes.alpha, 'stranger', { clock });
  return { alpha: nodes.alpha, customer, provider, stranger };
}

/** A request by the customer, a bid by the provider with the given obligations, accepted. */
async function contractWith({ customer, provider }, obligations, { units = 1, units_total = 1, cancellation = { by: 'none' }, extra = {}, acceptor = customer, proposer = provider } = {}) {
  const pub = await customer.publish({ side: 'request', category: 'service.building', title: 'Wall opening', units_total, valid_until: inDays(60, customer.clock()), price: { ...eur(1000000), kind: 'ceiling' } });
  const terms = { provider: provider.principal, customer: customer.principal, title: 'Wall opening', units, currency: 'EUR', rail: RAIL, obligations, cancellation, ...extra };
  const p = await proposer.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms });
  const acc = await acceptor.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  return { pub, thread_id: p.thread_id, id: acc.contract_id, terms };
}
const deliver = (id, what, extra = {}) => ({ id, kind: 'deliver', debtor: 'provider', what, ...extra });
const pay = (id, amount_minor, extra = {}) => ({ id, kind: 'pay', debtor: 'customer', amount_minor, ...extra });
const states = (c) => Object.fromEntries(c.obligations.map((o) => [o.id, o.state]));
const note = [{ kind: 'note', title: 'done' }];

test('one delivery, one payment: states, derived status, totals, attempt numbers', async (t) => {
  const w = await world(t);
  const { id } = await contractWith(w, [deliver('work', 'Opening with beam'), pay('payment', 500000, { after: ['work'] })]);
  let c = await w.customer.contract({ contract_id: id });
  assert.deepEqual(states(c), { work: 'open', payment: 'pending' });
  assert.equal(c.status, 'active');
  assert.deepEqual(c.totals, { currency: 'EUR', customer_owes_minor: 500000, provider_owes_minor: 0 });
  assert.deepEqual(totalsOf(c.terms), c.totals);
  assert.ok(ob(c, 'work').open_since && ob(c, 'payment').open_since === null);

  // nothing is paid ahead of the agreed order, and nobody performs the other side's obligation
  assert.equal((await w.customer.send('settlement.instruct', { contract_id: id, obligation: 'payment', amount: eur(500000) })).error.code, 'invalid_state');
  assert.equal((await w.customer.send('delivery.submit', { contract_id: id, obligation: 'work', evidence: note })).error.code, 'forbidden');
  assert.equal((await w.provider.send('delivery.submit', { contract_id: id, obligation: 'payment', evidence: note })).error.code, 'not_found');
  assert.equal((await w.provider.send('delivery.submit', { contract_id: id, obligation: 'nope', evidence: note })).error.code, 'not_found');

  const d1 = await w.provider.deliver({ contract_id: id, evidence: note });
  assert.deepEqual([d1.obligation, d1.state, d1.attempt], ['work', 'delivered', 1]);
  await w.customer.rejectDelivery({ contract_id: id, delivery_hash: d1.delivery_hash, reason: 'handover record missing' });
  // resending the identical message after the rejection does nothing: its receipt still says what it did then
  const again = await w.provider.post(d1.envelope);
  assert.ok(again.duplicate && again.receipt.result.attempt === 1);
  assert.equal(ob(await w.provider.contract({ contract_id: id }), 'work').state, 'open');
  const d2 = await w.provider.deliver({ contract_id: id, obligation: 'work', evidence: note });
  assert.equal(d2.attempt, 2);
  assert.equal((await w.provider.send('delivery.accept', { contract_id: id, delivery_hash: d2.delivery_hash })).error.code, 'forbidden');
  assert.equal((await w.customer.send('delivery.accept', { contract_id: id, delivery_hash: d1.delivery_hash })).error.code, 'invalid_state');
  const acc = await w.customer.acceptDelivery({ contract_id: id, delivery_hash: d2.delivery_hash, note: 'Accepted; plaster at the lintel to be touched up.' });
  assert.deepEqual([acc.receipt.result.state, acc.receipt.result.contract_status], ['accepted', 'active']);

  assert.equal((await w.provider.send('settlement.instruct', { contract_id: id, obligation: 'payment', amount: eur(500000) })).error.code, 'forbidden');
  assert.equal((await w.customer.send('settlement.instruct', { contract_id: id, obligation: 'payment', amount: eur(1) })).error.code, 'amount_mismatch');
  const paid = await w.customer.settle({ contract_id: id });
  assert.equal(paid.receipt.result.attempt, 1);
  c = await w.provider.contract({ contract_id: id });
  assert.equal(c.status, 'complete');
  assert.deepEqual(states(c), { work: 'accepted', payment: 'settled' });
  const st = ob(c, 'payment').settlement;
  assert.deepEqual([st.obligation, st.simulated, st.payer, st.payee, st.terms_hash], ['payment', true, w.customer.did, w.provider.did, c.terms_hash]);
  assert.equal(st.instruction, paid.receipt.message_hash, 'the settlement record names the instruction it executes');
  assert.equal(ob(c, 'work').deliveries[1].review.body.note, 'Accepted; plaster at the lintel to be touched up.');
  assert.deepEqual(verifyContract(c), []);
  assert.equal((await w.customer.send('settlement.instruct', { contract_id: id, obligation: 'payment', amount: eur(500000) })).error.code, 'invalid_state');
});

test('terms: what a schema cannot say about obligations is checked by rule', async (t) => {
  const w = await world(t);
  const pub = await w.customer.publish({ side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5) });
  const send = (obligations, extra = {}) => w.provider.send('proposal.submit', {
    listing_id: pub.listing_id, listing_hash: pub.listing_hash, seq: 1, supersedes: null, valid_until: inDays(2),
    terms: { provider: w.provider.did, customer: w.customer.did, title: 'x', units: 1, currency: 'EUR', rail: RAIL, cancellation: { by: 'none' }, obligations, ...extra },
  });
  const code = async (...a) => (await send(...a)).error?.code;
  assert.equal(await code([deliver('a', 'x'), deliver('a', 'y')]), 'terms_invalid', 'duplicate id');
  assert.equal(await code([deliver('a', 'x', { after: ['b'] })]), 'terms_invalid', 'after names nothing');
  assert.equal(await code([deliver('a', 'x', { after: ['a'] })]), 'terms_invalid', 'after names itself');
  assert.equal(await code([deliver('a', 'x', { after: ['b'] }), pay('b', 5, { after: ['a'] })]), 'terms_invalid', 'cycle');
  assert.equal(await code([]), 'terms_invalid', 'a new contract needs an obligation');
  assert.equal(await code([deliver('a', 'x')], { units: 0 }), 'terms_invalid', 'a new contract holds a unit');
  assert.equal(await code([pay('a', 9007199254740991), pay('b', 9007199254740991)]), 'terms_invalid', 'sum does not fit');
  assert.equal(await code([deliver('a', 'x')], { rail: 'sepa:credit-transfer' }), 'unsupported_rail');
  // shapes are schema
  assert.equal(await code([{ id: 'a', kind: 'pay', debtor: 'customer', amount_minor: 5, up_to_minor: 6 }]), 'schema_invalid');
  assert.equal(await code([{ id: 'a', kind: 'pay', debtor: 'customer', amount_minor: 0 }]), 'schema_invalid');
  assert.equal(await code([{ id: 'A', kind: 'deliver', debtor: 'provider', what: 'x' }]), 'schema_invalid');
  assert.equal(await code([deliver('a', 'x', { due: { by: inDays(3), within_days: 3 } })]), 'schema_invalid');
  assert.equal(await code([deliver('a', 'x', { after: [] })]), 'schema_invalid');
  assert.equal(await code([deliver('a', 'x')], { cancellation: undefined }), 'schema_invalid', 'cancellation has no default');
  assert.equal(await code([deliver('a', 'x')], { price: eur(5) }), 'schema_invalid', 'there is no price member');
  // a barter is two deliveries; a customer may owe a delivery and a provider a payment
  assert.ok((await send([deliver('a', 'x'), { id: 'b', kind: 'deliver', debtor: 'customer', what: 'site access' }, { id: 'r', kind: 'pay', debtor: 'provider', amount_minor: 100, what: 'deposit back' }])).ok);
});

test('instalments, prepayment and retention; due dates are information, never events', async (t) => {
  const clock = fakeClock();
  const w = await world(t, { clock });
  const { id } = await contractWith(w, [
    pay('advance', 100000, { what: 'advance payment' }),
    deliver('shell', 'Opening and beam', { after: ['advance'] }),
    pay('progress', 300000, { after: ['shell'], due: { within_days: 30 } }),
    deliver('finish', 'Making good', { after: ['shell'] }),
    pay('final', 550000, { after: ['finish'], due: { within_days: 30 } }),
    pay('retention', 50000, { after: ['finish'], due: { within_days: 180 }, what: 'retention' }),
  ]);
  const get = () => w.customer.contract({ contract_id: id });
  assert.deepEqual(states(await get()), { advance: 'open', shell: 'pending', progress: 'pending', finish: 'pending', final: 'pending', retention: 'pending' });
  assert.equal((await get()).totals.customer_owes_minor, 1000000);
  await rejects(w.provider.deliver({ contract_id: id, obligation: 'shell', evidence: note }), 'invalid_state');

  await w.customer.settle({ contract_id: id }); // the only open payment
  assert.deepEqual(states(await get()), { advance: 'settled', shell: 'open', progress: 'pending', finish: 'pending', final: 'pending', retention: 'pending' });
  const d = await w.provider.deliver({ contract_id: id, evidence: note });
  clock.advance(3 * DAY);
  await w.customer.acceptDelivery({ contract_id: id, delivery_hash: d.delivery_hash });
  let c = await get();
  assert.deepEqual([ob(c, 'progress').state, ob(c, 'finish').state], ['open', 'open']);
  assert.equal(dueAt(ob(c, 'progress')), new Date(Date.parse(ob(c, 'progress').open_since) + 30 * DAY).toISOString());
  assert.equal(dueAt(ob(c, 'retention')), null, 'no date before it is open');

  // a year passes; nothing changes because of that
  clock.advance(400 * DAY);
  const digest = w.alpha.engine.digest();
  c = await get();
  assert.equal(ob(c, 'progress').state, 'open');
  assert.equal(w.alpha.engine.digest(), digest);
  assert.ok(Date.parse(dueAt(ob(c, 'progress'))) < clock(), 'overdue is something a reader computes');

  await w.customer.settle({ contract_id: id, obligation: 'progress' });
  const f = await w.provider.deliver({ contract_id: id, obligation: 'finish', evidence: note });
  await w.customer.acceptDelivery({ contract_id: id, delivery_hash: f.delivery_hash });
  await rejects(w.customer.settle({ contract_id: id }), 'ambiguous_obligation');
  await w.customer.settle({ contract_id: id, obligation: 'final' });
  assert.equal((await get()).status, 'active', 'the retention is still open');
  await w.customer.settle({ contract_id: id, obligation: 'retention' });
  c = await get();
  assert.equal(c.status, 'complete');
  assert.deepEqual(verifyContract(c), []);
});

test('acceptance by lapse: silence cannot freeze a contract whose terms name a review period', async (t) => {
  const clock = fakeClock();
  const w = await world(t, { clock });
  const { id } = await contractWith(w, [deliver('work', 'Report', { review_days: 10 }), pay('fee', 90000, { after: ['work'] }), deliver('extra', 'Appendix')]);
  const d = await w.provider.deliver({ contract_id: id, obligation: 'work', evidence: note });
  const x = await w.provider.deliver({ contract_id: id, obligation: 'extra', evidence: note });

  const early = await rejects(w.provider.lapse({ contract_id: id, delivery_hash: d.delivery_hash }), 'invalid_state');
  assert.ok(Date.parse(early.details.admissible_at) > clock());
  await rejects(w.customer.lapse({ contract_id: id, delivery_hash: d.delivery_hash }), 'forbidden');
  clock.advance(10 * DAY + 60_000);
  await rejects(w.provider.lapse({ contract_id: id, delivery_hash: x.delivery_hash }), 'invalid_state'); // no review_days on that obligation
  const digestBefore = w.alpha.engine.digest();
  assert.equal(ob(await w.provider.contract({ contract_id: id }), 'work').state, 'delivered', 'time alone changed nothing');
  assert.equal(w.alpha.engine.digest(), digestBefore);

  const r = await w.provider.lapse({ contract_id: id, delivery_hash: d.delivery_hash });
  assert.equal(r.receipt.result.accepted_by, 'lapse');
  await rejects(w.customer.rejectDelivery({ contract_id: id, delivery_hash: d.delivery_hash, reason: 'too late' }), 'invalid_state');
  const c = await w.customer.contract({ contract_id: id });
  const del = ob(c, 'work').deliveries[0];
  assert.deepEqual([ob(c, 'work').state, del.accepted_by, del.review, del.lapse.from], ['accepted', 'lapse', null, w.provider.did]);
  assert.equal(ob(c, 'fee').state, 'open', 'what depended on it can proceed');
  assert.deepEqual(verifyContract(c), []);
  assert.ok((await w.customer.query('events.list')).items.some((e) => e.type === 'delivery.lapsed'));
});

test('cancellation is a term of the contract, and ends with the first accepted delivery or settled payment', async (t) => {
  const clock = fakeClock();
  const w = await world(t, { clock });
  const two = [deliver('work', 'x'), pay('payment', 1000, { after: ['work'] })];
  const cancel = (who, id, terms_hash) => who.send('contract.cancel', { contract_id: id, terms_hash, reason: 'changed plans' });

  // none: nobody
  const a = await contractWith(w, two, { cancellation: { by: 'none' } });
  const ca = await w.customer.contract({ contract_id: a.id });
  assert.equal((await cancel(w.customer, a.id, ca.terms_hash)).error.code, 'forbidden');
  assert.equal((await cancel(w.stranger, a.id, ca.terms_hash)).error.code, 'forbidden');

  // customer only, until a date
  const b = await contractWith(w, two, { cancellation: { by: 'customer', until: inDays(2, clock()) } });
  const cb = await w.customer.contract({ contract_id: b.id });
  assert.equal((await cancel(w.provider, b.id, cb.terms_hash)).error.code, 'forbidden');
  assert.equal((await cancel(w.customer, b.id, 'sha256:' + '00'.repeat(32))).error.code, 'invalid_state', 'must cite the current terms');
  // a delivery that only awaits review does not block: it becomes void with the rest
  const d = await w.provider.deliver({ contract_id: b.id, evidence: note });
  assert.ok((await cancel(w.customer, b.id, cb.terms_hash)).ok);
  const after = await w.provider.contract({ contract_id: b.id });
  assert.deepEqual([after.status, states(after), ob(after, 'work').deliveries[0].status], ['cancelled', { work: 'void', payment: 'void' }, 'void']);
  assert.equal((await cancel(w.customer, b.id, cb.terms_hash)).error.code, 'invalid_state', 'cancelled is final');
  await rejects(w.customer.acceptDelivery({ contract_id: b.id, delivery_hash: d.delivery_hash }), 'invalid_state');
  const listing = (await w.customer.search({ status: 'any' })).items.find((i) => i.summary.listing_id === b.pub.listing_id).summary;
  assert.deepEqual([listing.status, listing.units_available], ['open', 1], 'the unit is back');

  // the date passes
  const e = await contractWith(w, two, { cancellation: { by: 'either', until: inDays(2, clock()) } });
  const ce = await w.customer.contract({ contract_id: e.id });
  clock.advance(3 * DAY);
  assert.equal((await cancel(w.provider, e.id, ce.terms_hash)).error.code, 'invalid_state');

  // something accepted: only an amendment can end it now
  const f = await contractWith(w, two, { cancellation: { by: 'either' } });
  const cf = await w.customer.contract({ contract_id: f.id });
  const df = await w.provider.deliver({ contract_id: f.id, evidence: note });
  await w.customer.acceptDelivery({ contract_id: f.id, delivery_hash: df.delivery_hash });
  const refused = await cancel(w.customer, f.id, cf.terms_hash);
  assert.deepEqual([refused.error.code, refused.error.details.obligation], ['invalid_state', 'work']);
});

test('amendments: a change order is proposed, countered and accepted like the contract itself', async (t) => {
  const w = await world(t);
  const { id, pub, thread_id } = await contractWith(w, [deliver('work', 'Opening with beam'), pay('payment', 500000, { after: ['work'] })], { units_total: 3 });
  const rev1 = await w.customer.contract({ contract_id: id });

  // an offer for a second contract in the same thread lives in its own chain
  const second = await w.provider.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: w.provider.did, customer: w.customer.did, price: 1000 }) });
  assert.equal(second.seq, 2);

  // provider: drainage for 80,000; customer counters at 70,000; provider accepts
  const withDrainage = (price) => (terms) => {
    terms.obligations.push(deliver('drainage', 'Drainage channel'), pay('drainage-fee', price, { after: ['drainage'] }));
  };
  const p1 = await w.provider.amend({ contract_id: id, change: withDrainage(80000) });
  assert.deepEqual([p1.seq, p1.contract_id], [1, id]);
  assert.equal((await w.customer.contract({ contract_id: id })).revision, 1, 'a proposal changes nothing');
  await rejects(w.provider.acceptAmendment({ contract_id: id, proposal_hash: p1.proposal_hash }), 'forbidden');
  const p2 = await w.customer.amend({ contract_id: id, change: withDrainage(70000) });
  assert.equal(p2.seq, 2);
  await rejects(w.customer.acceptAmendment({ contract_id: id, proposal_hash: p1.proposal_hash }), 'proposal_stale');
  const acc = await w.provider.acceptAmendment({ contract_id: id, proposal_hash: p2.proposal_hash });
  assert.equal(acc.revision, 2);
  await rejects(w.provider.acceptAmendment({ contract_id: id, proposal_hash: p2.proposal_hash }), 'already_accepted');

  let c = await w.customer.contract({ contract_id: id });
  assert.deepEqual([c.revision, c.revisions.length, c.id], [2, 2, id]);
  assert.deepEqual(states(c), { work: 'open', payment: 'pending', drainage: 'open', 'drainage-fee': 'pending' });
  assert.equal(c.totals.customer_owes_minor, 570000);
  assert.equal(c.terms.amends.terms_hash, rev1.terms_hash, 'revision 2 names revision 1: a chain');
  assert.deepEqual(verifyContract(c), []);
  // the other chain was not disturbed
  const thread = await w.customer.thread({ thread_id });
  assert.equal(thread.proposals.at(-1).status, 'live');
  assert.equal(thread.proposals.at(-1).proposal_hash, second.proposal_hash);

  // an id means one thing for the life of the contract
  const bad = async (change, code) => rejects(w.provider.amend({ contract_id: id, change }), code);
  await bad((x) => void (x.obligations.find((o) => o.id === 'work').what = 'Opening, beam and a window'), 'terms_invalid');
  await bad((x) => void (x.obligations.find((o) => o.id === 'payment').amount_minor = 1), 'terms_invalid');
  await bad((x) => void (x.title = 'Something else'), 'terms_invalid');
  await bad((x) => void (x.rail = 'sepa:credit-transfer'), 'unsupported_rail');
  await bad((x) => void (x.profiles = { 'com.example:x/1': {} }), 'terms_invalid');
  await bad((x) => void (x.units = 2), 'terms_invalid');
  await bad((x) => void (x.provider = w.stranger.did), 'terms_invalid');
  // only a date changes in place
  const moved = await w.provider.amend({ contract_id: id, change: (x) => void (x.obligations.find((o) => o.id === 'work').due = { by: inDays(40) }) });
  await w.customer.acceptAmendment({ contract_id: id, proposal_hash: moved.proposal_hash });
  c = await w.customer.contract({ contract_id: id });
  assert.equal(c.revision, 3);
  assert.equal(ob(c, 'work').open_since, ob(rev1, 'work').open_since, 'a kept obligation keeps its history');

  // removal: only what is still pending or open, and a removed id never comes back
  const drop = await w.customer.amend({ contract_id: id, change: (x) => void (x.obligations = x.obligations.filter((o) => !o.id.startsWith('drainage'))) });
  await w.provider.acceptAmendment({ contract_id: id, proposal_hash: drop.proposal_hash });
  c = await w.customer.contract({ contract_id: id });
  assert.deepEqual(states(c), { work: 'open', payment: 'pending', drainage: 'void', 'drainage-fee': 'void' });
  assert.equal(c.obligations.length, 4, 'void obligations stay on record');
  await bad((x) => void x.obligations.push(deliver('drainage', 'Another drainage')), 'terms_invalid');
  const d = await w.provider.deliver({ contract_id: id, obligation: 'work', evidence: note });
  await bad((x) => void (x.obligations = x.obligations.filter((o) => o.id !== 'work' && o.id !== 'payment')), 'invalid_state');

  // agreed in one step: accepted as it is, for less
  const settle = await w.customer.amend({
    contract_id: id, acceptDeliveries: [d.delivery_hash],
    change: (x) => {
      x.obligations = x.obligations.filter((o) => o.id !== 'payment');
      x.obligations.push(pay('payment-reduced', 450000, { after: ['work'], what: 'price reduced by agreement' }));
    },
  });
  await w.provider.acceptAmendment({ contract_id: id, proposal_hash: settle.proposal_hash });
  c = await w.customer.contract({ contract_id: id });
  assert.deepEqual([ob(c, 'work').state, ob(c, 'work').deliveries[0].accepted_by, ob(c, 'payment').state, ob(c, 'payment-reduced').state], ['accepted', 'amendment', 'void', 'open']);
  assert.deepEqual(verifyContract(c), []);
  await w.customer.settle({ contract_id: id });
  assert.equal((await w.customer.contract({ contract_id: id })).status, 'complete');

  // complete is not final: a refund agreed later reopens the contract
  const refund = await w.provider.amend({ contract_id: id, change: (x) => void x.obligations.push({ id: 'refund', kind: 'pay', debtor: 'provider', amount_minor: 40000, what: 'refund for the plaster defect' }) });
  await w.customer.acceptAmendment({ contract_id: id, proposal_hash: refund.proposal_hash });
  c = await w.customer.contract({ contract_id: id });
  assert.deepEqual([c.status, c.totals.provider_owes_minor], ['active', 40000]);
  await rejects(w.customer.settle({ contract_id: id, obligation: 'refund' }), 'forbidden');
  await w.provider.settle({ contract_id: id });
  c = await w.provider.contract({ contract_id: id });
  assert.equal(c.status, 'complete');
  assert.deepEqual([ob(c, 'refund').settlement.payer, ob(c, 'refund').settlement.payee], [w.provider.did, w.customer.did]);
  assert.equal(c.revision, 6);
  assert.deepEqual(verifyContract(c), []);
  // a forged chain is caught by the client
  const forged = structuredClone(c);
  forged.revisions.splice(2, 1);
  assert.ok(verifyContract(forged).some((x) => x.includes('chain of revisions')));
});

test('amendments: stale proposals, agreed endings, billing against a ceiling', async (t) => {
  const w = await world(t);
  // ── a proposal to remove an obligation goes stale when something is recorded for it afterwards ──
  const a = await contractWith(w, [deliver('first', 'x'), pay('p1', 1000, { after: ['first'] }), deliver('second', 'y'), pay('p2', 500, { after: ['second'] })]);
  const dropSecond = await w.provider.amend({ contract_id: a.id, change: (x) => void (x.obligations = x.obligations.filter((o) => o.id !== 'second' && o.id !== 'p2')) });
  const d = await w.provider.deliver({ contract_id: a.id, obligation: 'second', evidence: note });
  await w.customer.rejectDelivery({ contract_id: a.id, delivery_hash: d.delivery_hash, reason: 'no' });
  // "second" is open again, exactly as when the removal was proposed; the customer has seen the delivery meanwhile
  const stale = await rejects(w.customer.acceptAmendment({ contract_id: a.id, proposal_hash: dropSecond.proposal_hash }), 'proposal_stale');
  assert.equal(stale.details.obligation, 'second');
  await rejects(w.customer.acceptAmendment({ contract_id: a.id, proposal_hash: dropSecond.proposal_hash }), 'proposal_stale'); // and stays stale
  // an amendment built on outdated terms
  const body = { seq: 2, supersedes: dropSecond.proposal_hash, valid_until: inDays(2), terms: { ...a.terms, amends: { contract_id: a.id, terms_hash: 'sha256:' + '11'.repeat(32) } } };
  assert.equal((await w.provider.send('proposal.submit', body)).error.code, 'proposal_stale');
  assert.equal((await w.provider.send('proposal.submit', { ...body, listing_id: a.pub.listing_id })).error.code, 'schema_invalid');
  assert.equal((await w.stranger.send('proposal.submit', body)).error.code, 'forbidden');
  assert.equal((await w.provider.send('proposal.submit', { ...body, terms: { ...body.terms, amends: { contract_id: 'ctr_000000000000000000000000', terms_hash: body.terms.amends.terms_hash } } })).error.code, 'forbidden');

  // ── an agreed ending frees the listing ──
  const b = await contractWith(w, [deliver('work', 'x'), pay('payment', 1000, { after: ['work'] })]);
  const find = async (lid) => (await w.customer.search({ status: 'any' })).items.find((i) => i.summary.listing_id === lid).summary;
  assert.equal((await find(b.pub.listing_id)).status, 'closed');
  const end = await w.customer.amend({ contract_id: b.id, change: (x) => { x.obligations = []; x.units = 0; x.notes = 'Ended by agreement before any work.'; } });
  await w.provider.acceptAmendment({ contract_id: b.id, proposal_hash: end.proposal_hash });
  const ended = await w.provider.contract({ contract_id: b.id });
  assert.deepEqual([ended.status, states(ended), ended.terms.units], ['complete', { work: 'void', payment: 'void' }, 0]);
  assert.deepEqual([(await find(b.pub.listing_id)).status, (await find(b.pub.listing_id)).units_available], ['open', 1]);
  // a cancelled contract cannot be amended
  const x = await contractWith(w, [deliver('work', 'x')], { cancellation: { by: 'either' } });
  await w.customer.cancel({ contract_id: x.id, reason: 'no' });
  await rejects(w.customer.amend({ contract_id: x.id, change: (y) => void y.obligations.push(deliver('more', 'y')) }), 'invalid_state');

  // ── billing by effort: a ceiling is not payable; both sign each bill ──
  const c0 = await contractWith(w, [deliver('hours', 'Site supervision, by the hour'), { id: 'fee-cap', kind: 'pay', debtor: 'customer', up_to_minor: 240000, what: 'fee, at most' }]);
  let c = await w.customer.contract({ contract_id: c0.id });
  assert.deepEqual([c.totals.customer_owes_minor, ob(c, 'fee-cap').state], [240000, 'open']);
  assert.equal((await w.customer.send('settlement.instruct', { contract_id: c0.id, obligation: 'fee-cap', amount: eur(240000) })).error.code, 'invalid_state');
  await rejects(w.customer.settle({ contract_id: c0.id }), 'no_open_obligation');
  const bill = await w.provider.amend({
    contract_id: c0.id,
    change: (y) => {
      y.obligations = y.obligations.filter((o) => o.id !== 'fee-cap');
      y.obligations.push(pay('fee-january', 96000, { what: '80 hours in January' }), { id: 'fee-cap-2', kind: 'pay', debtor: 'customer', up_to_minor: 144000, what: 'fee, remainder at most' });
    },
  });
  await w.customer.acceptAmendment({ contract_id: c0.id, proposal_hash: bill.proposal_hash });
  await w.customer.settle({ contract_id: c0.id });
  c = await w.customer.contract({ contract_id: c0.id });
  assert.deepEqual(states(c), { hours: 'open', 'fee-cap': 'void', 'fee-january': 'settled', 'fee-cap-2': 'open' });
  assert.equal(c.totals.customer_owes_minor, 240000, 'the ceiling was never exceeded');
});

test('amendments: withdrawn, declined, expired and revoked proposals; a delivery accepted with an amendment', async (t) => {
  const clock = fakeClock();
  const w = await world(t, { clock });
  const { id, thread_id } = await contractWith(w, [deliver('work', 'x'), pay('payment', 1000, { after: ['work'] })]);
  const later = (days) => (x) => void (x.obligations.find((o) => o.id === 'work').due = { by: inDays(days, clock()) });
  const accept = (who, p) => who.acceptAmendment({ contract_id: id, proposal_hash: p.proposal_hash });

  // ── withdrawn by its author, declined by the other party: the messages of any proposal, in the contract's thread ──
  const a1 = await w.provider.amend({ contract_id: id, change: later(20) });
  await rejects(w.customer.withdrawProposal({ thread_id, proposal_hash: a1.proposal_hash }), 'forbidden');
  await rejects(w.stranger.declineProposal({ thread_id, proposal_hash: a1.proposal_hash }), 'forbidden');
  await w.provider.withdrawProposal({ thread_id, proposal_hash: a1.proposal_hash });
  await rejects(accept(w.customer, a1), 'proposal_not_live');
  const a2 = await w.provider.amend({ contract_id: id, change: later(21) });
  assert.equal(a2.seq, 2, 'a withdrawn proposal keeps its place in the chain');
  await rejects(w.provider.declineProposal({ thread_id, proposal_hash: a2.proposal_hash }), 'forbidden');
  await w.customer.declineProposal({ thread_id, proposal_hash: a2.proposal_hash, reason: 'no need' });
  await rejects(accept(w.customer, a2), 'proposal_not_live');

  // ── it binds its author until valid_until and not a second longer ──
  const a3 = await w.provider.amend({ contract_id: id, change: later(22), validSeconds: 3600 });
  clock.advance(3601_000);
  await rejects(accept(w.customer, a3), 'proposal_expired');

  // ── it dies with the mandate it was made under ──
  const agent = agentFor(w.provider, {});
  const a4 = await agent.amend({ contract_id: id, change: later(23) });
  await w.provider.revokeMandate({ mandate: agent.mandate });
  assert.equal((await rejects(accept(w.customer, a4), 'proposal_not_live')).details.status, 'revoked');
  assert.equal((await w.customer.contract({ contract_id: id })).revision, 1, 'none of the four changed the contract');

  // ── accepting a delivery with an amendment is, for its creditor, a review ──
  const d1 = await w.provider.deliver({ contract_id: id, evidence: note });
  const reduced = (hash) => ({
    contract_id: id, acceptDeliveries: [hash],
    change: (x) => {
      x.obligations = x.obligations.filter((o) => o.id !== 'payment');
      x.obligations.push(pay('payment-2', 900, { after: ['work'] }));
    },
  });
  await rejects(w.provider.amend(reduced('sha256:' + '22'.repeat(32))), 'invalid_state'); // no such delivery
  const noReview = agentFor(w.customer, { scopes: ALL_SCOPES.filter((s) => s !== 'delivery:review') });
  assert.equal((await rejects(noReview.amend(reduced(d1.delivery_hash)), 'scope_missing')).details.required, 'delivery:review');
  const a5 = await w.provider.amend(reduced(d1.delivery_hash));
  assert.equal((await rejects(accept(noReview, a5), 'scope_missing')).details.required, 'delivery:review');
  // the delivery is rejected meanwhile: the amendment that would have accepted it is stale, and stays stale
  await w.customer.rejectDelivery({ contract_id: id, delivery_hash: d1.delivery_hash, reason: 'page 3 is missing' });
  await rejects(accept(w.customer, a5), 'proposal_stale');
  const d2 = await w.provider.deliver({ contract_id: id, evidence: note });
  await rejects(accept(w.customer, a5), 'proposal_stale'); // it named the first delivery, not this one
  const a6 = await w.provider.amend(reduced(d2.delivery_hash));
  await accept(w.customer, a6);
  const c = await w.customer.contract({ contract_id: id });
  assert.deepEqual(ob(c, 'work').deliveries.map((d) => [d.status, d.accepted_by]), [['rejected', null], ['accepted', 'amendment']]);
  assert.deepEqual(states(c), { work: 'accepted', payment: 'void', 'payment-2': 'open' });
  assert.deepEqual(c.amendments.map((p) => p.status), ['withdrawn', 'declined', 'superseded', 'superseded', 'superseded', 'accepted']);
  assert.deepEqual(verifyContract(c), []);
});

test('notices are recorded statements: they change nothing and nothing depends on them', async (t) => {
  const w = await world(t, { policies: { max_notices_per_contract: 3 } });
  const { id } = await contractWith(w, [deliver('work', 'x'), pay('payment', 1000, { after: ['work'] })]);
  const d = await w.provider.deliver({ contract_id: id, evidence: note });
  const photo = await w.customer.putDocument({ bytes: 'SYNTHETIC photo of a crack', media_type: 'text/plain', title: 'Photo' });
  const digest = () => JSON.stringify(w.alpha.engine.state.contracts.get(id).obligations.map((o) => [o.id, o.state, o.deliveries.length]));
  const before = digest();

  const n = await w.customer.notify({
    contract_id: id, obligation: 'work', delivery_hash: d.delivery_hash, text: 'Crack above the lintel, see photo. Please remedy within 14 days.',
    evidence: [{ kind: 'photo', title: 'Photo', hash: photo.hash, media_type: 'text/plain', size: photo.size, stored: true }],
  });
  assert.deepEqual([n.receipt.result.number, n.receipt.status], [1, 'recorded']);
  assert.equal(digest(), before, 'no obligation moved');
  const c = await w.provider.contract({ contract_id: id });
  assert.deepEqual([c.status, c.notices.length, c.notices[0].envelope.from, c.notices[0].revision], ['active', 1, w.customer.did, 1]);
  assert.deepEqual(verifyContract(c), []);
  // the other party can read the evidence; the event tells that there is a notice, not what it says
  assert.match((await w.provider.getDocument({ hash: photo.hash })).bytes.toString(), /crack/);
  const ev = (await w.provider.query('events.list')).items.find((e) => e.type === 'contract.notice');
  assert.ok(ev && !JSON.stringify(ev).includes('Crack'));
  const summary = (await w.provider.query('contracts.list')).items[0];
  assert.deepEqual([summary.notices, summary.status], [1, 'active']);
  assert.ok(!('disputed' in summary));

  assert.equal((await w.stranger.send('contract.notice', { contract_id: id, text: 'x' })).error.code, 'forbidden');
  assert.equal((await w.customer.send('contract.notice', { contract_id: id, obligation: 'nope', text: 'x' })).error.code, 'not_found');
  assert.equal((await w.customer.send('contract.notice', { contract_id: id, delivery_hash: 'sha256:' + '00'.repeat(32), text: 'x' })).error.code, 'not_found');
  assert.equal((await w.customer.send('contract.notice', { contract_id: id, text: 'x'.repeat(2001) })).error.code, 'schema_invalid');
  assert.equal((await w.customer.send('contract.notice', { contract_id: id, text: 'x', kind: 'dispute' })).error.code, 'schema_invalid', 'there is no kind to turn into a status');
  // a notice can be sent in every status, also after the end; and the host bounds their number
  await w.customer.acceptDelivery({ contract_id: id, delivery_hash: d.delivery_hash });
  await w.customer.settle({ contract_id: id });
  await w.customer.notify({ contract_id: id, text: 'Second notice, after completion.' });
  await w.customer.notify({ contract_id: id, text: 'Third notice.' });
  assert.equal((await w.customer.send('contract.notice', { contract_id: id, text: 'Fourth.' })).error.code, 'limit_exceeded');
  assert.ok((await w.provider.notify({ contract_id: id, text: 'The limit is per sender.' })).ok);
  assert.equal((await w.customer.contract({ contract_id: id })).status, 'complete');
  // an agent needs the scope
  const reader = agentFor(w.customer, { scopes: ['read'] });
  await rejects(reader.notify({ contract_id: id, text: 'x' }), 'scope_missing');
});

test('spending rules: an agent cannot owe, release, waive or prepay beyond its mandate', async (t) => {
  const w = await world(t);
  const limits = { currency: 'EUR', max_per_contract_minor: 100000, max_total_minor: 150000 };
  const plain = [deliver('work', 'x'), pay('payment', 60000, { after: ['work'] })];

  // ── paying before anything is delivered needs explicit authority ──
  const prepaid = [pay('advance', 60000), deliver('work', 'x', { after: ['advance'] })];
  const agent = agentFor(w.customer, { limits });
  const unsecured = await rejects(contractWith(w, prepaid, { acceptor: agent }), 'budget_exceeded');
  assert.deepEqual([unsecured.details.limit, unsecured.details.amount_minor], ['unsecured', 60000]);
  const trusted = agentFor(w.customer, { limits: { ...limits, max_unsecured_minor: 60000 } });
  const pre = await contractWith(w, prepaid, { acceptor: trusted });
  assert.ok(pre.id);
  // the allowance is for the contract, not for each step: a second advance by amendment is counted on top of the first
  const stacked = await rejects(trusted.amend({ contract_id: pre.id, change: (x) => void x.obligations.push(pay('advance-2', 10000)) }), 'budget_exceeded');
  assert.deepEqual([stacked.details.limit, stacked.details.amount_minor], ['unsecured', 70000]);
  const byProvider = await w.provider.amend({ contract_id: pre.id, change: (x) => void x.obligations.push(pay('advance-2', 10000)) });
  await rejects(trusted.acceptAmendment({ contract_id: pre.id, proposal_hash: byProvider.proposal_hash }), 'budget_exceeded');
  // a further payment that follows a delivery is not an advance
  const secured = await trusted.amend({ contract_id: pre.id, change: (x) => void x.obligations.push(deliver('extra', 'y'), pay('extra-fee', 10000, { after: ['extra'] })) });
  await w.provider.acceptAmendment({ contract_id: pre.id, proposal_hash: secured.proposal_hash });
  // a payment after another payment is not secured either
  await rejects(contractWith(w, [deliver('work', 'x'), pay('a', 100, { after: ['work'] }), pay('b', 200, { after: ['a'] })], { acceptor: agent }), 'budget_exceeded');

  // ── releasing: several instalments of a contract the principal signed herself ──
  const three = [deliver('work', 'x'), pay('p1', 60000, { after: ['work'] }), pay('p2', 60000, { after: ['work'] }), pay('p3', 60000, { after: ['work'] })];
  const own = await contractWith(w, three);
  const d = await w.provider.deliver({ contract_id: own.id, evidence: note });
  await w.customer.acceptDelivery({ contract_id: own.id, delivery_hash: d.delivery_hash });
  const payer = agentFor(w.customer, { scopes: ['read', 'settlement:instruct'], limits });
  await payer.settle({ contract_id: own.id, obligation: 'p1' });
  const second = await rejects(payer.settle({ contract_id: own.id, obligation: 'p2' }), 'budget_exceeded');
  assert.deepEqual([second.details.limit, second.details.amount_minor], ['per_contract', 120000], 'the limit is per contract, not per instruction');
  assert.equal((await payer.query('mandate.usage')).committed_minor, 60000);

  // ── owing: what a mandate committed stays counted, whoever amends or pays later ──
  const buyer = agentFor(w.customer, { limits });
  const c1 = await contractWith(w, plain, { acceptor: buyer });
  assert.equal((await buyer.query('mandate.usage')).committed_minor, 60000);
  const moved = await w.provider.amend({ contract_id: c1.id, change: (x) => void (x.obligations.find((o) => o.id === 'work').due = { by: inDays(30) }) });
  await w.customer.acceptAmendment({ contract_id: c1.id, proposal_hash: moved.proposal_hash }); // the principal signs; nothing moves to her
  assert.equal((await buyer.query('mandate.usage')).committed_minor, 60000);
  await rejects(contractWith(w, [deliver('work', 'x'), pay('payment', 95000, { after: ['work'] })], { acceptor: buyer }), 'budget_exceeded');
  // an agent without the scope cannot touch a contract, with it only within the limits
  const noAmend = agentFor(w.customer, { scopes: ALL_SCOPES.filter((s) => s !== 'contract:amend'), limits });
  const more = (amount) => (x) => void x.obligations.push(deliver('extra', 'y'), pay('extra-fee', amount, { after: ['extra'] }));
  await rejects(noAmend.amend({ contract_id: c1.id, change: more(1000) }), 'scope_missing');
  const tooMuch = await rejects(buyer.amend({ contract_id: c1.id, change: more(50000) }), 'budget_exceeded');
  assert.deepEqual([tooMuch.details.limit, tooMuch.details.amount_minor], ['per_contract', 110000]);
  const up = await buyer.amend({ contract_id: c1.id, change: more(30000) });
  assert.equal((await buyer.query('mandate.usage')).committed_minor, 90000, 'a live amendment proposal reserves its increase');
  await w.provider.acceptAmendment({ contract_id: c1.id, proposal_hash: up.proposal_hash });
  assert.equal((await buyer.query('mandate.usage')).committed_minor, 90000, 'accepted: the reservation became a commitment of the same size');
  // lowering what the principal owes needs no budget
  const less = await buyer.amend({ contract_id: c1.id, change: (x) => void (x.obligations = x.obligations.filter((o) => !o.id.startsWith('extra'))) });
  await w.provider.acceptAmendment({ contract_id: c1.id, proposal_hash: less.proposal_hash });
  assert.equal((await buyer.query('mandate.usage')).committed_minor, 60000);

  // ── waiving: a selling agent needs no limits to sell, but cannot give away what its principal is owed ──
  const seller = agentFor(w.provider, {});
  const c2 = await contractWith(w, plain, { proposer: seller });
  const cheaper = (x) => {
    x.obligations = x.obligations.filter((o) => o.id !== 'payment');
    x.obligations.push(pay('payment-2', 1, { after: ['work'] }));
  };
  const give = await w.customer.amend({ contract_id: c2.id, change: cheaper });
  const waived = await rejects(seller.acceptAmendment({ contract_id: c2.id, proposal_hash: give.proposal_hash }), 'budget_exceeded');
  assert.match(waived.message, /no spending limits/);
  const boundedSeller = agentFor(w.provider, { limits: { currency: 'EUR', max_per_contract_minor: 10000, max_total_minor: 10000 } });
  await rejects(boundedSeller.acceptAmendment({ contract_id: c2.id, proposal_hash: give.proposal_hash }), 'budget_exceeded'); // would waive 59,999
  await w.provider.acceptAmendment({ contract_id: c2.id, proposal_hash: give.proposal_hash }); // the principal may
  // a refund is a payment owed by the provider: its agent needs budget for it like any payer
  await rejects(seller.amend({ contract_id: c2.id, change: (x) => void x.obligations.push({ id: 'refund', kind: 'pay', debtor: 'provider', amount_minor: 500, after: ['work'] }) }), 'budget_exceeded');
});

test('limits: one party cannot fill a record alone, and a contract has at most 200 obligations in its life', async (t) => {
  const w = await world(t, { policies: { max_proposals_per_chain: 3 } });
  const pub = await w.customer.publish({ side: 'request', category: 'service.building', title: 'Wall opening', units_total: 1, valid_until: inDays(60), price: { ...eur(1000000), kind: 'ceiling' } });
  const terms = (amount) => termsFor({ provider: w.provider.principal, customer: w.customer.principal, price: amount });
  const bid = (amount) => w.provider.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: terms(amount) });

  // ── proposals need nobody's consent, so their number per author and chain is bounded ──
  const first = await bid(90000);
  await bid(89000);
  const third = await bid(88000);
  const full = await rejects(bid(87000), 'limit_exceeded');
  assert.equal(full.http, 429);
  assert.equal(full.details.max, 3);
  // the other party is not affected by it, and can still answer
  const counter = await w.customer.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: first.thread_id, terms: terms(80000) });
  await rejects(bid(86000), 'limit_exceeded');
  const acc = await w.provider.accept({ thread_id: first.thread_id, proposal_hash: counter.proposal_hash });
  assert.equal((await w.customer.thread({ thread_id: first.thread_id })).proposals.length, 4);
  assert.equal(third.seq, 3);
  // each contract has its own chain, with its own count
  const id = acc.contract_id;
  const later = (days) => (x) => void (x.obligations.find((o) => o.id === 'work').due = { by: inDays(days) });
  for (const days of [20, 21, 22]) await w.provider.amend({ contract_id: id, change: later(days) });
  await rejects(w.provider.amend({ contract_id: id, change: later(23) }), 'limit_exceeded');
  const mine = await w.customer.amend({ contract_id: id, change: (x) => void x.obligations.push(...Array.from({ length: 198 }, (_, i) => deliver('m' + i, 'milestone ' + i))) });

  // ── ids are never reused and void obligations stay on record, so the record needs a bound of its own ──
  await w.provider.acceptAmendment({ contract_id: id, proposal_hash: mine.proposal_hash });
  let c = await w.customer.contract({ contract_id: id });
  assert.equal(c.obligations.length, 200);
  const swap = (x) => {
    x.obligations = x.obligations.filter((o) => o.id !== 'm0');
    x.obligations.push(deliver('m-new', 'another one'));
  };
  const over = await rejects(w.customer.amend({ contract_id: id, change: swap }), 'terms_invalid');
  assert.deepEqual([over.details.used, over.details.added], [200, 1]);
  // taking away remains possible
  const fewer = await w.customer.amend({ contract_id: id, change: (x) => void (x.obligations = x.obligations.filter((o) => !o.id.startsWith('m'))) });
  await w.provider.acceptAmendment({ contract_id: id, proposal_hash: fewer.proposal_hash });
  c = await w.provider.contract({ contract_id: id });
  assert.equal(c.obligations.filter((o) => o.state === 'void').length, 198);
  assert.equal(c.terms.obligations.length, 2);
  assert.deepEqual(verifyContract(c), []);
  assert.equal((await (await fetch(w.alpha.url + '/.well-known/ompp')).json()).policies.max_proposals_per_chain, 3);
});

test('documents: naming a hash never gives access to the document behind it', async (t) => {
  const w = await world(t);
  const secret = await w.customer.putDocument({ bytes: 'SYNTHETIC floor plan with the alarm code', media_type: 'text/plain', title: 'Plan' });
  // the provider knows the hash (say, from proposal terms) and tries three ways to turn it into the document
  // 1. list it in the private section of a listing of its own
  const trap = await w.provider.publish({ side: 'offer', category: 'service', title: 'x', units_total: 2, valid_until: inDays(5) }, { private: { documents: [secret] } });
  await rejects(w.provider.getDocument({ hash: secret.hash }), 'forbidden');
  await w.provider.grantAccess({ listing_id: trap.listing_id, grantee: w.stranger.did });
  await rejects(w.stranger.getDocument({ hash: secret.hash }), 'forbidden');
  // 2. cite it as stored evidence of a delivery, 3. or of a notice
  const { id } = await contractWith(w, [deliver('work', 'x'), pay('payment', 1000, { after: ['work'] })]);
  const cite = [{ kind: 'document', title: 'mine, honestly', hash: secret.hash, stored: true }];
  const unknown = [{ kind: 'document', title: 'does not exist', hash: 'sha256:' + 'ab'.repeat(32), stored: true }];
  const r1 = await w.provider.send('delivery.submit', { contract_id: id, obligation: 'work', evidence: cite });
  const r2 = await w.provider.send('delivery.submit', { contract_id: id, obligation: 'work', evidence: unknown });
  assert.deepEqual([r1.error.code, r2.error.code], ['not_found', 'not_found']);
  assert.equal(r1.error.message.replace('mine, honestly', '?'), r2.error.message.replace('does not exist', '?'), 'the answer does not tell whether the document exists');
  assert.equal((await w.provider.send('contract.notice', { contract_id: id, text: 'x', evidence: cite })).error.code, 'not_found');
  await rejects(w.provider.getDocument({ hash: secret.hash }), 'forbidden');

  // the legitimate ways still work: a grant on the owner's listing, and evidence the sender stored itself
  const real = await w.customer.publish({ side: 'request', category: 'service', title: 'y', units_total: 1, valid_until: inDays(5) }, { private: { documents: [secret] } });
  await w.customer.grantAccess({ listing_id: real.listing_id, grantee: w.provider.did });
  assert.match((await w.provider.getDocument({ hash: secret.hash })).bytes.toString(), /alarm code/);
  const report = await w.provider.putDocument({ bytes: 'SYNTHETIC report', media_type: 'text/plain', title: 'Report' });
  await w.provider.deliver({ contract_id: id, evidence: [{ kind: 'document', title: 'Report', hash: report.hash, stored: true }] });
  assert.match((await w.customer.getDocument({ hash: report.hash })).bytes.toString(), /report/);
  await rejects(w.stranger.getDocument({ hash: report.hash }), 'forbidden');
});

test('everything above survives a restart: the journal replays to the same state', async (t) => {
  const clock = fakeClock();
  const dir = tmpDir('ompp-obl-');
  const nodes = await startNodes([{ name: 'alpha', dataDir: dir }], { clock });
  const { alpha } = nodes;
  const customer = await person(alpha, 'customer', { clock });
  const provider = await person(alpha, 'provider', { clock });
  const w = { customer, provider };
  const { id } = await contractWith(w, [deliver('work', 'x', { review_days: 2 }), pay('payment', 1000, { after: ['work'] }), { id: 'cap', kind: 'pay', debtor: 'customer', up_to_minor: 500 }]);
  const d = await provider.deliver({ contract_id: id, obligation: 'work', evidence: note });
  await customer.notify({ contract_id: id, text: 'Looking at it.' });
  clock.advance(3 * DAY);
  await provider.lapse({ contract_id: id, delivery_hash: d.delivery_hash });
  const bill = await provider.amend({ contract_id: id, change: (x) => { x.obligations = x.obligations.filter((o) => o.id !== 'cap'); x.obligations.push(pay('bill', 300)); } });
  await customer.acceptAmendment({ contract_id: id, proposal_hash: bill.proposal_hash });
  await customer.settle({ contract_id: id, obligation: 'payment' });
  const before = { digest: alpha.engine.digest(), seq: alpha.journal.seq, view: await customer.contract({ contract_id: id }) };
  const url = alpha.url;
  nodes.stop();

  const again = OmppNode.open({ dataDir: dir, name: 'alpha', url, clock, relayIntervalMs: 0, syncIntervalMs: 0 });
  t.after(() => again.close());
  assert.equal(again.journal.seq, before.seq);
  assert.equal(again.engine.digest(), before.digest, 'replay rebuilt the identical state, obligation by obligation');
  const c = again.engine.state.contracts.get(id);
  assert.deepEqual(Object.fromEntries(c.obligations.map((o) => [o.id, o.state])), { work: 'accepted', payment: 'settled', cap: 'void', bill: 'open' });
  assert.equal(Key.generate().did.length, 56);
});
