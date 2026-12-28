// One regression test per finding of the independent review of 2026-12-23
// Each reproduces the attack or fault as reported.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, agentFor, termsFor, eur, inDays, rejects, fakeClock, tmpDir, ALL_SCOPES, EXAMPLES, EXAMPLE } from './helpers.js';
import { verifyContract, mandateId } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';
import { buildEnvelope, buildMandate, signObject, contentHash, termsHash } from '../src/core/envelope.js';

const note = [{ kind: 'note', title: 'done' }];
const DAY = 86_400_000;
const limits = (per, total, extra = {}) => ({ currency: 'EUR', max_per_contract_minor: per, max_total_minor: total, ...extra });

async function world(t, spec = {}, options = {}) {
  const nodes = await startNodes([{ name: 'alpha', ...spec }], options);
  t.after(nodes.stop);
  const [customer, provider, other] = [await person(nodes.alpha, 'customer', options), await person(nodes.alpha, 'provider', options), await person(nodes.alpha, 'other', options)];
  return { alpha: nodes.alpha, customer, provider, other };
}
const offer = (who, extra = {}) => who.publish({ side: 'offer', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5, who.clock()), price: { ...eur(100), kind: 'fixed' }, ...extra });
const buy = (buyer, pub, seller, price, extra) => buyer.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: seller.principal, customer: buyer.principal, price, extra }) });

test('budget: a proposal keeps reserving while its listing is closed or expired, because the listing can open again', async (t) => {
  const clock = fakeClock();
  const { customer, provider, other } = await world(t, {}, { clock });
  const agent = agentFor(customer, { limits: limits(100, 100) });
  const a = await offer(provider, { valid_until: inDays(1, clock()) });
  const bid = await buy(agent, a, provider, 100);
  clock.advance(1.5 * DAY); // the listing expired, the bid has not
  const b = await offer(other);
  assert.equal((await rejects(buy(agent, b, other, 100), 'budget_exceeded')).details.committed_minor, 100);
  const again = await provider.publish({ side: 'offer', category: 'service', title: 'x', units_total: 1, price: { ...eur(100), kind: 'fixed' }, listing_id: a.listing_id, revision: 2, valid_until: inDays(5, clock()) });
  assert.equal(again.revision, 2);
  await provider.accept({ thread_id: bid.thread_id, proposal_hash: bid.proposal_hash });
  assert.equal((await agent.query('mandate.usage')).committed_minor, 100, 'never more than the mandate allows');
  // a withdrawn listing is final: nothing can be accepted there any more
  const c = await offer(provider);
  const free = agentFor(customer, { limits: limits(100, 100) });
  await buy(free, c, provider, 100);
  await provider.withdrawListing(c.listing_id);
  assert.equal((await free.query('mandate.usage')).committed_minor, 0);
});

test('budget: revoking a mandate id one has seen does not make it one\'s own', async (t) => {
  const { customer, provider } = await world(t);
  const agent = agentFor(customer, { limits: limits(5000, 5000) });
  await buy(agent, await offer(provider), provider, 787);
  const mandate_id = mandateId(agent.mandate);
  await provider.revokeMandate({ mandate: agent.mandate }); // recorded, and without effect
  await rejects(provider.query('mandate.usage', { mandate_id }), 'forbidden');
  assert.deepEqual((({ committed_minor, revoked }) => [committed_minor, revoked])(await agent.query('mandate.usage')), [787, false]);
});

test('budget: paying and waiving on one contract are held against the limit together, in either order', async (t) => {
  const { customer, provider } = await world(t);
  const deposit = { obligations: [{ id: 'deposit', kind: 'pay', debtor: 'customer', amount_minor: 100 }, { id: 'back', kind: 'pay', debtor: 'provider', amount_minor: 100, after: ['deposit'] }] };
  const agent = agentFor(customer, { limits: limits(100, 1000) });
  const contract = async () => {
    const p = await buy(customer, await offer(provider), provider, 1, deposit);
    return (await provider.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash })).contract_id;
  };
  const keepIt = { change: (x) => void (x.obligations = x.obligations.filter((o) => o.id !== 'back')) };
  const first = await contract();
  await agent.amend({ contract_id: first, ...keepIt });
  assert.equal((await rejects(agent.settle({ contract_id: first, obligation: 'deposit' }), 'budget_exceeded')).details.amount_minor, 200);
  const second = await contract();
  await agent.settle({ contract_id: second, obligation: 'deposit' });
  await rejects(agent.amend({ contract_id: second, ...keepIt }), 'budget_exceeded');
});

test('budget: an amendment proposal that went stale for good reserves nothing', async (t) => {
  const { customer, provider } = await world(t);
  const agent = agentFor(customer, { limits: limits(5000, 5000) });
  const p = await buy(customer, await offer(provider), provider, 1000);
  const { contract_id } = await provider.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  await agent.amend({ contract_id, change: (x) => void (x.obligations = [{ id: 'other', kind: 'deliver', debtor: 'provider', what: 'y' }, { id: 'pay-2', kind: 'pay', debtor: 'customer', amount_minor: 3000, after: ['other'] }]) });
  assert.equal((await agent.query('mandate.usage')).committed_minor, 2000);
  await provider.deliver({ contract_id, evidence: note }); // what the amendment would remove has moved
  assert.equal((await agent.query('mandate.usage')).committed_minor, 0);
});

test('a delivery carries profile data only for a profile of its contract', async (t) => {
  const { customer, provider } = await world(t);
  const p = await buy(customer, await offer(provider), provider, 1000);
  const { contract_id } = await provider.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  const agent = agentFor(provider, {});
  for (const id of [EXAMPLE.stated, 'https://nobody.example.org/x/1']) {
    await rejects(agent.deliver({ contract_id, evidence: note, profiles: { [id]: { statement: { documents: [], finding: 'as-described' } } } }), 'schema_invalid');
  }
});

test('events: a page never ends between two events of one message', async (t) => {
  const { customer, provider } = await world(t);
  const p = await buy(customer, await offer(provider), provider, 100);
  await provider.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  const all = (await provider.query('events.list')).items.map((e) => e.type);
  const paged = [];
  for (let after = 0, n = 0; n < 20; n++) {
    const r = await provider.query('events.list', { after, limit: 1 });
    if (!r.items.length) break;
    paged.push(...r.items.map((e) => e.type));
    after = r.next;
  }
  assert.deepEqual(paged, all);
  assert.deepEqual(all.slice(-2), ['contract.formed', 'listing.closed']);
});

test('documents: whoever stores the same bytes does not learn what another party called them', async (t) => {
  const { customer, provider, other } = await world(t);
  const bytes = 'the same standard form';
  const doc = await provider.putDocument({ bytes, media_type: 'text/plain', title: 'Offer for Mr Rossi, confidential' });
  await other.putDocument({ bytes, media_type: 'text/plain', title: 'mine' });
  assert.equal((await other.getDocument({ hash: doc.hash })).title, 'mine');
  // a contract partner reads it under the title of the party that delivered it
  const p = await buy(customer, await offer(provider), provider, 100);
  const { contract_id } = await provider.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  await provider.deliver({ contract_id, evidence: [{ kind: 'document', title: 'form', hash: doc.hash, stored: true }] });
  assert.equal((await customer.getDocument({ hash: doc.hash })).title, 'Offer for Mr Rossi, confidential');
});

test('listing: revised down to what is contracted, it is closed', async (t) => {
  const { customer, provider } = await world(t);
  const pub = await offer(provider, { units_total: 3 });
  const p = await buy(customer, pub, provider, 100);
  await provider.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  const next = await provider.publish({ side: 'offer', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5), price: { ...eur(100), kind: 'fixed' }, listing_id: pub.listing_id, revision: 2 });
  const s = (await customer.search({ status: 'any' })).items.find((i) => i.summary.listing_id === next.listing_id).summary;
  assert.deepEqual([s.status, s.units_available], ['closed', 0]);
  assert.equal((await provider.query('events.list')).items.at(-1).type, 'listing.closed');
});

test('restart: what a node offers may change between two starts; what it recorded still replays to the same state', async (t) => {
  const dataDir = tmpDir('ompp-offers-');
  const { alpha, customer, provider } = await world(t, { dataDir });
  await offer(provider, { profiles: { [EXAMPLE.labelled]: { x: 1 } } }); // not offered here, so carried and not interpreted
  const p = await buy(customer, await offer(provider), provider, 100);
  await provider.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  const digest = alpha.engine.digest();
  alpha.close();
  const open = (extra) => OmppNode.open({ dataDir, name: 'alpha', url: alpha.url, relayIntervalMs: 0, syncIntervalMs: 0, ...extra });
  const other = { id: 'https://rails.example.org/other', simulated: true, settle: async () => ({ ok: true, reference: 'x' }) };
  for (const extra of [{}, EXAMPLES, { rails: { [other.id]: other } }]) {
    const node = open(extra);
    assert.equal(node.engine.digest(), digest);
    node.close();
  }
});

test('client: a record that its own messages disprove, or that an agent signed without authority, does not verify', async (t) => {
  const { alpha, customer, provider } = await world(t);
  const build = async (extra) => {
    const p = await buy(customer, await offer(provider), provider, 1000, extra);
    return (await provider.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash })).contract_id;
  };
  const id = await build({ cancellation: { by: 'either', until: inDays(2) } });
  const d = await provider.deliver({ contract_id: id, evidence: note });
  const c = await customer.contract({ contract_id: id });
  const sign = (who, type, body) => buildEnvelope({ key: who.key, type, body, aud: alpha.did });
  const finds = (record, pattern) => assert.ok(verifyContract(record).some((x) => pattern.test(x)), `${pattern}: ${JSON.stringify(verifyContract(record))}`);

  // a cancellation the rules exclude: after an acceptance, and after the agreed time
  const late = structuredClone(c);
  Object.assign(late.obligations[0].deliveries[0], { status: 'accepted', accepted_by: 'creditor', review: sign(customer, 'delivery.accept', { contract_id: id, delivery_hash: d.delivery_hash }) });
  late.cancellation = { by: customer.did, at: inDays(3), envelope: sign(customer, 'contract.cancel', { contract_id: id, terms_hash: c.terms_hash, reason: 'x' }) };
  late.status = 'cancelled';
  for (const o of late.obligations) o.state = 'void';
  finds(late, /had already been accepted/);
  finds(late, /agreed time had passed/);

  // an amendment accepted the delivery; the host hides that
  const a = await provider.amend({ contract_id: id, acceptDeliveries: [d.delivery_hash], change: () => undefined });
  await customer.acceptAmendment({ contract_id: id, proposal_hash: a.proposal_hash });
  const hidden = await customer.contract({ contract_id: id });
  Object.assign(hidden.obligations[0].deliveries[0], { status: 'submitted', accepted_by: null, amendment: null });
  hidden.obligations[0].state = 'delivered';
  hidden.obligations[1].state = 'pending';
  finds(hidden, /not shown as accepted by it/);

  // a settlement on the simulated rail presented as real, by the host's own signature
  await customer.settle({ contract_id: id });
  const real = await customer.contract({ contract_id: id });
  const { sig, ...record } = real.obligations[1].settlement; // eslint-disable-line no-unused-vars
  real.obligations[1].settlement = signObject({ ...record, simulated: false }, alpha.key);
  finds(real, /does not match the obligation/);

  // an agent without scope, limits or a valid mandate "accepts" for the customer
  const key = (await agentFor(customer, {})).key;
  const mandate = (extra) => buildMandate({ principalKey: customer.key, agent: key.did, scopes: ['read'], notBefore: Date.now() - 9 * DAY, expiresAt: Date.now() - 8 * DAY, ...extra });
  const forge = async (m) => {
    const pub = await customer.publish({ side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5) });
    const p = await provider.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: provider.did, customer: customer.did, price: 1000 }) });
    const { contract_id } = await customer.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
    const x = await customer.contract({ contract_id });
    const env = buildEnvelope({ key, type: 'proposal.accept', aud: alpha.did, mandate: m, body: x.acceptance.body });
    x.acceptance = x.revisions[0].acceptance = env;
    x.id = 'ctr_' + contentHash(env).slice(7, 31);
    assert.equal(x.terms_hash, termsHash(x.terms));
    return x;
  };
  const without = await forge(mandate({}));
  for (const p of [/lacks the scope/, /was not valid when/, /beyond the limits/]) finds(without, p);
  const now = { notBefore: Date.now() - DAY, expiresAt: Date.now() + DAY, scopes: ALL_SCOPES };
  finds(await forge(mandate({ ...now, limits: limits(999, 9999) })), /beyond the limits/);
  finds(await forge(mandate({ ...now, limits: limits(5000, 9999), constraints: { nodes: [provider.did] } })), /not valid at this node/);
  assert.deepEqual(verifyContract(await forge(mandate({ ...now, limits: limits(1000, 9999) }))), [], 'with authority the same record verifies');

  for (const bad of [null, {}, { ...c, revisions: [null] }, { ...c, obligations: 7 }, { ...c, terms: { ...c.terms, units: 1.5 } }]) assert.ok(verifyContract(bad).length > 0);
});

test('client: when no answer comes, the error carries the signed message, so that a retry cannot do it twice', async (t) => {
  const { customer } = await world(t);
  const real = customer.fetch;
  customer.fetch = async (url, init) => {
    const res = await real(url, init); // the node records it ...
    if (!String(url).endsWith('/messages')) return res;
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT' } }); // ... and the answer is lost
  };
  const lost = await rejects(customer.send('listing.publish', { revision: 1, side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5) }), 'unreachable');
  customer.fetch = real;
  const again = await customer.post(lost.envelope);
  assert.deepEqual([again.ok, again.duplicate, (await customer.query('listings.mine')).items.length], [true, true, 1]);
});

test('client: an answer about something else than was asked for is refused, and a false summary has no effect', async (t) => {
  const { customer, provider } = await world(t);
  const lie = (agent, match, change) => {
    const real = agent.fetch;
    agent.fetch = async (url, init) => {
      const res = await real(url, init);
      if (!match(String(url), init)) return res;
      const json = await res.json();
      return new Response(JSON.stringify(change(json) ?? json), { status: res.status, headers: { 'content-type': 'application/json' } });
    };
    return () => (agent.fetch = real);
  };
  const q = (name) => (url, init) => url.endsWith('/query') && JSON.parse(init.body).envelope.body.q === name;
  const make = async () => {
    const p = await buy(customer, await offer(provider), provider, 100);
    return { ...p, ...(await provider.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash })) };
  };
  const [x, y] = [await make(), await make()];
  const [cy, ty] = [await customer.query('contract.get', { contract_id: y.contract_id }), await customer.query('thread.get', { thread_id: y.thread_id })];
  let undo = lie(customer, q('contract.get'), () => ({ result: cy }));
  await rejects(customer.contract({ contract_id: x.contract_id }), 'bad_contract');
  undo();
  undo = lie(customer, q('thread.get'), () => ({ result: ty }));
  await rejects(customer.thread({ thread_id: x.thread_id }), 'bad_proposal');
  undo();
  undo = lie(customer, q('thread.get'), (r) => void (r.result.proposals[0].totals.customer_owes_minor = 1));
  await rejects(customer.thread({ thread_id: x.thread_id }), 'bad_proposal');
  undo();

  const priv = (details) => provider.publish({ side: 'offer', category: 'service', title: 'p', units_total: 1, valid_until: inDays(5) }, { private: { details } });
  const [a, b] = [await priv('A'), await priv('B')];
  for (const l of [a, b]) await provider.grantAccess({ listing_id: l.listing_id, grantee: customer.did });
  const answerB = await customer.query('listing.private', { listing_id: b.listing_id });
  undo = lie(customer, q('listing.private'), () => ({ result: { ...answerB, listing_id: a.listing_id, record: { ...answerB.record, listing_id: a.listing_id } } }));
  await rejects(customer.privateSection({ listing_id: a.listing_id }), 'commitment_mismatch');
  undo();

  lie(customer, (url) => url.includes('/listings?'), (r) => void r.items.forEach((i) => (i.summary.side = 'request')));
  assert.ok((await customer.search({ status: 'any' })).items.every((i) => i.summary.side === 'offer'), 'the summary comes from the signed record');
});
