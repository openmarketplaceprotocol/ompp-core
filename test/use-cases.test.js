// Use cases that no other test covers.
// Synthetic parties; simulated settlement.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, agentFor, eur, inDays, rejects, termsFor, fakeClock, ALL_SCOPES } from './helpers.js';
import { verifyContract, Agent } from '../src/sdk/client.js';

const RAIL = 'https://openmarketplaceprotocol.org/rails/simulated';
const note = (title) => [{ kind: 'note', title }];
const terms = (provider, customer, title, obligations, extra = {}) => ({ provider: provider.principal, customer: customer.principal, title, units: 1, currency: 'EUR', rail: RAIL, obligations, cancellation: { by: 'either' }, ...extra });
const deliver = (id, what, extra = {}) => ({ id, kind: 'deliver', debtor: 'provider', what, ...extra });
const pay = (id, amount_minor, extra = {}) => ({ id, kind: 'pay', debtor: 'customer', amount_minor, ...extra });

test('U5: an owner commissions an architect of their choice, who has no listing, on a marketplace the owner\'s does not know', async (t) => {
  const { alpha, beta, stop } = await startNodes([{ name: 'alpha', peers: [] }, { name: 'beta', peers: [] }]); // the two nodes do not know each other
  t.after(stop);
  const owner = await person(alpha, 'owner');
  const architect = await person(beta, 'architect');
  const rival = await person(beta, 'rival');
  // The architect's card: a key and the address of a home node. Nothing else is known, and nothing is listed.
  const card = { did: architect.did, url: beta.url };
  assert.equal((await owner.search({ status: 'any' })).items.length, 0);
  await rejects(owner.inquire({ to: beta.did, recipient: card.did, text: 'x' }), 'unknown_route'); // the owner's own node cannot help

  // ── 1. a question that binds nobody ──
  const there = await owner.addHost(card.url);
  const q1 = await owner.inquire({ to: there.did, recipient: card.did, text: 'Attic conversion, about 60 m². Would you be interested, and roughly at what cost?' });
  const events = (await architect.query('events.list')).items;
  assert.deepEqual([events.at(-1).type, events.at(-1).actor, JSON.stringify(events).includes('Attic')], ['inquiry.sent', owner.did, false]);
  const [talk] = await architect.inquiries();
  assert.deepEqual([talk.with, talk.messages.length], [owner.did, 1]);
  await architect.inquire({ recipient: owner.did, in_reply_to: q1.receipt.result.inquiry_hash, text: 'Yes. Roughly 8,000 to 9,000 €, not binding.', claim: { title: 'Architect (synthetic)', verification: 'self-asserted' } });
  assert.equal((await owner.inquiries({ to: there.did, with: card.did }))[0].messages.at(-1).envelope.body.claim.verification, 'self-asserted');
  assert.deepEqual([(await architect.query('threads.list')).items, (await owner.query('contracts.list')).items], [[], []], 'nothing was offered or agreed');
  assert.deepEqual(await rival.inquiries(), []);

  // ── 2. the request, addressed to the architect alone; a second inquiry says where it waits ──
  const pub = await owner.publish({ side: 'request', category: 'service.planning', title: 'Attic conversion', units_total: 1, valid_until: inDays(30), price: { ...eur(900000), kind: 'ceiling' } }, { private: { details: 'SYNTHETIC plans' }, addressedTo: [card.did] });
  await owner.inquire({ to: there.did, recipient: card.did, text: 'Here is the request.', listing: { host: alpha.did, listing_id: pub.listing_id, url: alpha.url } });
  assert.equal((await architect.addressedListings()).items.length, 0, 'the architect\'s marketplace does not know the owner\'s');
  const where = (await architect.inquiries()).at(-1).messages.at(-1).envelope.body.listing;
  await rejects(architect.addHost(beta.url, where.host), 'wrong_node'); // the address must be answered by the key that was named
  await architect.addHost(where.url, where.host);
  const [item] = (await architect.addressedListings()).items;
  assert.equal(item.summary.listing_id, where.listing_id);
  assert.equal((await architect.privateSection({ to: where.host, listing_id: pub.listing_id, owner: owner.did })).private.details, 'SYNTHETIC plans');

  // ── 3. offer, counter-offer, declined; a new offer, accepted ──
  const propose = (price) => architect.propose({ to: where.host, listing_id: pub.listing_id, listing_hash: item.summary.listing_hash, terms: termsFor({ provider: architect.did, customer: owner.did, price }) });
  const first = await propose(880000);
  const counter = await owner.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: first.thread_id, terms: termsFor({ provider: architect.did, customer: owner.did, price: 700000 }) });
  await architect.declineProposal({ to: where.host, thread_id: first.thread_id, proposal_hash: counter.proposal_hash, reason: 'below cost' });
  await rejects(architect.accept({ to: where.host, thread_id: first.thread_id, proposal_hash: counter.proposal_hash }), 'proposal_not_live');
  const second = await propose(850000);
  const { contract_id } = await owner.accept({ thread_id: second.thread_id, proposal_hash: second.proposal_hash });
  const d = await architect.deliver({ to: where.host, contract_id, evidence: note('design') });
  await owner.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
  await owner.settle({ contract_id });
  const c = await architect.contract({ to: where.host, contract_id });
  assert.deepEqual([c.status, verifyContract(c)], ['complete', []]);
});

test('U5: the architect is not interested, takes no inquiries, or does not answer', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const [owner, architect, quiet] = [await person(alpha, 'owner'), await person(alpha, 'architect'), await person(alpha, 'quiet')];
  const ask = (recipient, text = 'Interested?') => owner.inquire({ recipient, text });
  // not interested: says so, and that is all there is
  const q = await ask(architect.did);
  await architect.inquire({ recipient: owner.did, in_reply_to: q.receipt.result.inquiry_hash, text: 'No, thank you.' });
  // takes none: the same answer as for a key nobody has registered
  await quiet.register({ accepts_inquiries: false });
  const [closed, unknown] = [await rejects(ask(quiet.did), 'not_found'), await rejects(ask('did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH'), 'not_found')];
  assert.equal(closed.message, unknown.message);
  // whoever wrote first can be answered, also by somebody who takes none
  await quiet.inquire({ recipient: owner.did, text: 'You asked around?' });
  await ask(quiet.did, 'I did.');
  // does not answer: a few more tries, then the host says stop; an answer opens it again
  for (let i = 0; i < 3; i++) await ask(architect.did, 'And now?');
  assert.equal((await rejects(ask(architect.did), 'limit_exceeded')).http, 429);
  await architect.inquire({ recipient: owner.did, text: 'Please stop.' });
  await ask(architect.did, 'Understood.');
  await rejects(owner.inquire({ recipient: owner.did, text: 'x' }), 'invalid_state');
  await rejects(owner.inquire({ recipient: architect.did, text: 'x', in_reply_to: 'sha256:' + '00'.repeat(32) }), 'not_found');
  await rejects(agentFor(owner, { scopes: ALL_SCOPES.filter((s) => s !== 'inquiry:write') }).inquire({ recipient: architect.did, text: 'x' }), 'scope_missing');
});

test('U4: goods and their installation in one contract, each delivered, reviewed and paid on its own', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const [owner, builder] = [await person(alpha, 'owner'), await person(alpha, 'builder')];
  const agent = agentFor(owner, { limits: { currency: 'EUR', max_per_contract_minor: 200000, max_total_minor: 200000 } });
  const pub = await owner.publish({ side: 'request', category: 'service.building', title: 'Steel beam, supplied and installed', units_total: 1, valid_until: inDays(20) });
  const p = await builder.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: terms(builder, owner, 'Beam HEB 200, supplied and installed', [
    deliver('beam', 'Beam HEB 200, 3.2 m'), pay('beam-price', 38500, { after: ['beam'] }),
    deliver('installation', 'Installation of the beam', { after: ['beam'] }), pay('installation-price', 120000, { after: ['installation'] }),
  ]) });
  const { contract_id } = await agent.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  await rejects(builder.deliver({ contract_id, obligation: 'installation', evidence: note('too early') }), 'invalid_state');
  const beam = await builder.deliver({ contract_id, evidence: [{ kind: 'tracking', title: 'Delivery note', text: 'SYNTHETIC-4711' }] });
  await agent.acceptDelivery({ contract_id, delivery_hash: beam.delivery_hash });
  await agent.settle({ contract_id });
  // the goods are paid; the service has a defect of its own
  const bad = await builder.deliver({ contract_id, evidence: note('installed') });
  await agent.rejectDelivery({ contract_id, delivery_hash: bad.delivery_hash, reason: 'not level' });
  let c = await owner.contract({ contract_id });
  assert.deepEqual(c.obligations.map((o) => o.state), ['accepted', 'settled', 'open', 'pending']);
  const good = await builder.deliver({ contract_id, evidence: note('levelled') });
  await agent.acceptDelivery({ contract_id, delivery_hash: good.delivery_hash });
  await agent.settle({ contract_id });
  c = await owner.contract({ contract_id });
  assert.deepEqual([c.status, c.totals.customer_owes_minor], ['complete', 158500]);
});

test('U13: goods arrive in parts; the missing rest is agreed away for less', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const [buyer, maker] = [await person(alpha, 'buyer'), await person(alpha, 'maker')];
  const pub = await maker.publish({ side: 'offer', category: 'goods.windows', title: 'Windows', units_total: 20, unit: 'piece', valid_until: inDays(20), price: { ...eur(40000), kind: 'fixed', per: 'unit' } });
  const p = await buyer.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: terms(maker, buyer, '10 windows in two lots', [
    deliver('lot-1', '6 windows'), pay('pay-1', 240000, { after: ['lot-1'] }), deliver('lot-2', '4 windows'), pay('pay-2', 160000, { after: ['lot-2'] }),
  ], { units: 10 }) });
  const { contract_id } = await maker.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  const available = async () => (await buyer.search({ status: 'any' })).items[0].summary.units_available;
  assert.equal(await available(), 10);
  const lot = await maker.deliver({ contract_id, obligation: 'lot-1', evidence: note('6 windows') });
  await buyer.acceptDelivery({ contract_id, delivery_hash: lot.delivery_hash });
  await buyer.settle({ contract_id });
  await rejects(buyer.cancel({ contract_id, reason: 'the rest is late' }), 'invalid_state'); // partly performed: ends only by agreement
  // the maker can supply 3 of the last 4
  const change = await maker.amend({ contract_id, change: (x) => {
    x.obligations = [...x.obligations.filter((o) => !o.id.endsWith('-2')), deliver('lot-2b', '3 windows'), pay('pay-2b', 120000, { after: ['lot-2b'] })];
    x.units = 9;
  } });
  await buyer.acceptAmendment({ contract_id, proposal_hash: change.proposal_hash });
  assert.equal(await available(), 11, 'the window that is not supplied is for sale again');
  const rest = await maker.deliver({ contract_id, evidence: note('3 windows') });
  await buyer.acceptDelivery({ contract_id, delivery_hash: rest.delivery_hash });
  await buyer.settle({ contract_id });
  const c = await buyer.contract({ contract_id });
  assert.deepEqual([c.status, c.revision, c.totals.customer_owes_minor], ['complete', 2, 360000]);
});

const request = (who, extra = {}, o) => who.publish({ side: 'request', category: 'service.building', title: 'Windows', units_total: 1, valid_until: inDays(20), ...extra }, o);
const accept = (who, p) => who.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
const simple = (provider, customer, price, extra) => termsFor({ provider: provider.principal, customer: customer.principal, price, extra });

test('U23: an offer with attachments, read before it is accepted', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const [owner, maker, rival] = [await person(alpha, 'owner'), await person(alpha, 'maker'), await person(alpha, 'rival')];
  const pub = await request(owner);
  const boq = await maker.putDocument({ bytes: 'SYNTHETIC bill of quantities', media_type: 'text/plain', title: 'Bill of quantities' });
  const offer = (who, documents) => who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: simple(who, owner, 850000, { documents }) });
  await rejects(offer(rival, [boq]), 'not_found'); // naming somebody else's document gives nothing
  await rejects(owner.getDocument({ hash: boq.hash }), 'forbidden');
  const p = await offer(maker, [boq]);
  const seen = await owner.getDocument({ hash: boq.hash });
  assert.deepEqual([seen.bytes.toString(), seen.title], ['SYNTHETIC bill of quantities', 'Bill of quantities']);
  await rejects(rival.getDocument({ hash: boq.hash }), 'forbidden');
  const { contract_id } = await accept(owner, p);
  assert.equal((await owner.contract({ contract_id })).terms.documents[0].hash, boq.hash);
  // a change order brings its own drawing
  const drawing = await maker.putDocument({ bytes: 'SYNTHETIC drawing', media_type: 'text/plain', title: 'Drawing 2' });
  await maker.amend({ contract_id, change: (x) => void x.documents.push(drawing) });
  assert.equal((await owner.getDocument({ hash: drawing.hash })).title, 'Drawing 2');
});

test('U24: the plans change after the bid; the contract keeps the ones that were priced', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const [owner, maker, late] = [await person(alpha, 'owner'), await person(alpha, 'maker'), await person(alpha, 'late')];
  const plan = async (text) => owner.putDocument({ bytes: text, media_type: 'text/plain', title: text });
  const [a, b] = [await plan('plan A, 10 windows'), await plan('plan B, 14 windows')];
  const pub = await request(owner, { units_total: 2 }, { private: { details: 'A', documents: [a] } });
  await owner.grantAccess({ listing_id: pub.listing_id, grantee: maker.did });
  const p = await maker.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: simple(maker, owner, 1000) });
  const blind = await late.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: simple(late, owner, 900) }); // never saw the plans
  await request(owner, { units_total: 2, listing_id: pub.listing_id, revision: 2 }, { private: { details: 'B', documents: [b] } });
  const { contract_id } = await accept(owner, p);
  await owner.revokeAccess({ listing_id: pub.listing_id, grantee: maker.did });
  await rejects(maker.privateSection({ listing_id: pub.listing_id }), 'forbidden');
  const c = await maker.contract({ contract_id });
  assert.deepEqual([c.listing.listing_hash, c.listing.private.details], [pub.listing_hash, 'A']);
  assert.equal((await maker.getDocument({ hash: a.hash })).title, 'plan A, 10 windows');
  await rejects(maker.getDocument({ hash: b.hash }), 'forbidden');
  const swapped = structuredClone(c);
  swapped.listing.private.details = 'B';
  assert.ok(verifyContract(swapped).some((x) => x.includes('private section')));
  // who had no access when bidding gets none through the contract
  const second = await accept(owner, blind);
  assert.equal((await late.contract({ contract_id: second.contract_id })).listing.private, null);
  await rejects(late.getDocument({ hash: a.hash }), 'forbidden');
});

test('U25: an architect who collects bids for the owner cannot award the work to themself', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const [owner, architect, builder] = [await person(alpha, 'owner'), await person(alpha, 'architect'), await person(alpha, 'builder')];
  const forOwner = new Agent({ key: architect.key, home: alpha.url, mandate: owner.delegate({ agent: architect.did, scopes: ALL_SCOPES, limits: { currency: 'EUR', max_per_contract_minor: 9e6, max_total_minor: 9e6 }, expiresInSeconds: 30 * 86400 }) });
  const pub = await request(forOwner, { units_total: 2 });
  const bid = (who) => who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: simple(who, owner, 4000000) });
  const [own, other] = [await bid(architect), await bid(builder)];
  await rejects(accept(forOwner, own), 'conflict_of_interest');
  assert.ok((await accept(forOwner, other)).contract_id, 'for everybody else the mandate works');
  // the owner may award it to the architect; the architect still cannot accept or pay their own work
  const { contract_id } = await accept(owner, own);
  const d = await architect.deliver({ contract_id, evidence: note('x') });
  await rejects(forOwner.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash }), 'conflict_of_interest');
  await owner.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
  await rejects(forOwner.settle({ contract_id }), 'conflict_of_interest');
  await rejects(forOwner.amend({ contract_id, change: (x) => void (x.notes = 'more') }), 'conflict_of_interest');
  await rejects(forOwner.cancel({ contract_id, reason: 'x' }), 'conflict_of_interest');
});

test('U26: viewings by slots, on a listing of their own, leave the flat on the market', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const landlord = await person(alpha, 'landlord');
  const flat = await landlord.publish({ side: 'offer', category: 'real-estate.rental', title: 'Flat', units_total: 1, valid_until: inDays(20) });
  const slots = await landlord.publish({ side: 'offer', category: 'real-estate.viewing', title: 'Viewing of the flat, Saturday', units_total: 3, unit: 'slot', valid_until: inDays(20), links: [{ rel: 'part-of', target: { kind: 'listing', host: alpha.did, id: flat.listing_id } }] });
  const come = async (n) => {
    const guest = await person(alpha, 'guest' + n);
    const p = await guest.propose({ listing_id: slots.listing_id, listing_hash: slots.listing_hash, terms: terms(landlord, guest, `Viewing, slot ${n}`, [deliver('viewing', 'The flat is shown')]) });
    return accept(landlord, p);
  };
  for (const n of [1, 2, 3]) await come(n);
  await rejects(come(4), 'listing_closed');
  assert.equal((await landlord.search({ q: 'flat' })).items.find((i) => i.summary.listing_id === flat.listing_id).summary.status, 'open');
});

test('U27: a deposit was paid and nothing comes: 0.1 records it and cannot end or recover it', async (t) => {
  const clock = fakeClock();
  const { alpha, stop } = await startNodes([{ name: 'alpha' }], { clock });
  t.after(stop);
  const [owner, maker] = [await person(alpha, 'owner', { clock }), await person(alpha, 'maker', { clock })];
  const pub = await request(owner);
  const p = await maker.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: terms(maker, owner, 'Kitchen', [pay('deposit', 200000), deliver('kitchen', 'Kitchen', { after: ['deposit'], due: { within_days: 30 } })]) });
  const { contract_id } = await accept(owner, p);
  await owner.settle({ contract_id });
  clock.advance(300 * 86_400_000);
  await rejects(owner.cancel({ contract_id, reason: 'nothing came' }), 'invalid_state');
  await owner.notify({ contract_id, obligation: 'kitchen', text: 'Overdue. I consider the contract ended and want the deposit back.' });
  const c = await owner.contract({ contract_id });
  assert.deepEqual([c.status, c.notices.length, c.obligations[1].state], ['active', 1, 'open'], 'the record is the evidence; deciding is outside');
});

test('U28: the wrong version was delivered: a notice, a rejection, and the review period starts anew', async (t) => {
  const clock = fakeClock();
  const { alpha, stop } = await startNodes([{ name: 'alpha' }], { clock });
  t.after(stop);
  const [owner, architect] = [await person(alpha, 'owner', { clock }), await person(alpha, 'architect', { clock })];
  const pub = await request(owner);
  const p = await architect.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: terms(architect, owner, 'Plan', [deliver('plan', 'Plan, version B', { review_days: 7 })]) });
  const { contract_id } = await accept(owner, p);
  const wrong = await architect.deliver({ contract_id, evidence: note('version A') });
  await rejects(architect.deliver({ contract_id, obligation: 'plan', evidence: note('version B') }), 'invalid_state');
  await architect.notify({ contract_id, delivery_hash: wrong.delivery_hash, text: 'Wrong version, please reject.' });
  await owner.rejectDelivery({ contract_id, delivery_hash: wrong.delivery_hash, reason: 'as asked' });
  clock.advance(5 * 86_400_000);
  const right = await architect.deliver({ contract_id, evidence: note('version B') });
  clock.advance(5 * 86_400_000); // ten days after the first delivery, five after the second
  await rejects(architect.lapse({ contract_id, delivery_hash: right.delivery_hash }), 'invalid_state');
  clock.advance(2 * 86_400_000 - 60_000); // a minute short of seven days
  await rejects(architect.lapse({ contract_id, delivery_hash: right.delivery_hash }), 'invalid_state');
  clock.advance(60_000);
  await architect.lapse({ contract_id, delivery_hash: right.delivery_hash });
});

test('U29: paid by bank transfer: a delivery owed by the payer, confirmed by the payee, and no settlement record', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const [owner, builder] = [await person(alpha, 'owner'), await person(alpha, 'builder')];
  const pub = await request(owner);
  const p = await builder.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: terms(builder, owner, 'Painting', [deliver('work', 'Painting'), { id: 'transfer', kind: 'deliver', debtor: 'customer', what: 'Bank transfer of 1,000.00 EUR', after: ['work'] }]) });
  const { contract_id } = await accept(owner, p);
  const d = await builder.deliver({ contract_id, evidence: note('done') });
  await owner.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
  const paid = await owner.deliver({ contract_id, evidence: [{ kind: 'note', title: 'Transfer reference', text: 'SYNTHETIC-1' }] });
  await builder.acceptDelivery({ contract_id, delivery_hash: paid.delivery_hash, note: 'received' });
  const c = await owner.contract({ contract_id });
  assert.deepEqual([c.status, c.totals.customer_owes_minor, c.obligations.some((o) => o.settlement)], ['complete', 0, false]);
});

test('U30: goods sent back against a refund', async (t) => {
  const { alpha, stop } = await startNodes([{ name: 'alpha' }]);
  t.after(stop);
  const [buyer, shop] = [await person(alpha, 'buyer'), await person(alpha, 'shop')];
  const pub = await shop.publish({ side: 'offer', category: 'goods', title: 'Lamp', units_total: 5, valid_until: inDays(20) });
  const p = await buyer.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: simple(shop, buyer, 5000) });
  const { contract_id } = await accept(shop, p);
  const d = await shop.deliver({ contract_id, evidence: note('sent') });
  await buyer.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
  await buyer.settle({ contract_id });
  const a = await shop.amend({ contract_id, change: (x) => {
    x.obligations.push({ id: 'return', kind: 'deliver', debtor: 'customer', what: 'The lamp, unused' }, { id: 'refund', kind: 'pay', debtor: 'provider', amount_minor: 5000, after: ['return'] });
    x.units = 0;
  } });
  await buyer.acceptAmendment({ contract_id, proposal_hash: a.proposal_hash });
  const back = await buyer.deliver({ contract_id, evidence: note('returned') });
  await shop.acceptDelivery({ contract_id, delivery_hash: back.delivery_hash });
  await shop.settle({ contract_id });
  assert.equal((await buyer.contract({ contract_id })).status, 'complete');
  assert.equal((await buyer.search()).items[0].summary.units_available, 5);
});
