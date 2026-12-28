// Release gate 2: every message about a contract or a proposal, in every state, from
// every kind of sender. The expected outcome is written here from the specification
// (§8.3, §9.1, §9.3 to §9.9), not taken from the engine.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, eur, inDays, fakeClock, termsFor, tmpDir } from './helpers.js';
import { OmppNode } from '../src/node/node.js';
import { termsHash } from '../src/sdk/client.js';

const RAIL = 'https://openmarketplaceprotocol.org/rails/simulated';
const NOWHERE = 'sha256:' + '00'.repeat(32);
const DAY = 86_400_000;

test('contracts: 8 states, 8 messages, 3 senders, each with the outcome the specification gives', async (t) => {
  let rail = 'settles';
  const rails = { [RAIL]: { id: RAIL, simulated: true, settle: async () => {
    if (rail === 'silent') throw new Error('no outcome');
    return { ok: rail === 'settles', reference: 'sim_x' };
  } } };
  const dataDir = tmpDir('ompp-transitions-');
  const nodes = await startNodes([{ name: 'alpha', rails, dataDir }]);
  t.after(nodes.stop);
  nodes.alpha.log = () => {}; // a silent rail is reported there, on purpose
  const [provider, customer, stranger] = [await person(nodes.alpha, 'provider'), await person(nodes.alpha, 'customer'), await person(nodes.alpha, 'stranger')];
  const evidence = [{ kind: 'note', title: 'x' }];
  const pub = await provider.publish({ side: 'offer', category: 'service', title: 'x', units_total: 1000, valid_until: inDays(5) });
  let seq = 0;
  let last = null;
  const form = async () => {
    const terms = termsFor({ provider: provider.did, customer: customer.did, price: 100 });
    terms.obligations[0].review_days = 0;
    const r = await customer.must('proposal.submit', { listing_id: pub.listing_id, listing_hash: pub.listing_hash, seq: ++seq, supersedes: last, terms, valid_until: inDays(2) });
    last = r.receipt.result.proposal_hash;
    const a = await provider.must('proposal.accept', { thread_id: r.receipt.result.thread_id, proposal_hash: last, terms_hash: termsHash(terms) });
    return { id: a.receipt.result.contract_id, delivery: null };
  };
  const deliver = async (c) => (c.delivery = (await provider.deliver({ contract_id: c.id, evidence })).delivery_hash);
  const accept = (c) => customer.acceptDelivery({ contract_id: c.id, delivery_hash: c.delivery });
  const reach = {
    formed: async () => {},
    delivered: deliver,
    rejected: async (c) => { await deliver(c); await customer.rejectDelivery({ contract_id: c.id, delivery_hash: c.delivery, reason: 'x' }); },
    accepted: async (c) => { await deliver(c); await accept(c); },
    settling: async (c) => { await reach.accepted(c); rail = 'silent'; await customer.settle({ contract_id: c.id }); rail = 'settles'; },
    'payment failed': async (c) => { await reach.accepted(c); rail = 'refuses'; await customer.settle({ contract_id: c.id }); rail = 'settles'; },
    complete: async (c) => { await reach.accepted(c); await customer.settle({ contract_id: c.id }); },
    cancelled: async (c) => { await deliver(c); await customer.cancel({ contract_id: c.id, reason: 'x' }); },
  };
  const states = { formed: ['open', 'pending'], delivered: ['delivered', 'pending'], rejected: ['open', 'pending'], accepted: ['accepted', 'open'], settling: ['accepted', 'settling'], 'payment failed': ['accepted', 'open'], complete: ['accepted', 'settled'], cancelled: ['void', 'void'] };

  const is = (...xs) => (s) => xs.includes(s);
  /** message -> who may send it, in which states it is recorded, what the states are afterwards */
  const rules = {
    'delivery.submit': { by: 'provider', ok: is('formed', 'rejected'), then: ['delivered', 'pending'], body: (c) => ({ contract_id: c.id, obligation: 'work', evidence }) },
    'delivery.accept': { by: 'customer', ok: is('delivered'), then: ['accepted', 'open'], body: (c) => ({ contract_id: c.id, delivery_hash: c.delivery ?? NOWHERE }) },
    'delivery.reject': { by: 'customer', ok: is('delivered'), then: ['open', 'pending'], body: (c) => ({ contract_id: c.id, delivery_hash: c.delivery ?? NOWHERE, reason: 'x' }) },
    'delivery.lapse': { by: 'provider', ok: is('delivered'), then: ['accepted', 'open'], body: (c) => ({ contract_id: c.id, delivery_hash: c.delivery ?? NOWHERE }) },
    'settlement.instruct': { by: 'customer', ok: is('accepted', 'payment failed'), then: ['accepted', 'settled'], body: (c) => ({ contract_id: c.id, obligation: 'payment', amount: eur(100) }) },
    'contract.cancel': { by: 'either', ok: is('formed', 'delivered', 'rejected'), then: ['void', 'void'], body: (c, r) => ({ contract_id: c.id, terms_hash: r.terms_hash, reason: 'x' }) },
    'contract.notice': { by: 'either', ok: () => true, then: null, body: (c) => ({ contract_id: c.id, text: 'x' }) },
    'proposal.submit': { by: 'either', ok: (s) => s !== 'cancelled', then: null, body: (c, r) => {
      const terms = structuredClone(r.terms);
      terms.obligations[0].due = { within_days: 3 };
      return { seq: 1, supersedes: null, valid_until: inDays(2), terms: { ...terms, amends: { contract_id: c.id, terms_hash: r.terms_hash } } };
    } },
  };
  let checked = 0;
  for (const state of Object.keys(reach)) {
    let c = null;
    for (const [type, rule] of Object.entries(rules)) {
      for (const [name, who] of Object.entries({ stranger, provider, customer })) {
        if (!c) {
          c = await form();
          await reach[state](c);
        }
        const before = await customer.contract({ contract_id: c.id });
        assert.deepEqual(before.obligations.map((o) => o.state), states[state], state);
        const cites = type.startsWith('delivery.') && type !== 'delivery.submit';
        const expected = name === 'stranger' ? 'forbidden'
          : cites && !c.delivery ? 'not_found'
            : rule.by !== 'either' && rule.by !== name ? 'forbidden'
              : rule.ok(state) ? 'recorded' : 'invalid_state';
        const r = await who.send(type, rule.body(c, before));
        const label = `${state} / ${type} / ${name}`;
        assert.equal(r.ok ? 'recorded' : r.error.code, expected, label);
        const after = await customer.contract({ contract_id: c.id }); // verifies
        assert.deepEqual(after.obligations.map((o) => o.state), expected === 'recorded' && rule.then ? rule.then : states[state], label);
        if (expected === 'recorded') c = null; // the next message meets a fresh contract in this state
        else assert.deepEqual(after, before, `${label}: a refusal leaves no trace`);
        checked++;
      }
    }
  }
  assert.equal(checked, 8 * 8 * 3);
  // the journal of all of it replays to the same state
  const digest = nodes.alpha.engine.digest();
  nodes.alpha.close();
  const again = OmppNode.open({ dataDir, name: 'alpha', url: nodes.alpha.url, relayIntervalMs: 0, syncIntervalMs: 0, rails });
  assert.equal(again.engine.digest(), digest);
  again.close();
});

test('proposals: 6 states, 3 messages, 3 senders, each with the outcome the specification gives', async (t) => {
  const clock = fakeClock();
  const dataDir = tmpDir('ompp-proposals-');
  const nodes = await startNodes([{ name: 'alpha', dataDir }], { clock });
  t.after(nodes.stop);
  const [author, other, stranger] = [await person(nodes.alpha, 'author', { clock }), await person(nodes.alpha, 'other', { clock }), await person(nodes.alpha, 'stranger', { clock })];
  const make = async () => {
    const pub = await other.publish({ side: 'request', category: 'service', title: 'x', units_total: 2, valid_until: inDays(500, clock()) });
    const bid = () => author.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: author.did, customer: other.did, price: 100 }), validSeconds: 3 * 86400 });
    return { ...(await bid()), bid };
  };
  const cite = (p) => ({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  const reach = {
    live: async () => {},
    superseded: (p) => p.bid(),
    withdrawn: (p) => author.withdrawProposal(cite(p)),
    declined: (p) => other.declineProposal(cite(p)),
    accepted: (p) => other.accept(cite(p)),
    expired: async () => void clock.advance(4 * DAY),
  };
  const gone = { superseded: 'proposal_stale', withdrawn: 'proposal_not_live', declined: 'proposal_not_live' };
  const expected = (type, state, who) => {
    if (who === 'stranger') return 'forbidden';
    if (gone[state]) return gone[state];
    if (state === 'accepted') return type === 'proposal.accept' ? 'already_accepted' : 'proposal_not_live';
    if (who !== (type === 'proposal.withdraw' ? 'author' : 'other')) return 'forbidden';
    return state === 'expired' && type === 'proposal.accept' ? 'proposal_expired' : 'recorded'; // tidying up an expired one is allowed
  };
  let checked = 0;
  for (const state of Object.keys(reach)) {
    for (const type of ['proposal.accept', 'proposal.withdraw', 'proposal.decline']) {
      for (const [name, who] of Object.entries({ stranger, author, other })) {
        const p = await make();
        const terms_hash = termsHash((await other.thread({ thread_id: p.thread_id })).proposals[0].envelope.body.terms);
        await reach[state](p);
        const before = nodes.alpha.engine.digest();
        const r = await who.send(type, { ...cite(p), ...(type === 'proposal.accept' ? { terms_hash } : {}) });
        assert.equal(r.ok ? 'recorded' : r.error.code, expected(type, state, name), `${state} / ${type} / ${name}`);
        if (!r.ok) assert.equal(nodes.alpha.engine.digest(), before, `${state} / ${type} / ${name}: a refusal leaves no trace`);
        checked++;
      }
    }
  }
  assert.equal(checked, 6 * 3 * 3);
  const digest = nodes.alpha.engine.digest();
  nodes.alpha.close();
  const again = OmppNode.open({ dataDir, name: 'alpha', url: nodes.alpha.url, clock, relayIntervalMs: 0, syncIntervalMs: 0 });
  assert.equal(again.engine.digest(), digest);
  again.close();
});
