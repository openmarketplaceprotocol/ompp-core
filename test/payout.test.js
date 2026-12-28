// AT-22 (use cases U37, U38): the contract is denominated in one currency; where and in what a
// party is paid out is agreed in the terms, checked against what the rail of the host can do
// before anything binds, and evidenced by the provider's own receipt (spec §9.6).
// The provider here is a mock. Nothing is paid.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, agentFor, inDays, rejects, fakeClock, tmpDir, ob } from './helpers.js';
import { Key, simpleTerms, verifyContract, receiptProblems, mandateId } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';
import { signObject } from '../src/core/envelope.js';
import { mockPsp, RAILS } from '../src/node/rails.js';

const MOCK = 'https://openmarketplaceprotocol.org/rails/mock-psp';
const SIM = 'https://openmarketplaceprotocol.org/rails/simulated';
const USDC = 'eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'; // a CAIP-19 name; nothing is done with it
const US = { country: 'US', asset: 'iso4217:USD' };
const DE = { country: 'DE', asset: 'iso4217:EUR' };
const note = [{ kind: 'note', title: 'x' }];
const cite = (p) => ({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
const terms = (maker, owner, amount_minor, extra = {}) => simpleTerms({ provider: maker.did, customer: owner.did, title: 'Work', amount_minor, rail: MOCK, extra: { payout: { provider: US }, ...extra } });
const request = (who) => who.publish({ side: 'request', category: 'service', title: 'x', units_total: 5, valid_until: inDays(9, who.clock()) });

async function world(t, spec = {}, options = {}) {
  const nodes = await startNodes([{ name: 'alpha', ...spec }], options);
  t.after(nodes.stop);
  const logged = [];
  nodes.alpha.log = (...x) => logged.push(x.join(' '));
  const [owner, maker] = [await person(nodes.alpha, 'owner', options), await person(nodes.alpha, 'maker', options)];
  const pub = await request(owner);
  const propose = (t2) => maker.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: t2 });
  /** A contract whose one payment is open. */
  const payable = async (amount_minor = 100000, extra) => {
    const { contract_id } = await owner.accept(cite(await propose(terms(maker, owner, amount_minor, extra))));
    const d = await maker.deliver({ contract_id, evidence: note });
    await owner.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
    return contract_id;
  };
  const payment = async (contract_id, id = 'payment') => ob(await owner.contract({ contract_id }), id);
  return { alpha: nodes.alpha, owner, maker, pub, propose, payable, payment, logged };
}
const settled = async (alpha, check) => { for (let i = 0; i < 400 && !(await check()); i++) await new Promise((r) => setTimeout(r, 5)); };

test('AT-22: priced in EUR, paid out in USD in another country, by a mock provider: agreed in the terms, checked before anything binds, evidenced by the mock\'s receipt', async (t) => {
  const { alpha, owner, maker, pub, propose } = await world(t);

  // what the rail of this node can do is in its descriptor: a mock, and it says so
  const [can, none] = [(await owner.describe()).rail_capabilities, (await owner.describe()).rail_capabilities.filter((x) => !x.simulated)];
  assert.deepEqual([can.map((x) => [x.rail, x.simulated, x.operator_country, x.denominations]), none], [[[MOCK, true, 'DE', ['EUR', 'USD']]], []]);
  assert.deepEqual(can[0].corridors.find((x) => x.country === 'US'), { country: 'US', assets: ['iso4217:USD'] });

  // ── before anything binds: what the rail cannot do is not recorded ──
  const seq = alpha.journal.seq;
  const refused = async (change) => { const e = await rejects(propose(change(terms(maker, owner, 100000))), 'unsupported_payout'); return [e.http, e.message, e.details]; };
  assert.match((await refused((x) => ({ ...x, payout: { provider: { country: 'AU', asset: 'iso4217:AUD' } } })))[1], /does not pay out iso4217:AUD in AU/);
  assert.deepEqual((await refused((x) => ({ ...x, payout: { provider: { country: 'US', asset: 'iso4217:EUR' } } })))[2], { side: 'provider', country: 'US', asset: 'iso4217:EUR', assets_there: ['iso4217:USD'] });
  assert.match((await refused((x) => ({ ...x, payout: { provider: { country: 'US', asset: USDC } } })))[1], /does not pay out eip155:1/);
  assert.deepEqual((await refused((x) => ({ ...x, currency: 'CHF' }))).slice(0, 3).map((v, i) => (i === 2 ? v : i === 0 ? v : /does not charge in CHF/.test(v))), [422, true, { denominations: ['EUR', 'USD'] }]);
  assert.match((await refused((x) => ({ ...x, payout: undefined })))[1], /terms\.payout\.provider has to say/);
  assert.match((await refused((x) => ({ ...x, payout: { customer: DE } })))[1], /terms\.payout\.provider has to say/);
  assert.match((await refused((x) => ({ ...x, rail: SIM })))[1], /pays out only in the currency of the contract/);
  for (const asset of ['USD', 'iso4217:usd', 'btc', 'eip155:1']) await rejects(propose({ ...terms(maker, owner, 1), payout: { provider: { country: 'US', asset } } }), 'schema_invalid');
  await rejects(propose({ ...terms(maker, owner, 1), payout: { provider: { country: 'USA', asset: 'iso4217:USD' } } }), 'schema_invalid');
  assert.equal(alpha.journal.seq, seq, 'none of them left a trace');

  // ── both sign the terms, and with them where the maker is paid out. The owner's agent has limits in EUR ──
  const p = await propose(terms(maker, owner, 100000));
  const agent = agentFor(owner, { limits: { currency: 'EUR', max_per_contract_minor: 100000, max_total_minor: 100000 } });
  const { contract_id } = await agent.accept(cite(p));
  const d = await maker.deliver({ contract_id, evidence: note });
  await agent.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
  await agent.settle({ contract_id });
  const c = await maker.contract({ contract_id });
  const st = ob(c, 'payment').settlement;
  const r = st.provider_receipt;

  // the price is what it was: 1,000.00 EUR owed, 1,000.00 EUR charged, and that is what the mandate counts
  assert.deepEqual([c.totals, st.amount, r.charged, st.status, st.simulated], [{ currency: 'EUR', customer_owes_minor: 100000, provider_owes_minor: 0 }, { currency: 'EUR', amount_minor: 100000 }, { currency: 'EUR', amount_minor: 100000 }, 'settled', true]);
  assert.equal((await owner.query('mandate.usage', { mandate_id: mandateId(agent.mandate) })).committed_minor, 100000);
  // the payout is something else: 1,100.00 USD at 11/10, less 1 % fee, in the US, to the maker, as the provider says
  assert.deepEqual([r.payout, r.fx.num, r.fx.den, r.fees, r.payee, r.provider, r.simulated, r.instruction], [{ ...US, amount_minor: 108900 }, 11, 10, [{ kind: 'transfer', amount_minor: 1100 }], maker.did, can[0].provider, true, st.instruction]);
  assert.match(r.fx.source, /invented numbers, not market data/);
  assert.equal(r.fx.quoted_at, ob(c, 'payment').instruction ? r.fx.quoted_at : null);
  assert.deepEqual([verifyContract(c), receiptProblems(r, { provider: can[0].provider, rail: MOCK, instruction: st.instruction, amount: st.amount, payee: maker.did, payout: US })], [[], []]);

  // ── a host that shows something else is contradicted by the record itself ──
  const provider = new Key((await import('node:crypto')).createHash('sha256').update('ompp-mock-provider').digest()); // the mock's key is public on purpose
  const finds = (change, pattern, resign = provider) => {
    const x = structuredClone(c);
    const s = ob(x, 'payment').settlement;
    change(s.provider_receipt, s);
    if (resign && s.provider_receipt) s.provider_receipt = signObject(s.provider_receipt, resign);
    ob(x, 'payment').settlement = signObject(s, alpha.key);
    assert.ok(verifyContract(x).some((m) => pattern.test(m)), `${pattern} in ${JSON.stringify(verifyContract(x))}`);
    return x;
  };
  finds((_, s) => delete s.provider_receipt, /not a receipt signed by the provider/);
  finds((x) => (x.payout.amount_minor += 1), /not a receipt signed by the provider/, null); // changed after the provider signed
  finds((x) => (x.payout.amount_minor += 1), /not the amount charged, converted at the stated rate/);
  finds((x) => (x.fx.num = 12), /not the amount charged, converted/);
  finds((x) => x.fees.push({ kind: 'extra', amount_minor: 5 }), /not the amount charged, converted/);
  finds((x) => delete x.fx, /states no rate for the conversion/);
  finds((x) => (x.payee = owner.did), /names another payee/);
  finds((x) => (x.payout.country = 'GB'), /somewhere else, or something else/);
  finds((x) => (x.payout.asset = 'iso4217:GBP'), /somewhere else, or something else/);
  finds((x) => delete x.payout, /somewhere else, or something else/);
  finds((x) => (x.charged.amount_minor = 99999), /another amount than was instructed/);
  finds((x) => (x.instruction = 'sha256:' + '00'.repeat(32)), /about another instruction/);
  finds((x) => (x.status = 'failed'), /a payout for a payment that failed/);
  finds((x) => (x.reference = 'mock_other'), /says something else than the receipt/);
  finds((x) => (x.simulated = false), /says something else than the receipt/);
  assert.deepEqual(verifyContract(finds((x) => (x.charged = null), /malformed/)).length, 1);
  // signed by somebody who is not the provider of the rail: consistent in itself, so only the host's descriptor tells
  const stranger = Key.generate();
  const forged = structuredClone(c);
  const fs = ob(forged, 'payment').settlement;
  fs.provider_receipt = signObject({ ...fs.provider_receipt, provider: stranger.did }, stranger);
  ob(forged, 'payment').settlement = signObject(fs, alpha.key);
  assert.deepEqual(verifyContract(forged), []);
  const reader = await person(alpha, 'reader');
  reader.query = async () => forged;
  assert.match((await rejects(reader.contract({ contract_id }), 'bad_contract')).message, /another key than the one the host names for the rail/);
  assert.equal(pub.revision, 1);
});

test('AT-22: a report that is not the provider\'s word on this payment becomes no record: forged, replayed, twice, to somebody else, miscounted', async (t) => {
  const provider = Key.generate();
  const honest = mockPsp({ key: provider });
  let mode = 'honest';
  let kept = null;
  const resign = (r, change, key = provider) => { const x = structuredClone(r); change(x); return signObject(x, key); };
  const psp = { ...honest, async settle(what) {
    const { receipt: r } = await honest.settle(what);
    const other = {
      honest: () => r,
      forged: () => resign(r, () => {}, Key.generate()),
      'another provider': () => { const k = Key.generate(); return resign(r, (x) => (x.provider = k.did), k); },
      replayed: () => kept,
      'wrong payee': () => resign(r, (x) => (x.payee = what.payer)),
      'wrong place': () => resign(r, (x) => (x.payout.country = 'GB')),
      miscounted: () => resign(r, (x) => (x.payout.amount_minor += 1)),
      'not simulated': () => resign(r, (x) => (x.simulated = false)),
      'same reference': () => resign(r, (x) => (x.reference = kept.reference)),
      nothing: () => undefined,
      'no receipt': () => ({ ...r, sig: undefined }),
      'failed with a payout': () => resign(r, (x) => (x.status = 'failed')),
    }[mode]();
    return { receipt: other };
  } };
  const { alpha, owner, payable, payment, logged } = await world(t, { rails: { ...RAILS, [MOCK]: psp } });

  // one honest payment first; its receipt is what a cheat would use again
  const first = await payable();
  await owner.settle({ contract_id: first });
  kept = (await payment(first)).settlement.provider_receipt;
  assert.equal(kept.status, 'paid');

  const expected = {
    forged: /not a receipt signed by the provider/, 'another provider': /another key than the provider of the rail/, replayed: /about another instruction/, 'wrong payee': /names another payee/,
    'wrong place': /somewhere else, or something else/, miscounted: /not the amount charged/, 'not simulated': /whether it is simulated/, 'same reference': /settled another payment already/,
    nothing: /not the form of a provider receipt/, 'no receipt': /not the form of a provider receipt/, 'failed with a payout': /a payout for a payment that failed/,
  };
  const contract_id = await payable();
  mode = 'forged';
  await owner.settle({ contract_id }); // the instruction is recorded; what comes back for it is a forgery
  for (const [kind, why] of Object.entries(expected)) {
    mode = kind;
    logged.length = 0;
    const seq = alpha.journal.seq;
    alpha.start(); // as after a restart: every payment that is settling is asked for again
    await settled(alpha, () => logged.length > 0);
    const o = await payment(contract_id);
    assert.deepEqual([o.state, o.settlement, alpha.journal.seq], ['settling', null, seq], kind);
    assert.match(logged.join(), why, kind);
    assert.match(logged.join(), /stays settling/, kind);
  }
  await rejects(owner.settle({ contract_id }), 'no_open_obligation'); // and no second instruction while the first is unanswered

  // the provider's own word, at last: one record, and the money is counted once
  mode = 'honest';
  alpha.start();
  await settled(alpha, async () => (await payment(contract_id)).state === 'settled');
  const c = await owner.contract({ contract_id });
  assert.deepEqual([verifyContract(c), c.status, ob(c, 'payment').attempts, ob(c, 'payment').settlement.provider_receipt.payout.amount_minor], [[], 'complete', 1, 108900]);
  await rejects(owner.settle({ contract_id }), 'no_open_obligation');
});

test('AT-22: a payout the provider refuses fails in the open; money back goes where the other side agreed; what was agreed stays', async (t) => {
  const clock = fakeClock();
  const dataDir = tmpDir('ompp-payout-');
  const scarce = mockPsp({ rates: { 'EUR>iso4217:GBP': [17, 20] }, corridors: [{ country: 'US', assets: ['iso4217:USD'] }, { country: 'GB', assets: ['iso4217:GBP'] }, { country: 'DE', assets: ['iso4217:EUR'] }, { country: 'CH', assets: ['iso4217:CHF', USDC] }] });
  const { alpha, owner, maker, propose, payable, payment } = await world(t, { dataDir, rails: { ...RAILS, [MOCK]: scarce } }, { clock });

  // the provider has no rate for USD today: it says "failed", nothing is paid, and the payment can be instructed again
  const stuck = await payable();
  await owner.settle({ contract_id: stuck });
  const o = await payment(stuck);
  assert.deepEqual([o.state, o.settlement_failures, o.last_failure.settlement.status, o.last_failure.settlement.provider_receipt.status, o.last_failure.settlement.provider_receipt.payout], ['open', 1, 'failed', 'failed', undefined]);
  assert.match(o.last_failure.settlement.provider_receipt.reason, /no rate for this conversion/);
  assert.deepEqual(verifyContract(await owner.contract({ contract_id: stuck })), []);

  // paid out in GBP; later a part goes back to the owner, in the owner's country and currency: nothing is converted
  const both = { payout: { provider: { country: 'GB', asset: 'iso4217:GBP' }, customer: DE } };
  const contract_id = await payable(100000, both);
  await owner.settle({ contract_id });
  const back = await maker.amend({ contract_id, change: (x) => void x.obligations.push({ id: 'refund', kind: 'pay', debtor: 'provider', amount_minor: 30000, what: 'Refund' }) });
  await owner.acceptAmendment({ contract_id, proposal_hash: back.proposal_hash });
  await maker.settle({ contract_id });
  const c = await owner.contract({ contract_id });
  const [paid, refund] = [ob(c, 'payment').settlement.provider_receipt, ob(c, 'refund').settlement.provider_receipt];
  assert.deepEqual([paid.payout, paid.fx.num, refund.payout, refund.fx, refund.fees, refund.payee], [{ country: 'GB', asset: 'iso4217:GBP', amount_minor: 84150 }, 17, { ...DE, amount_minor: 29700 }, undefined, [{ kind: 'transfer', amount_minor: 300 }], owner.did]);
  assert.deepEqual([verifyContract(c), c.totals], [[], { currency: 'EUR', customer_owes_minor: 100000, provider_owes_minor: 30000 }]);
  // a receipt that converts where nothing is to be converted is not believed
  const lied = structuredClone(c);
  const s = ob(lied, 'refund').settlement;
  s.provider_receipt = signObject({ ...s.provider_receipt, fx: { num: 1, den: 1, source: 'x', quoted_at: s.at } }, new Key((await import('node:crypto')).createHash('sha256').update('ompp-mock-provider').digest()));
  ob(lied, 'refund').settlement = signObject(s, alpha.key);
  assert.match(verifyContract(lied)[0], /converts where nothing is to be converted/);

  // where a party is paid out is agreed once: an amendment can add it for the side that had none, and change nothing
  const plain = await payable(5000);
  const amend = (change) => maker.amend({ contract_id: plain, change });
  assert.match((await rejects(amend((x) => void (x.payout = { provider: { country: 'GB', asset: 'iso4217:GBP' } })), 'terms_invalid')).message, /cannot be changed by an amendment/);
  await rejects(amend((x) => void delete x.payout), 'unsupported_payout'); // the rail still has to know where the maker is paid
  const two = await payable(5000, both);
  assert.match((await rejects(maker.amend({ contract_id: two, change: (x) => void delete x.payout.customer }), 'terms_invalid')).message, /the customer is paid out cannot be changed/);
  const refundOnly = (x) => void x.obligations.push({ id: 'refund', kind: 'pay', debtor: 'provider', amount_minor: 100 });
  assert.match((await rejects(amend(refundOnly), 'unsupported_payout')).message, /terms\.payout\.customer has to say/);
  const added = await amend((x) => { refundOnly(x); x.payout = { ...x.payout, customer: DE }; });
  await owner.acceptAmendment({ contract_id: plain, proposal_hash: added.proposal_hash });
  assert.deepEqual((await owner.contract({ contract_id: plain })).terms.payout, { provider: US, customer: DE });

  // cancelled before anything was paid: no instruction, no receipt, nothing to pay back
  const p = await propose(terms(maker, owner, 100, { cancellation: { by: 'either' } }));
  const gone = (await owner.accept(cite(p))).contract_id;
  await owner.cancel({ contract_id: gone, reason: 'x' });
  await rejects(owner.settle({ contract_id: gone }), 'no_open_obligation');
  assert.deepEqual((await owner.contract({ contract_id: gone })).obligations.map((x) => [x.state, x.settlement]), [['void', null], ['void', null]]);

  // an asset that is no state currency has a name of its own (CAIP-19). This operator's mock lists one; the default does not
  const stable = await propose(terms(maker, owner, 100, { payout: { provider: { country: 'CH', asset: USDC } } }));
  assert.equal(stable.envelope.body.terms.payout.provider.asset, USDC);
  // what the rail could do when the proposal was made does not bind the host later: it is checked again before the contract forms
  scarce.capabilities.corridors.pop();
  assert.equal((await rejects(owner.accept(cite(stable)), 'unsupported_payout')).details.country, 'CH');

  // all of it is in the journal: after a restart the same state, with the receipts
  const digest = alpha.engine.digest();
  alpha.close();
  const again = OmppNode.open({ dataDir, name: 'alpha', url: alpha.url, clock, rails: { ...RAILS, [MOCK]: scarce }, relayIntervalMs: 0, syncIntervalMs: 0 });
  assert.equal(again.engine.digest(), digest);
  again.close();
});
