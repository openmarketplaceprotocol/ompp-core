// Addressed listings (spec §7.7): direct commissions and invited tenders.
// Acceptance test AT-18 of the requirements this was built to.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startNodes, person, agentFor, termsFor, eur, inDays, rejects, tmpDir } from './helpers.js';
import { OmppNode } from '../src/node/node.js';

const MARK = 'SYNTHETIC-ADDRESSED-MARKER';
const request = (over = {}) => ({ side: 'request', category: 'service.planning', title: `${MARK} attic conversion`, units_total: 1, valid_until: inDays(20), price: { ...eur(900000), kind: 'ceiling' }, ...over });

test('AT-18: a direct commission across two marketplaces, invisible to everybody else', async (t) => {
  const { alpha, beta, stop } = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { pinPeers: true });
  t.after(stop);
  const owner = await person(alpha, 'owner');
  const architect = await person(beta, 'architect'); // uses another marketplace
  const outsider = await person(alpha, 'outsider');
  const pub = await owner.publish(request(), { private: { details: 'plans and address' }, addressedTo: [architect.did] });

  // ── nothing public shows it, on the host or on a peer ──
  await alpha.syncPeers();
  await beta.syncPeers();
  for (const n of [alpha, beta]) {
    for (const path of ['/ompp/v0/listings?status=any&limit=500', '/ompp/v0/feed', `/ompp/v0/listings/${pub.listing_id}`]) {
      const r = await fetch(n.url + path);
      assert.ok(!(await r.text()).includes(MARK), `${n.url}${path}`);
      if (path.endsWith(pub.listing_id)) assert.equal(r.status, 404);
    }
  }
  assert.ok(!readFileSync(join(beta.dataDir, 'federation.json'), 'utf8').includes(MARK));

  // ── to anybody else it does not exist: the same answer, message by message, as for an invented id ──
  const nowhere = 'lst_000000000000000000000000';
  const terms = termsFor({ provider: outsider.did, customer: owner.did, price: 1000 });
  const acts = (listing_id) => ({
    'proposal.submit': { listing_id, listing_hash: pub.listing_hash, seq: 1, supersedes: null, terms, valid_until: inDays(2) },
    'access.request': { listing_id }, 'access.grant': { listing_id, grantee: outsider.did }, 'access.revoke': { listing_id, grantee: architect.did },
    'listing.withdraw': { listing_id }, 'listing.publish': { ...request(), listing_id, revision: 2 },
  });
  for (const type of Object.keys(acts(nowhere))) {
    const [here, there] = [await outsider.send(type, acts(pub.listing_id)[type]), await outsider.send(type, acts(nowhere)[type])];
    assert.equal(here.error.code, 'not_found', type);
    assert.deepEqual(JSON.stringify(here.error).replaceAll(pub.listing_id, nowhere), JSON.stringify(there.error), type);
  }
  const link = (id) => outsider.send('listing.publish', { ...request(), revision: 1, links: [{ rel: 'part-of', target: { kind: 'listing', host: alpha.did, id } }] });
  assert.deepEqual((await link(pub.listing_id)).error.code, (await link(nowhere)).error.code);
  for (const q of ['listing.private', 'access.list']) {
    const [here, there] = [await rejects(outsider.query(q, { listing_id: pub.listing_id }), 'forbidden'), await rejects(outsider.query(q, { listing_id: nowhere }), 'forbidden')];
    assert.equal(here.message, there.message);
  }
  assert.deepEqual((await outsider.addressedListings()).items, []);

  // ── the architect finds it through the home node, reads the private part, and the rest is as for any listing ──
  const { items, unreachable } = await architect.addressedListings();
  assert.deepEqual([items.length, unreachable, items[0].host.did, items[0].summary.visibility], [1, [], alpha.did, 'addressed']);
  assert.equal((await architect.query('events.list', {}, { to: alpha.did })).items.at(-1).type, 'access.granted');
  assert.equal((await architect.privateSection({ to: alpha.did, listing_id: pub.listing_id, owner: owner.did })).private.details, 'plans and address');
  const p = await architect.propose({ to: alpha.did, listing_id: pub.listing_id, listing_hash: items[0].summary.listing_hash, terms: termsFor({ provider: architect.did, customer: owner.did, price: 850000 }) });
  const acc = await owner.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  assert.equal((await architect.contract({ to: alpha.did, contract_id: acc.contract_id })).status, 'active');
});

test('AT-18: an invited tender: nobody learns who else was asked or who won; an invitation can be withdrawn', async (t) => {
  const dataDir = tmpDir('ompp-addr-');
  const { alpha, stop } = await startNodes([{ name: 'alpha', dataDir }]);
  t.after(stop);
  const owner = await person(alpha, 'owner');
  const [a, b, c] = [await person(alpha, 'a'), await person(alpha, 'b'), await person(alpha, 'c')];
  const pub = await owner.publish(request({ units_total: 2 }), { addressedTo: [a.did, b.did, c.did] });
  const bid = (who, price) => who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: who.did, customer: owner.did, price }) });
  const everythingSeenBy = async (x) => JSON.stringify([await x.addressedListings(), await x.query('events.list'), await x.query('threads.list')]);
  for (const [x, others] of [[a, [b, c]], [b, [a, c]]]) for (const o of others) assert.ok(!(await everythingSeenBy(x)).includes(o.did));

  // ── withdrawn invitation: no new proposal, no acceptance of the owner's, but what was contracted stays ──
  const pa = await bid(a, 800000);
  const contract = await owner.accept({ thread_id: pa.thread_id, proposal_hash: pa.proposal_hash });
  const pb = await bid(b, 790000);
  const counter = await owner.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: pb.thread_id, terms: termsFor({ provider: b.did, customer: owner.did, price: 700000 }) });
  for (const x of [a, b]) await owner.revokeAccess({ listing_id: pub.listing_id, grantee: x.did });
  await rejects(b.accept({ thread_id: pb.thread_id, proposal_hash: counter.proposal_hash }), 'forbidden');
  await rejects(bid(b, 1), 'not_found');
  assert.deepEqual((await b.addressedListings()).items, []);
  // nor does the old thread say anything about the listing from now on
  await owner.publish({ ...request({ units_total: 2, title: `${MARK} second version` }), visibility: 'addressed', listing_id: pub.listing_id, revision: 2 });
  const old = await b.thread({ thread_id: pb.thread_id });
  assert.deepEqual([old.listing_title, old.listing_hash, old.listing_status], [null, null, null]);
  assert.ok(!JSON.stringify(await b.query('threads.list')).includes('second version'));
  const change = await owner.amend({ contract_id: contract.contract_id, change: (x) => void (x.notes = 'still ours to change') });
  assert.equal((await a.acceptAmendment({ contract_id: contract.contract_id, proposal_hash: change.proposal_hash })).revision, 2);
  await a.deliver({ contract_id: contract.contract_id, evidence: [{ kind: 'note', title: 'done' }] });

  // ── the last unit goes to c, by c's own acceptance; b is told that it is over, not by whom ──
  await owner.grantAccess({ listing_id: pub.listing_id, grantee: b.did });
  const pc = await c.propose({ listing_id: pub.listing_id, listing_hash: (await c.addressedListings()).items[0].summary.listing_hash, terms: termsFor({ provider: c.did, customer: owner.did, price: 780000 }) });
  const last = await owner.propose({ listing_id: pub.listing_id, listing_hash: (await c.addressedListings()).items[0].summary.listing_hash, thread_id: pc.thread_id, terms: termsFor({ provider: c.did, customer: owner.did, price: 770000 }) });
  await c.accept({ thread_id: pc.thread_id, proposal_hash: last.proposal_hash });
  const seen = (await b.query('events.list')).items.at(-1);
  assert.deepEqual([seen.type, seen.actor], ['listing.closed', alpha.did]);
  assert.ok(!(await everythingSeenBy(b)).includes(c.did));

  // ── visibility is fixed for life, in both directions ──
  await rejects(owner.publish({ ...request({ units_total: 2 }), listing_id: pub.listing_id, revision: 3 }), 'invalid_state');
  const open = await owner.publish(request());
  await rejects(owner.publish({ ...request({ visibility: 'addressed' }), listing_id: open.listing_id, revision: 2 }), 'invalid_state');
  // ── an agent needs the scope to invite; what was published stays unseen by everybody ──
  const mute = agentFor(owner, { scopes: ['read', 'listing:write'] });
  await rejects(mute.publish(request(), { addressedTo: [a.did] }), 'scope_missing');
  assert.deepEqual((await a.addressedListings()).items, []);

  // ── and all of it survives a restart ──
  const digest = alpha.engine.digest();
  alpha.close();
  const again = OmppNode.open({ dataDir, name: 'alpha', url: alpha.url, relayIntervalMs: 0, syncIntervalMs: 0 });
  assert.equal(again.engine.digest(), digest);
  again.close();
});

test('AT-18: an index refuses an addressed listing that a peer puts into its feed', async (t) => {
  const { alpha, beta, stop } = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { pinPeers: true });
  t.after(stop);
  const owner = await person(alpha, 'owner');
  const guest = await person(alpha, 'guest');
  await owner.publish(request(), { addressedTo: [guest.did] });
  const { record } = (await guest.addressedListings()).items[0]; // validly signed by owner and host
  assert.match(beta.verifyPeerRecord(record, alpha.did), /addressed to named parties/);
});
