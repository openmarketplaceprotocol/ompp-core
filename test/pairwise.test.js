// Release gate 2: breadth. Every pair of values of any two dimensions occurs in at least one
// scenario that runs from the first contact to its end. The set is generated, not picked by
// hand; what combinations of three or more do is not claimed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, agentFor, inDays, rejects, fakeClock, eur } from './helpers.js';
import { verifyContract } from '../src/sdk/client.js';

const RAIL = 'https://openmarketplaceprotocol.org/rails/simulated';
const DIMENSIONS = {
  starts: ['buyer', 'seller'], // who publishes
  buyerActs: ['in person', 'through an agent'],
  sellerActs: ['in person', 'through an agent'],
  what: ['goods', 'service', 'both'],
  meets: ['open listing', 'named invitation', 'invited tender', 'after an inquiry'],
  agrees: ['as offered', 'countered', 'declined first', 'expired first'],
  where: ['one node', 'peered nodes', 'nodes that do not know each other'],
  goes: ['smoothly', 'delivery rejected once', 'silence, then lapse', 'cancelled', 'changed by amendment', 'mandate revoked midway', 'messages sent twice'],
};

/** Greedy pairwise cover, the same every time: each scenario takes the values that cover most of what is left. */
function pairwise(dims) {
  const names = Object.keys(dims);
  const key = (a, x, b, y) => (a < b ? `${a}=${x}|${b}=${y}` : `${b}=${y}|${a}=${x}`);
  const left = new Set();
  names.forEach((a, i) => names.slice(i + 1).forEach((b) => dims[a].forEach((x) => dims[b].forEach((y) => left.add(key(a, x, b, y))))));
  const all = left.size;
  const rows = [];
  while (left.size) {
    const [p, q] = [...left][0].split('|').map((s) => s.split(/=(.*)/s));
    const row = { [p[0]]: p[1], [q[0]]: q[1] };
    for (const n of names) {
      if (row[n] !== undefined) continue;
      const gain = (v) => Object.entries(row).filter(([m, w]) => left.has(key(n, v, m, w))).length;
      row[n] = dims[n].reduce((best, v) => (gain(v) > gain(best) ? v : best));
    }
    // There is nothing to revoke where nobody acts through an agent. Such a scenario gets one,
    // on a side the pair at hand does not fix; the pairs it then misses are covered by others.
    if (row.goes === 'mandate revoked midway' && ![row.buyerActs, row.sellerActs].includes('through an agent')) {
      const side = ['sellerActs', 'buyerActs'].find((n) => n !== p[0] && n !== q[0]);
      if (p[0] === 'buyerActs' && q[0] === 'sellerActs') row.goes = 'smoothly';
      else row[side] = 'through an agent';
    }
    names.forEach((a, i) => names.slice(i + 1).forEach((b) => left.delete(key(a, row[a], b, row[b]))));
    rows.push(row);
  }
  return { rows, pairs: all };
}

const deliver = (id, what, extra) => ({ id, kind: 'deliver', debtor: 'provider', what, ...extra });
const pay = (id, amount_minor, after) => ({ id, kind: 'pay', debtor: 'customer', amount_minor, after: [after] });
const WHAT = {
  goods: (x) => [deliver('goods', 'Window', x), pay('goods-price', 40000, 'goods')],
  service: (x) => [deliver('work', 'Installation', x), pay('work-price', 60000, 'work')],
  both: (x) => [deliver('goods', 'Window', x), pay('goods-price', 40000, 'goods'), deliver('work', 'Installation', { ...x, after: ['goods'] }), pay('work-price', 60000, 'work')],
};
const evidence = [{ kind: 'note', title: 'x' }];

async function run(s, t) {
  const clock = fakeClock();
  const peers = s.where === 'peered nodes' ? undefined : [];
  const nodes = await startNodes([{ name: 'alpha', peers }, { name: 'beta', peers }], { clock, pinPeers: s.where === 'peered nodes' });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const away = s.where === 'one node' ? alpha : beta;
  const [ownerHome, guestHome] = [alpha, away];
  const owner = await person(ownerHome, 'owner', { clock });
  const guest = await person(guestHome, 'guest', { clock });
  const rival = await person(guestHome, 'rival', { clock });
  const limits = { currency: 'EUR', max_per_contract_minor: 200000, max_total_minor: 200000 };
  const ownerSide = s.starts === 'buyer' ? 'buyerActs' : 'sellerActs';
  const guestSide = s.starts === 'buyer' ? 'sellerActs' : 'buyerActs';
  const acting = (p, how) => (how === 'in person' ? p : agentFor(p, { limits }));
  let [O, G] = [acting(owner, s[ownerSide]), acting(guest, s[guestSide])];
  const to = alpha.did;
  if (s.where === 'nodes that do not know each other') for (const g of [G, guest, rival]) await g.addHost(alpha.url, alpha.did);

  // ── they meet ──
  const listing = { side: s.starts === 'buyer' ? 'request' : 'offer', category: s.what === 'goods' ? 'goods.windows' : 'service.building', title: `Window, ${s.what}`, units_total: 1, valid_until: inDays(60, clock()), price: { ...eur(100000), kind: 'asking' } };
  if (s.meets === 'after an inquiry') {
    await (s.where === 'one node' ? O : (await O.addHost(away.url), O)).inquire({ to: away.did, recipient: guest.did, text: 'Would this interest you?' });
    assert.equal((await G.inquiries({ to: away.did }))[0].with, owner.did);
  }
  const addressedTo = { 'named invitation': [guest.did], 'invited tender': [guest.did, rival.did] }[s.meets];
  const pub = await O.publish(listing, { addressedTo });
  if (s.where === 'peered nodes') await beta.syncPeers();
  const finds = async (who) => {
    if (addressedTo) return (await who.addressedListings()).items.some((i) => i.summary.listing_id === pub.listing_id);
    if (s.where !== 'nodes that do not know each other') return (await who.search()).items.some((i) => i.summary.listing_id === pub.listing_id);
    return (await (await fetch(`${alpha.url}/ompp/v0/listings/${pub.listing_id}`)).json()).record.listing_id === pub.listing_id;
  };
  assert.equal(await finds(G), true);
  assert.equal(await finds(rival), s.meets !== 'named invitation');

  // ── they agree ──
  const parties = s.starts === 'buyer' ? { provider: guest.did, customer: owner.did } : { provider: owner.did, customer: guest.did };
  const x = s.goes === 'silence, then lapse' ? { review_days: 7 } : {};
  const terms = (title) => ({ ...parties, title, units: 1, currency: 'EUR', rail: RAIL, obligations: WHAT[s.what](x), cancellation: { by: 'either' } });
  const offer = (title, validSeconds) => G.propose({ to, listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: terms(title), validSeconds });
  let p = await offer('first offer', 3600);
  const cite = () => ({ to, thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  let acceptor = O;
  if (s.agrees === 'countered') {
    p = await O.propose({ to, listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: p.thread_id, terms: terms('counter-offer') });
    acceptor = G;
  } else if (s.agrees !== 'as offered') {
    if (s.agrees === 'declined first') await O.declineProposal({ ...cite(), reason: 'too late' });
    else clock.advance(2 * 3600_000);
    await rejects(O.accept(cite()), s.agrees === 'declined first' ? 'proposal_not_live' : 'proposal_expired');
    p = await offer('second offer', 86400);
  }
  if (s.meets === 'invited tender') {
    const losing = await rival.propose({ to, listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: { ...terms('rival offer'), ...(s.starts === 'buyer' ? { provider: rival.did } : { customer: rival.did }) } });
    s.losing = losing;
  }
  const { contract_id } = await acceptor.accept(cite());
  if (s.losing) await rejects(O.accept({ to, thread_id: s.losing.thread_id, proposal_hash: s.losing.proposal_hash }), 'listing_closed');

  // ── it goes on ──
  const at = { to, contract_id };
  const seller = () => (s.starts === 'buyer' ? G : O);
  const buyer = () => (s.starts === 'buyer' ? O : G);
  if (s.goes === 'cancelled') {
    await seller().cancel({ ...at, reason: 'no capacity' });
    await rejects(seller().deliver({ ...at, obligation: WHAT[s.what]({})[0].id, evidence }), 'invalid_state');
  } else {
    if (s.goes === 'changed by amendment') {
      const a = await seller().amend({ ...at, change: (z) => void z.obligations.push(deliver('extra', 'Sill'), pay('extra-price', 5000, 'extra')) });
      await buyer().acceptAmendment({ ...at, proposal_hash: a.proposal_hash });
    }
    if (s.goes === 'mandate revoked midway') {
      assert.ok(O.mandate || G.mandate, 'somebody has a mandate to revoke');
      for (const [agent, principal] of [[O, owner], [G, guest]]) {
        if (!agent.mandate) continue;
        await principal.revokeMandate({ to, mandate: agent.mandate });
        await rejects(agent.notify({ ...at, text: 'x' }), 'mandate_revoked');
      }
      [O, G] = [owner, guest]; // the principals take over; the contract stands
    }
    for (let left = 10; ; left--) {
      assert.ok(left > 0, 'the contract does not come to an end');
      const c = await buyer().contract(at);
      if (c.status === 'complete') break;
      const o = c.obligations.find((y) => y.state === 'open' || y.state === 'delivered');
      if (o.kind === 'pay') {
        const r = await buyer().settle({ ...at, obligation: o.id });
        if (s.goes === 'messages sent twice') assert.deepEqual((await buyer().post(r.envelope, { url: buyer().routes.get(to) ?? buyer().home })).receipt, r.receipt, 'the same receipt, and nothing is paid twice');
        continue;
      }
      const d = await seller().deliver({ ...at, obligation: o.id, evidence });
      if (s.goes === 'messages sent twice') {
        const again = await seller().post(d.envelope, { url: seller().routes.get(to) ?? seller().home });
        assert.deepEqual(again.receipt, d.receipt, 'the same receipt, and nothing happens twice');
      }
      if (s.goes === 'delivery rejected once' && !o.deliveries.length) await buyer().rejectDelivery({ ...at, delivery_hash: d.delivery_hash, reason: 'scratched' });
      else if (s.goes === 'silence, then lapse') {
        await rejects(seller().lapse({ ...at, delivery_hash: d.delivery_hash }), 'invalid_state');
        clock.advance(7 * 86_400_000);
        await seller().lapse({ ...at, delivery_hash: d.delivery_hash });
      } else await buyer().acceptDelivery({ ...at, delivery_hash: d.delivery_hash });
    }
  }

  // ── what must hold in every one of them ──
  for (const who of [O, G]) {
    const c = await who.contract(at);
    assert.deepEqual(verifyContract(c), []);
    assert.equal(c.status, s.goes === 'cancelled' ? 'cancelled' : 'complete');
    const paid = c.obligations.filter((o) => o.settlement);
    assert.equal(paid.length, s.goes === 'cancelled' ? 0 : c.obligations.filter((o) => o.kind === 'pay').length);
    assert.ok(paid.every((o) => o.settlement.simulated && o.attempts === 1));
    if (s.goes === 'messages sent twice') assert.ok(c.obligations.every((o) => o.deliveries.length <= 1));
  }
  await rejects(rival.contract(at), 'forbidden');
  assert.equal(alpha.engine.state.listings.get(pub.listing_id).units_contracted, s.goes === 'cancelled' ? 0 : 1);
  nodes.stop();
}

const { rows, pairs } = pairwise(DIMENSIONS);

test('the scenarios cover every pair of values', () => {
  const seen = new Set();
  const names = Object.keys(DIMENSIONS);
  for (const r of rows) names.forEach((a, i) => names.slice(i + 1).forEach((b) => seen.add(`${a}=${r[a]}|${b}=${r[b]}`)));
  assert.equal(seen.size, pairs);
  assert.ok(rows.length < 60, `${rows.length} scenarios`);
});

test(`pairwise: ${rows.length} scenarios for ${pairs} pairs, each from first contact to its end`, async (t) => {
  for (const s of rows) {
    const label = Object.values(s).join(' · ');
    await run(s, t).catch((e) => { throw new Error(`${label}\n${e.stack}`); });
  }
  t.diagnostic(`${rows.length} scenarios, ${pairs} pairs`);
});
