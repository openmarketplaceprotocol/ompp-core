// What a client can find out without trusting the node (spec §9.2, §7.3, §16).
// A host holds validly signed messages; these tests let it lie about what they are.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, termsFor, inDays, rejects } from './helpers.js';
import { verifyContract, Key } from '../src/sdk/client.js';
import { buildEnvelope, buildMandate, contentHash, termsHash } from '../src/core/envelope.js';
import { hashOf } from '../src/core/canonical.js';

const note = [{ kind: 'note', title: 'done' }];

async function world(t, options = {}) {
  const nodes = await startNodes([{ name: 'alpha', ...options }]);
  t.after(nodes.stop);
  const customer = await person(nodes.alpha, 'customer');
  const provider = await person(nodes.alpha, 'provider');
  const contract = async (extra = {}) => {
    const pub = await customer.publish({ side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5) });
    const p = await provider.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: provider.did, customer: customer.did, price: 1000, extra }) });
    return (await customer.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash })).contract_id;
  };
  return { alpha: nodes.alpha, customer, provider, contract, get: (contract_id) => customer.contract({ contract_id }) };
}

test('contract record: a host cannot pass off one signed message as another, or misstate what follows from them', async (t) => {
  const w = await world(t);
  const { customer, provider } = w;
  // A: rejected, delivered again, accepted, paid, with a notice and a declined amendment. B: only delivered and accepted. X: cancelled.
  const [A, B, X] = [await w.contract(), await w.contract(), await w.contract()];
  const d1 = await provider.deliver({ contract_id: A, evidence: note });
  await customer.rejectDelivery({ contract_id: A, delivery_hash: d1.delivery_hash, reason: 'no' });
  const rejected = await w.get(A);
  const d2 = await provider.deliver({ contract_id: A, evidence: note });
  await customer.acceptDelivery({ contract_id: A, delivery_hash: d2.delivery_hash });
  await customer.notify({ contract_id: A, text: 'thanks' });
  await provider.amend({ contract_id: A, change: (x) => void (x.notes = 'later') });
  await customer.settle({ contract_id: A });
  const db = await provider.deliver({ contract_id: B, evidence: note });
  await customer.acceptDelivery({ contract_id: B, delivery_hash: db.delivery_hash });
  await customer.settle({ contract_id: B });
  await customer.cancel({ contract_id: X, reason: 'changed plans' });
  const [a, b, x] = [await w.get(A), await w.get(B), await w.get(X)];
  for (const c of [a, b, x, rejected]) assert.deepEqual(verifyContract(c), []);

  const work = (c) => c.obligations[0];
  const payment = (c) => c.obligations[1];
  const lies = {
    'a rejected delivery shown as accepted': [rejected, (c) => { Object.assign(work(c).deliveries[0], { status: 'accepted', accepted_by: 'creditor' }); work(c).state = 'accepted'; payment(c).state = 'open'; }],
    'the rejection of one delivery used as the acceptance of another': [a, (c) => { work(c).deliveries[1].review = work(c).deliveries[0].review; }],
    'an acceptance given for another contract': [a, (c) => { work(c).deliveries[1].review = work(b).deliveries[0].review; }],
    'a delivery made under another contract': [a, (c) => { work(c).deliveries = work(b).deliveries; }],
    'an acceptance by lapse without the message': [a, (c) => { work(c).deliveries[1].accepted_by = 'lapse'; }],
    'a payment instruction for another contract': [a, (c) => { payment(c).instruction = payment(b).instruction; }],
    'a settlement without an instruction': [a, (c) => { payment(c).instruction = null; }],
    'a settlement record of another contract': [a, (c) => { payment(c).settlement = payment(b).settlement; }],
    'an acceptance shown as a notice': [a, (c) => { c.notices[0].envelope = work(c).deliveries[1].review; c.notices[0].hash = contentHash(c.notices[0].envelope); }],
    'an altered amendment proposal': [a, (c) => { c.amendments[0].envelope.body.terms.notes = 'something else'; }],
    'the wrong author of an amendment proposal': [a, (c) => { c.amendments[0].author = c.customer; }],
    'a cancellation that never happened': [b, (c) => { c.cancellation = x.cancellation; c.status = 'cancelled'; for (const o of c.obligations) o.state = 'void'; }],
    'a cancellation left out': [x, (c) => { c.cancellation = null; c.status = 'active'; }],
    'an altered reason for the cancellation': [x, (c) => { c.cancellation.envelope.body.reason = 'fraud'; }],
    'other current messages than the last revision': [a, (c) => { c.proposal.body.terms.obligations[1].amount_minor = 1; }],
    'a different status': [a, (c) => { c.status = 'active'; }],
    'a different state': [a, (c) => { work(c).state = 'open'; }],
    'different totals': [a, (c) => { c.totals.customer_owes_minor = 1; }],
    'a different amount on the obligation': [a, (c) => { payment(c).amount_minor = 1; }],
    'an obligation left out': [a, (c) => { c.obligations.pop(); }],
    'an invented obligation': [a, (c) => { c.obligations.push({ ...work(c), id: 'extra' }); }],
    'another contract id': [a, (c) => { c.id = B; }],
    'another listing': [a, (c) => { c.listing_id = b.listing_id; }],
    'the content of another listing': [a, (c) => { c.listing = b.listing; }],
  };
  for (const [what, [record, lie]] of Object.entries(lies)) {
    const c = structuredClone(record);
    lie(c);
    assert.notDeepEqual(verifyContract(c), [], what);
  }
});

test('contract record: a failed payment is shown with the host\'s signed statement that it failed', async (t) => {
  let fail = true;
  const rail = 'https://openmarketplaceprotocol.org/rails/simulated';
  const rails = { [rail]: { id: rail, simulated: true, settle: async () => ({ ok: !fail, reference: 'sim_test' }) } };
  const w = await world(t, { rails });
  const id = await w.contract();
  const d = await w.provider.deliver({ contract_id: id, evidence: note });
  await w.customer.acceptDelivery({ contract_id: id, delivery_hash: d.delivery_hash });
  await w.customer.settle({ contract_id: id });
  let c = await w.get(id); // get() verifies
  let p = c.obligations[1];
  assert.deepEqual([p.state, p.settlement_failures, p.instruction, p.settlement, p.last_failure.settlement.status], ['open', 1, null, null, 'failed']);
  const lie = structuredClone(c);
  lie.obligations[1].last_failure.settlement.status = 'settled';
  assert.notDeepEqual(verifyContract(lie), []);
  fail = false;
  await w.customer.settle({ contract_id: id });
  c = await w.get(id);
  p = c.obligations[1];
  assert.deepEqual([c.status, p.state, p.attempts, p.settlement.status], ['complete', 'settled', 2, 'settled']);
});

/** The node, with its answer to one query rewritten: a host that lies to this client. */
function lying(agent, q, change) {
  const real = agent.fetch;
  agent.fetch = async (url, init) => {
    const res = await real(url, init);
    if (!String(url).endsWith('/query') || JSON.parse(init.body).envelope.body.q !== q) return res;
    const json = await res.json();
    if (json.result) change(json.result);
    return new Response(JSON.stringify(json), { status: res.status, headers: { 'content-type': 'application/json' } });
  };
}

test('thread: terms signed under a mandate nobody gave are not the other side\'s proposal', async (t) => {
  const { alpha, customer, provider } = await world(t);
  const pub = await customer.publish({ side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5) });
  const terms = termsFor({ provider: provider.did, customer: customer.did, price: 1000 });
  const p = await provider.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms });
  const mallory = Key.generate();
  const m = buildMandate({ principalKey: mallory, agent: Key.generate().did, scopes: ['proposal:write'], notBefore: Date.now() - 1000, expiresAt: Date.now() + 60_000 });
  const mandate = { ...m, principal: provider.did, agent: mallory.did }; // names the provider, signed by Mallory
  lying(customer, 'thread.get', (thread) => {
    const env = buildEnvelope({ key: mallory, type: 'proposal.submit', aud: alpha.did, mandate, body: { ...thread.proposals[0].envelope.body, terms: { ...terms, title: 'other work' } } });
    Object.assign(thread.proposals[0], { envelope: env, proposal_hash: contentHash(env), terms_hash: termsHash(env.body.terms) }); // everything else fits
  });
  await rejects(customer.thread({ thread_id: p.thread_id }), 'bad_proposal');
});

test('private section: content swapped together with its commitment is noticed', async (t) => {
  const { customer, provider } = await world(t);
  const pub = await customer.publish({ side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5) }, { private: { details: 'the real plans' } });
  await customer.grantAccess({ listing_id: pub.listing_id, grantee: provider.did });
  assert.equal((await provider.privateSection({ listing_id: pub.listing_id })).private.details, 'the real plans');
  lying(provider, 'listing.private', (r) => {
    r.private = { ...r.private, details: 'swapped by the host' };
    r.private_commitment = hashOf(r.private);
  });
  await rejects(provider.privateSection({ listing_id: pub.listing_id }), 'commitment_mismatch');
});
