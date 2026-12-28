// Rules that could be broken without any test noticing, found by mutation on 2026-12-23
// Each test fails if its rule is taken out.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, agentFor, termsFor, inDays, rejects, fakeClock, tmpDir, ALL_SCOPES } from './helpers.js';
import { verifyContract, mandateId } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';
import { Journal } from '../src/node/journal.js';
import { buildEnvelope, buildMandate, contentHash } from '../src/core/envelope.js';

const note = [{ kind: 'note', title: 'x' }];
const DAY = 86_400_000;
const limits = (per, total) => ({ currency: 'EUR', max_per_contract_minor: per, max_total_minor: total });
async function world(t, spec = {}, options = {}) {
  const nodes = await startNodes([{ name: 'alpha', ...spec }], options);
  t.after(nodes.stop);
  const [customer, provider, other] = [await person(nodes.alpha, 'customer', options), await person(nodes.alpha, 'provider', options), await person(nodes.alpha, 'other', options)];
  return { nodes, alpha: nodes.alpha, customer, provider, other };
}
const publish = (who, extra = {}, o) => who.publish({ side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5, who.clock()), ...extra }, o);
const bid = (who, pub, owner, price = 1000, extra) => who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: who.principal, customer: owner.principal, price, extra }) });
const take = (who, p) => who.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
/** The node's answer to one query, rewritten: a host that lies. */
const lying = (agent, q, change) => {
  const real = agent.fetch;
  agent.fetch = async (url, init) => {
    const res = await real(url, init);
    if (!String(url).endsWith('/query') || JSON.parse(init.body).envelope.body.q !== q) return res;
    const json = await res.json();
    change(json.result);
    return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return () => (agent.fetch = real);
};

test('journal: on a full disk nothing is acknowledged, nothing half-written stays, and the node starts again', async (t) => {
  const dataDir = tmpDir('ompp-disk-');
  const { alpha, customer } = await world(t, { dataDir });
  alpha.log = () => {};
  const before = [alpha.journal.seq, alpha.engine.digest()];
  const real = Journal.prototype.write;
  t.after(() => (Journal.prototype.write = real));
  let calls = 0;
  Journal.prototype.write = function (fd, bytes, from) { // the disk takes 40 bytes, then nothing
    if (calls++ > 0) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return real.call(this, fd, bytes.subarray(0, from + 40), from);
  };
  await assert.rejects(publish(customer));
  Journal.prototype.write = () => 0; // nor does it say why
  await assert.rejects(publish(customer));
  Journal.prototype.write = function (fd, bytes, from) { return real.call(this, fd, bytes.subarray(0, Math.min(bytes.length, from + 100)), from); }; // slow, but complete
  assert.deepEqual([alpha.journal.seq, alpha.engine.digest()], before);
  await publish(customer);
  const digest = alpha.engine.digest();
  alpha.close();
  const again = OmppNode.open({ dataDir, name: 'alpha', url: alpha.url, relayIntervalMs: 0, syncIntervalMs: 0 });
  assert.equal(again.engine.digest(), digest);
  again.close();
});

test('time: a clock that is set back revives nothing that had expired', async (t) => {
  const dataDir = tmpDir('ompp-back-');
  const clock = fakeClock();
  const { alpha, customer, provider } = await world(t, { dataDir }, { clock });
  const pub = await publish(customer);
  const p = await provider.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: provider.did, customer: customer.did, price: 1 }), validSeconds: 3600 });
  clock.advance(2 * 3600_000);
  await customer.register({}); // something is recorded at the later time
  clock.advance(-1.99 * 3600_000);
  await rejects(take(customer, p), 'message_expired'); // the client's own clock went back as well
  customer.clock = () => alpha.clock();
  await rejects(take(customer, p), 'proposal_expired');
  alpha.close();
  const again = OmppNode.open({ dataDir, name: 'alpha', url: alpha.url, clock, relayIntervalMs: 0, syncIntervalMs: 0 });
  assert.ok(again.clock() > clock(), 'also after a restart');
  again.close();
});

test('addressed listings: after the invitation is withdrawn no event of the listing arrives, and its budget stays reserved', async (t) => {
  const { customer, provider, other } = await world(t);
  const pub = await publish(customer, {}, { addressedTo: [provider.did, other.did] });
  await bid(provider, pub, customer);
  const p = await bid(other, pub, customer);
  await customer.revokeAccess({ listing_id: pub.listing_id, grantee: provider.did });
  await take(customer, p); // the listing closes
  assert.equal((await provider.query('events.list')).items.at(-1).type, 'access.revoked');
  // an offer to a party that may be invited again still counts
  const agent = agentFor(customer, { limits: limits(100, 100) });
  const q = await publish(customer, {}, { addressedTo: [provider.did] });
  const first = await bid(provider, q, customer, 50);
  await agent.propose({ listing_id: q.listing_id, listing_hash: q.listing_hash, thread_id: first.thread_id, terms: termsFor({ provider: provider.did, customer: customer.did, price: 100 }) });
  await customer.revokeAccess({ listing_id: q.listing_id, grantee: provider.did });
  assert.equal((await agent.query('mandate.usage')).committed_minor, 100);
  const z = await publish(customer);
  await rejects(take(agent, await bid(other, z, customer, 100)), 'budget_exceeded');
});

test('inquiries: who opted out later is not reached any more unless they wrote; conversations survive a restart; a lie about them is noticed', async (t) => {
  const dataDir = tmpDir('ompp-inq-');
  const { alpha, customer, provider, other } = await world(t, { dataDir });
  await customer.inquire({ recipient: provider.did, text: 'one' });
  await provider.register({ accepts_inquiries: false });
  await rejects(customer.inquire({ recipient: provider.did, text: 'two' }), 'not_found'); // an unanswered question opens no door
  await provider.inquire({ recipient: customer.did, text: 'answer' });
  await customer.inquire({ recipient: provider.did, text: 'thanks' });
  for (const lie of [
    (r) => void (r.items[0].messages[1].envelope.body.text = 'yes, for free'), (r) => void (r.items[0].messages[1].sender = customer.did),
    (r) => void (r.items[0].with = other.did), (r) => void (r.items[0].messages[1].hash = 'sha256:' + '00'.repeat(32)),
  ]) {
    const undo = lying(customer, 'inquiries.list', lie);
    await rejects(customer.inquiries(), 'bad_inquiry');
    undo();
  }
  alpha.close();
  const again = OmppNode.open({ dataDir, name: 'alpha', url: alpha.url, relayIntervalMs: 0, syncIntervalMs: 0 });
  assert.deepEqual([...again.engine.state.inquiries.values()].map((c) => c.messages.length), [3]);
  again.close();
});

test('addressed listings: one that its owner did not sign as shown is dropped by the client', async (t) => {
  const { customer, provider } = await world(t);
  await publish(customer, {}, { addressedTo: [provider.did] });
  assert.equal((await provider.addressedListings()).items.length, 1);
  lying(provider, 'listings.addressed', (r) => void (r.items[0].record.envelope.body.title = 'something else'));
  assert.equal((await provider.addressedListings()).items.length, 0);
});

test('budget: two waivers through one agent add up; a delivery accepted elsewhere makes the amendment stale; a mandate counts per node', async (t) => {
  const { alpha, customer, provider } = await world(t);
  const form = async (price = 1000) => (await take(customer, await bid(provider, await publish(customer), customer, price))).contract_id;
  // the provider's agent waives twice, 100 allowed in all
  const seller = agentFor(provider, { limits: limits(1000, 100) });
  const cheaper = (n) => ({ change: (x) => { const old = x.obligations.pop(); x.obligations.push({ ...old, id: 'payment-2', amount_minor: 1000 - n }); } });
  const [a, b] = [await form(), await form()];
  const w = await seller.amend({ contract_id: a, ...cheaper(100) });
  await customer.acceptAmendment({ contract_id: a, proposal_hash: w.proposal_hash });
  assert.equal((await seller.query('mandate.usage')).committed_minor, 100, 'what the proposer gave up counts for the proposer');
  await rejects(seller.amend({ contract_id: b, ...cheaper(100) }), 'budget_exceeded');
  // accept_deliveries names a delivery that is reviewed meanwhile: stale, so it reserves nothing
  const buyer = agentFor(customer, { limits: limits(5000, 5000) });
  const c = await form();
  const d = await provider.deliver({ contract_id: c, evidence: note });
  await buyer.amend({ contract_id: c, acceptDeliveries: [d.delivery_hash], change: (x) => void x.obligations.push({ id: 'more', kind: 'deliver', debtor: 'provider', what: 'y' }, { id: 'more-pay', kind: 'pay', debtor: 'customer', amount_minor: 700, after: ['more'] }) });
  assert.equal((await buyer.query('mandate.usage')).committed_minor, 700);
  await customer.rejectDelivery({ contract_id: c, delivery_hash: d.delivery_hash, reason: 'x' });
  assert.equal((await buyer.query('mandate.usage')).committed_minor, 0);
  // the same mandate at another node starts from zero, as spec §6.2 says openly; constraints.nodes prevents it
  const two = await startNodes([{ name: 'beta' }]);
  t.after(two.stop);
  await buyer.addHost(two.beta.url);
  assert.equal((await buyer.query('mandate.usage', {}, { to: two.beta.did })).committed_minor, 0);
  const bound = agentFor(customer, { limits: limits(1, 1), constraints: { nodes: [alpha.did] } });
  await bound.addHost(two.beta.url);
  await rejects(bound.query('mandate.usage', {}, { to: two.beta.did }), 'constraint_violation');
  assert.ok(mandateId(bound.mandate));
});

test('contract record: five more lies a host could tell', async (t) => {
  const { alpha, customer, provider } = await world(t);
  const form = async (extra) => (await take(customer, await bid(provider, await publish(customer), customer, 1000, extra))).contract_id;
  const get = (id) => customer.contract({ contract_id: id });
  const finds = (c, pattern) => assert.ok(verifyContract(c).some((x) => pattern.test(x)), `${pattern} in ${JSON.stringify(verifyContract(c))}`);
  const sign = (who, type, body, mandate) => buildEnvelope({ key: who.key, type, body, aud: alpha.did, mandate });

  const one = await get(await form({ cancellation: { by: 'customer' } }));
  Object.assign(one, { status: 'cancelled', cancellation: { by: provider.did, at: inDays(0), envelope: sign(provider, 'contract.cancel', { contract_id: one.id, terms_hash: one.terms_hash, reason: 'x' }) } });
  for (const o of one.obligations) o.state = 'void';
  finds(one, /no right to cancel/);

  const lapse = async (id) => {
    const d = await provider.deliver({ contract_id: id, evidence: note });
    const c = await get(id);
    const claim = (hash) => {
      const x = structuredClone(c);
      Object.assign(x.obligations[0].deliveries[0], { status: 'accepted', accepted_by: 'lapse', lapse: sign(provider, 'delivery.lapse', { contract_id: id, delivery_hash: hash }) });
      x.obligations[0].state = 'accepted';
      x.obligations[1].state = 'open';
      return x;
    };
    return { claim, hash: d.delivery_hash };
  };
  const none = await lapse(await form());
  finds(none.claim(none.hash), /no review period/);
  finds(none.claim('sha256:' + '00'.repeat(32)), /about a different delivery/);

  // a review by an agent that may not review
  const id = await form();
  const d = await provider.deliver({ contract_id: id, evidence: note });
  const x = await get(id);
  const reader = agentFor(customer, { scopes: ['read'] });
  Object.assign(x.obligations[0].deliveries[0], { status: 'accepted', accepted_by: 'creditor', review: sign(reader, 'delivery.accept', { contract_id: id, delivery_hash: d.delivery_hash }, reader.mandate) });
  x.obligations[0].state = 'accepted';
  x.obligations[1].state = 'open';
  finds(x, /lacks the scope for delivery.accept/);

  // an amendment by which an agent gives up more than it may
  const y = await form();
  const a = await provider.amend({ contract_id: y, change: (z) => { const old = z.obligations.pop(); z.obligations.push({ ...old, id: 'less', amount_minor: 1 }); } });
  await customer.acceptAmendment({ contract_id: y, proposal_hash: a.proposal_hash });
  const c = await get(y);
  const agent = agentFor(provider, {});
  const mandate = buildMandate({ principalKey: provider.key, agent: agent.did, scopes: ALL_SCOPES, limits: limits(500, 500), notBefore: Date.now() - DAY, expiresAt: Date.now() + 9 * DAY });
  const env = sign(agent, 'proposal.submit', c.revisions[1].proposal.body, mandate);
  const hash = contentHash(env);
  Object.assign(c.revisions[1], { proposal: env, proposal_hash: hash, acceptance: sign(customer, 'proposal.accept', { ...c.revisions[1].acceptance.body, proposal_hash: hash }) });
  Object.assign(c, { proposal: env, proposal_hash: hash, acceptance: c.revisions[1].acceptance });
  Object.assign(c.amendments[0], { envelope: env, proposal_hash: hash });
  finds(c, /beyond the limits/);
  assert.equal(verifyContract(c).length, 1, 'and nothing else is wrong with it');
});
