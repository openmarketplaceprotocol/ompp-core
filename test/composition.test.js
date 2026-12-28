// What an agent that settles for somebody needs: the scope and the budget.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, agentFor, termsFor, eur, inDays, rejects, ob } from './helpers.js';
import { verifyContract } from '../src/sdk/client.js';


test('settlement by an agent needs both the scope and the budget', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }]);
  t.after(nodes.stop);
  const hanna = await person(nodes.alpha, 'hanna');
  const sven = await person(nodes.alpha, 'sven');
  const pub = await sven.publish({ side: 'offer', category: 'goods', title: 'Paint', units_total: 5, valid_until: inDays(5), price: { ...eur(4000), kind: 'fixed' } });
  const limits = { currency: 'EUR', max_per_contract_minor: 5000, max_total_minor: 5000 };
  const usage = async (agent) => (await agent.query('mandate.usage')).committed_minor;
  // one delivery, then one payment of 40 €, unless other obligations are given; ordered, and delivered by Sven
  const order = async (who, obligations) => {
    const p = await who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: sven.did, customer: hanna.did, price: 4000, extra: obligations ? { obligations } : {} }) });
    const id = (await sven.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash })).contract_id;
    const d = await sven.deliver({ contract_id: id, evidence: [{ kind: 'tracking', title: 'Parcel', text: 'SYNTHETIC-TRACKING-1' }] });
    return { id, delivery_hash: d.delivery_hash };
  };

  // contract 1 was ordered by Hanna herself
  const c1 = await order(hanna);
  const reviewer = agentFor(hanna, { scopes: ['read', 'delivery:review'], limits });
  await reviewer.acceptDelivery({ contract_id: c1.id, delivery_hash: c1.delivery_hash });
  await rejects(reviewer.settle({ contract_id: c1.id }), 'scope_missing');
  await rejects(agentFor(hanna, { scopes: ['read', 'settlement:instruct'] }).settle({ contract_id: c1.id }), 'budget_exceeded');
  const short = await rejects(agentFor(hanna, { scopes: ['read', 'settlement:instruct'], limits: { ...limits, max_per_contract_minor: 3999 } }).settle({ contract_id: c1.id }), 'budget_exceeded');
  assert.deepEqual([short.details.limit, short.details.amount_minor], ['per_contract', 4000]);
  const payer = agentFor(hanna, { scopes: ['read', 'settlement:instruct', 'delivery:review'], limits });
  await payer.settle({ contract_id: c1.id });
  const paid = await hanna.contract({ contract_id: c1.id });
  assert.deepEqual([paid.status, ob(paid, 'payment').state, ob(paid, 'payment').instruction.from, ob(paid, 'payment').settlement.simulated], ['complete', 'settled', payer.did, true]);
  // the released amount counts against the paying agent's total: a second 40 € does not fit into 50 €
  const c2 = await order(hanna);
  await payer.acceptDelivery({ contract_id: c2.id, delivery_hash: c2.delivery_hash });
  const e = await rejects(payer.settle({ contract_id: c2.id }), 'budget_exceeded');
  assert.deepEqual([e.details.limit, e.details.committed_minor], ['total', 4000]);

  // a contract the agent itself committed to is counted once, not twice
  const buyer = agentFor(hanna, { limits });
  const c3 = await order(buyer);
  await buyer.acceptDelivery({ contract_id: c3.id, delivery_hash: c3.delivery_hash });
  await buyer.settle({ contract_id: c3.id });
  assert.equal(await usage(buyer), 4000);

  // Instalments are instructed one by one, and each instruction is held against the limits together with
  // what the agent has released on that contract before: 30 € fits into 50 €, 30 € and 30 € do not.
  const pay = (id, amount_minor) => ({ id, kind: 'pay', debtor: 'customer', amount_minor, after: ['work'] });
  const c4 = await order(hanna, [{ id: 'work', kind: 'deliver', debtor: 'provider', what: 'Paint' }, pay('first', 3000), pay('second', 3000)]);
  await hanna.acceptDelivery({ contract_id: c4.id, delivery_hash: c4.delivery_hash });
  const teller = agentFor(hanna, { scopes: ['read', 'settlement:instruct'], limits });
  await teller.settle({ contract_id: c4.id, obligation: 'first' });
  const beyond = await rejects(teller.settle({ contract_id: c4.id, obligation: 'second' }), 'budget_exceeded');
  assert.deepEqual([beyond.details.limit, beyond.details.max_minor, beyond.details.amount_minor], ['per_contract', 5000, 6000]);
  // Hanna pays the rest herself; what she releases does not count against her agent
  await hanna.settle({ contract_id: c4.id, obligation: 'second' });
  const c = await hanna.contract({ contract_id: c4.id });
  assert.deepEqual([c.status, ob(c, 'first').instruction.from, ob(c, 'second').instruction.from, await usage(teller)], ['complete', teller.did, hanna.did, 3000]);
  assert.deepEqual(verifyContract(c), []);
});
