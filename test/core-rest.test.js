// Parts of the core that the tests of single profiles used to run in passing, run here on
// purpose and without any of those profiles: exact arithmetic, work that follows on a contract
// and passes its documents on, the result a host states about a mechanism, and what a listing
// with a mechanism owes whatever the mechanism is.
//
// Everything is on this machine, between made-up parties.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXAMPLES, EXAMPLE, startNodes, person, agentFor, termsFor, eur, inDays, rejects, fakeClock, tmpDir, ob } from './helpers.js';
import { allocate, convert } from '../src/core/money.js';
import { signObject } from '../src/core/envelope.js';
import { Key, mechanismResultProblems, sha256 } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';
import { listen } from '../src/node/server.js';
import { loadProfiles, loadAll, ruleSet, RULE_INTERFACE } from '../src/profiles/index.js';
import { loadSpecSchemas } from '../src/core/schema.js';

test('money: an amount is split exactly or not at all, and converted to an amount or to nothing', () => {
  assert.deepEqual([allocate(100000, [2, 1]), allocate(10, [3, 3, 3]), allocate(0, [2, 5]), allocate(5, [1, 2, 4])], [[66667, 33333], [4, 3, 3], [0, 0], [1, 1, 3]]);
  for (const [total, weights] of [[-1, [1]], [1.5, [1]], [10, []], [10, [1, 0]], [10, [1, 2.5]], [10, [-1]], ['10', [1]]]) assert.throws(() => allocate(total, weights), RangeError, JSON.stringify([total, weights]));
  assert.deepEqual([convert(120000, 11, 10), convert(999, 17, 20), convert(0, 5, 1)], [132000, 849, 0]);
  assert.deepEqual([convert(-1, 1, 1), convert(1.5, 1, 1), convert(1, 0, 1), convert(1, 1, 0), convert(1, 1.5, 1), convert(1, 1, 2.5), convert(Number.MAX_SAFE_INTEGER, 2, 1)], [null, null, null, null, null, null, null]);
});

test('work that follows on a contract: a listing can point at the contract it follows, and what was delivered under it is passed on to whoever is let in', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const [hanna, paula, emre, stranger] = [await person(alpha, 'hanna'), await person(alpha, 'paula'), await person(alpha, 'emre'), await person(alpha, 'stranger')];
  // contract 1: paula plans for hanna, and delivers a document she stored at the host
  const plan = await hanna.publish({ side: 'request', category: 'service.planning', title: 'A concept', units_total: 1, valid_until: inDays(30), price: { ...eur(200000), kind: 'ceiling' } });
  const b1 = await paula.propose({ listing_id: plan.listing_id, listing_hash: plan.listing_hash, terms: termsFor({ provider: paula.did, customer: hanna.did, price: 180000, title: 'A concept' }) });
  const c1id = (await hanna.accept({ thread_id: b1.thread_id, proposal_hash: b1.proposal_hash })).contract_id;
  const doc = await paula.putDocument({ bytes: 'SYNTHETIC concept, revision A', media_type: 'text/plain', title: 'Concept rev A' });
  const d1 = await paula.deliver({ contract_id: c1id, evidence: [{ kind: 'document', title: doc.title, hash: doc.hash, media_type: doc.media_type, size: doc.size, stored: true }] });
  await hanna.acceptDelivery({ contract_id: c1id, delivery_hash: d1.delivery_hash });
  const c1 = await hanna.contract({ contract_id: c1id });
  assert.equal(ob(c1, 'work').state, 'accepted');

  // a listing that follows on it: only a party to a contract may point at it, and at the terms it really has
  const follow = (who, link, o) => who.send('listing.publish', { revision: 1, side: 'request', category: 'service.second-opinion', title: 'A second opinion on the concept', units_total: 1, valid_until: inDays(30), links: [link] }, o);
  const link = { rel: 'follow-up-of', target: { kind: 'contract', host: alpha.did, id: c1id, hash: c1.terms_hash } };
  assert.equal((await follow(stranger, link)).error.code, 'forbidden');
  assert.equal((await follow(hanna, { ...link, target: { ...link.target, id: 'ctr_000000000000000000000000' } })).error.code, 'forbidden', 'the same answer as for a contract that does not exist');
  assert.equal((await follow(hanna, { ...link, target: { ...link.target, hash: 'sha256:' + '11'.repeat(32) } })).error.code, 'terms_invalid');
  const remote = await follow(hanna, { rel: 'part-of', target: { kind: 'contract', host: beta.did, id: 'ctr_somewhere-else-0001' } });
  assert.deepEqual(alpha.getListing(remote.receipt.result.listing_id).record.links_checked, [{ rel: 'part-of', target_id: 'ctr_somewhere-else-0001', result: 'unverified-remote' }]);

  // hanna's agent publishes it for her, with the delivered document in the private section
  const agent = agentFor(hanna, {});
  const second = await agent.publish({ side: 'request', category: 'service.second-opinion', title: 'A second opinion on the concept', units_total: 1, valid_until: inDays(30), links: [link] },
    { private: { details: 'The concept as delivered under the planning contract.', documents: [doc] } });
  assert.deepEqual(alpha.getListing(second.listing_id).record.links_checked, [{ rel: 'follow-up-of', target_id: c1id, result: 'verified' }]);
  // emre asks to be let in, with nothing more to say; until then the document is not his to read
  await emre.requestAccess({ listing_id: second.listing_id });
  assert.deepEqual((await hanna.query('access.list', { listing_id: second.listing_id })).requests.map((r) => [r.from, r.note]), [[emre.did, null]]);
  await rejects(emre.getDocument({ hash: doc.hash }), 'forbidden');
  await hanna.grantAccess({ listing_id: second.listing_id, grantee: emre.did });
  // The grant passes on what hanna herself is entitled to: a document paula stored and delivered to her. hanna never
  // stored it, so she never gave it a name: emre reads the bytes, and is told no title that is not his to know.
  const read = await emre.getDocument({ hash: doc.hash });
  assert.deepEqual([read.bytes.toString(), read.media_type, read.title], ['SYNTHETIC concept, revision A', 'application/octet-stream', null]);
  // once emre has a contract formed from that listing, the document is his to read under it as well
  const b2 = await emre.propose({ listing_id: second.listing_id, listing_hash: second.listing_hash, terms: termsFor({ provider: emre.did, customer: hanna.did, price: 50000, title: 'A second opinion' }) });
  await hanna.accept({ thread_id: b2.thread_id, proposal_hash: b2.proposal_hash });
  await hanna.revokeAccess({ listing_id: second.listing_id, grantee: emre.did });
  assert.equal((await emre.getDocument({ hash: doc.hash })).title, null);
  await rejects(stranger.getDocument({ hash: doc.hash }), 'forbidden');
  // other nodes learn of both listings, each when it changed
  await beta.syncPeers();
  assert.deepEqual(alpha.feed(0).items.map((r) => r.listing_id).length >= 3, true);
});

test('the result a host states about a mechanism: checked for the host and the listing, whatever the profile; a client does not take one that is not the host\'s word', async (t) => {
  const clock = fakeClock();
  const nodes = await startNodes([{ name: 'alpha', ...EXAMPLES }], { clock });
  t.after(nodes.stop);
  const { alpha } = nodes;
  const M = EXAMPLE['first-recorded'];
  const [owner, p1] = [await person(alpha, 'owner', { clock }), await person(alpha, 'p1', { clock })];
  const pub = await owner.publish({ side: 'request', category: 'example.work', title: 'Made-up work', units_total: 1, valid_until: inDays(20, clock()), profiles: { [M]: { closes_at: inDays(1, clock()) } }, critical: [M] });
  await p1.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: p1.did, customer: owner.did, price: 1000 }) });
  clock.advance(86_400_000 + 1000);
  const record = await owner.mechanismResult({ listing_id: pub.listing_id });
  assert.deepEqual(mechanismResultProblems(record, { host: alpha.did, listing_id: pub.listing_id }), []);
  assert.deepEqual(mechanismResultProblems(record), []);
  const forged = signObject({ ...record, sig: undefined, node: Key.generate().did }, Key.generate());
  for (const [r, o, why] of [
    [{ ...record, first: 'sha256:' + '0'.repeat(64) }, {}, /not signed by the node it names/],
    [{ ...record, object: 'receipt' }, {}, /not signed by the node it names/],
    [null, {}, /not signed by the node it names/],
    [forged, {}, /not signed by the node it names/],
    [record, { host: Key.generate().did }, /from another node or about another listing/],
    [record, { listing_id: 'lst_000000000000000000000000' }, /from another node or about another listing/],
  ]) assert.match(mechanismResultProblems(r, o).join(), why);
  // a host that hands out a record with another listing in it: the client says so instead of returning it
  const real = owner.fetch;
  owner.fetch = async (url, init) => {
    const res = await real(url, init);
    if (!String(url).endsWith('/query') || JSON.parse(init.body).envelope.body.q !== 'mechanism.result') return res;
    const body = await res.json();
    return Response.json({ ...body, result: { record: { ...body.result.record, listing_id: 'lst_000000000000000000000000' } } });
  };
  await rejects(owner.mechanismResult({ listing_id: pub.listing_id }), 'bad_result');
});

test('a listing with a mechanism: one at most, named as critical with or without a list, its rules read from the base where a profile restricts; and nothing goes on once the node no longer offers it', async (t) => {
  // a second mechanism, made up here and with no rule of its own, beside the example
  const dir = tmpDir('ompp-mechanisms-');
  const OTHER = 'https://profiles.example.org/drawn-by-lot/1.0';
  mkdirSync(join(dir, 'drawn-by-lot', '1.0'), { recursive: true });
  mkdirSync(join(dir, 'drawn-by-lot', 'notes'), { recursive: true }); // a directory that is no version of a profile is passed over
  writeFileSync(join(dir, 'drawn-by-lot', '1.0', 'profile.json'), JSON.stringify({ id: OTHER, name: 'drawn-by-lot', version: '1.0', title: 'Made up', kind: 'mechanism', status: 'example', parts: ['listing'], rules: [] }));
  writeFileSync(join(dir, 'drawn-by-lot', '1.0', 'schema.json'), JSON.stringify({ $id: OTHER, $defs: { listing: { type: 'object' } } }));
  const dataDir = tmpDir('ompp-mechanisms-data-');
  const clock = fakeClock();
  const nodes = await startNodes([{ name: 'alpha', dataDir, profileDirs: [...EXAMPLES.profileDirs, dir], rules: EXAMPLES.rules }], { clock });
  t.after(nodes.stop);
  const { alpha } = nodes;
  const [M, P, X] = [EXAMPLE['first-recorded'], EXAMPLE.stated, EXAMPLE['stated-briefly']];
  const [owner, p1] = [await person(alpha, 'owner', { clock }), await person(alpha, 'p1', { clock })];
  const listing = (more) => ({ revision: 1, side: 'request', category: 'example.work', title: 'Made-up work', units_total: 1, valid_until: inDays(20, clock()), ...more });
  const closes = { closes_at: inDays(1, clock()) };
  assert.equal((await owner.send('listing.publish', listing({ profiles: { [M]: closes, [OTHER]: {} }, critical: [M, OTHER] }))).error.code, 'schema_invalid', 'two mechanisms');
  assert.equal((await owner.send('listing.publish', listing({ profiles: { [M]: closes } }))).error.code, 'schema_invalid', 'a mechanism that is not named as critical, where nothing is');
  const lot = await owner.send('listing.publish', listing({ profiles: { [OTHER]: {} }, critical: [OTHER] }));
  assert.equal(lot.ok, true, 'a mechanism with no rule is a listing like any other');
  // a listing follows one mechanism, or none, for its whole life: a revision neither drops it, nor changes it, nor adds one
  const revised = (listing_id, more) => owner.send('listing.publish', { ...listing(more), listing_id, revision: 2 });
  const ordinary = await owner.send('listing.publish', listing({}));
  for (const r of [await revised(lot.receipt.result.listing_id, {}), await revised(lot.receipt.result.listing_id, { profiles: { [M]: closes }, critical: [M] }), await revised(ordinary.receipt.result.listing_id, { profiles: { [OTHER]: {} }, critical: [OTHER] })]) {
    assert.deepEqual([r.error.code, /for its whole life/.test(r.error.message)], ['invalid_state', true]);
  }

  // a rule on a listing, brought by a profile that restricts another: it is handed the data of its base
  const seen = [];
  alpha.engine.profiles.get(X).onListing = ({ data }) => void seen.push(data);
  await owner.publish({ side: 'request', category: 'example.work', title: 'x', units_total: 1, valid_until: inDays(20, clock()), profiles: { [P]: { anything: 'carried' }, [X]: {} } });
  assert.deepEqual(seen, [{ anything: 'carried' }]);

  // The node stops and starts again without the code of the mechanism: the listing is still there, and nothing is
  // proposed or accepted under it any more. Its rules would silently not apply.
  const pub = await owner.publish({ side: 'request', category: 'example.work', title: 'Made-up work', units_total: 1, valid_until: inDays(20, clock()), profiles: { [M]: closes }, critical: [M] });
  const offer = await p1.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: p1.did, customer: owner.did, price: 1000 }) });
  clock.advance(86_400_000 + 1000);
  alpha.server.close();
  alpha.server.closeAllConnections();
  alpha.close();
  const said = [];
  const again = OmppNode.open({ ...alpha.o, rules: [], log: (...m) => said.push(m.join(' ')) });
  const { server } = await listen(again, { port: alpha.port });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    again.close();
  });
  assert.ok(said.some((m) => /first-recorded\/0\.1: this node has no code for its rules \(R1,R2,R3,R4,R5,R6,R7,R8,R9\); not offering it/.test(m)), said.join('\n'));
  const gone = async (sent) => (await rejects(sent, 'unsupported_critical_profile')).details;
  // nothing is proposed, by the party that has a proposal there or by another, and nothing is accepted
  const again2 = { listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: offer.thread_id, seq: 2, supersedes: offer.proposal_hash, valid_until: inDays(2, clock()), terms: termsFor({ provider: p1.did, customer: owner.did, price: 900 }) };
  assert.deepEqual(await gone(p1.must('proposal.submit', again2)), { profile: M });
  assert.deepEqual(await gone(owner.must('proposal.accept', { thread_id: offer.thread_id, proposal_hash: offer.proposal_hash, terms_hash: offer.terms_hash })), { profile: M });
  assert.deepEqual(await gone(owner.publish({ side: 'request', category: 'example.work', title: 'Another', units_total: 1, valid_until: inDays(20, clock()), profiles: { [M]: { closes_at: inDays(22, clock()) } }, critical: [M] })), { profile: M });
  // the proposals are not shown to the owner, who could no longer be kept from reading them by the rule: not one by one, and not in a list
  assert.deepEqual(await gone(owner.thread({ thread_id: offer.thread_id })), { profile: M });
  assert.deepEqual((await owner.query('threads.list', { listing_id: pub.listing_id })).items.map((x) => x.latest), [null]);
  // its author still reads its own proposal, and can take it back
  assert.equal((await p1.thread({ thread_id: offer.thread_id })).proposals.length, 1);
  await p1.withdrawProposal({ thread_id: offer.thread_id, proposal_hash: offer.proposal_hash });
});

test('terms that name a profile as critical: once the node no longer offers it, no delivery is recorded under them, and one is again when the profile is back; what was not named so is carried', async (t) => {
  const nodes = await startNodes([{ name: 'alpha', ...EXAMPLES }]);
  t.after(nodes.stop);
  const { alpha } = nodes;
  const P = EXAMPLE.stated;
  const [doc, other] = [sha256(Buffer.from('SYNTHETIC document')), sha256(Buffer.from('another'))];
  const obligations = [{ id: 'statement', kind: 'deliver', debtor: 'provider', what: 'Statement' }, { id: 'fee', kind: 'pay', debtor: 'customer', amount_minor: 100, after: ['statement'] }];
  const [asker, writer] = [await person(alpha, 'asker'), await person(alpha, 'writer')];
  const pub = await asker.publish({ side: 'request', category: 'example.statement', title: 'A statement', units_total: 3, valid_until: inDays(5) });
  const contract = async (extra) => {
    const terms = termsFor({ provider: writer.did, customer: asker.did, price: 100, extra: { obligations, profiles: { [P]: { statement_obligation: 'statement', documents: [{ title: 'A made-up document', hash: doc }] } }, ...extra } });
    const p = await writer.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms });
    return (await asker.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash })).contract_id;
  };
  const [must, may] = [await contract({ critical: [P] }), await contract({})];
  const statement = (documents) => ({ evidence: [{ kind: 'note', title: 'x' }], profiles: { [P]: { statement: { documents, finding: 'as-described' } } } });
  // while the node offers the profile, its rule refuses a statement about other documents
  await rejects(writer.deliver({ contract_id: must, ...statement([other]) }), 'subject_mismatch');

  let [node, server] = [alpha, alpha.server];
  const reopen = async (rules) => {
    server.close();
    server.closeAllConnections();
    node.close();
    node = OmppNode.open({ ...alpha.o, rules, log: () => {} });
    ({ server } = await listen(node, { port: alpha.port }));
  };
  t.after(() => {
    server.close();
    server.closeAllConnections();
    node.close();
  });

  // The node starts again without the code of the rules. The rule cannot be asked, so nothing is recorded under
  // terms that say it must be understood: not the statement it would refuse, and not the one it would let through.
  await reopen([]);
  for (const documents of [[other], [doc]]) assert.deepEqual((await rejects(writer.deliver({ contract_id: must, ...statement(documents) }), 'unsupported_critical_profile')).details, { profile: P });
  assert.equal(ob(await asker.contract({ contract_id: must }), 'statement').state, 'open');
  // an amendment is refused too: its terms name the profile
  await rejects(writer.amend({ contract_id: must, change: (x) => void x.obligations.push({ id: 'extra', kind: 'pay', debtor: 'customer', what: 'An extra', amount_minor: 50, after: ['statement'] }) }), 'unsupported_critical_profile');
  // Where the parties did not say the profile must be understood, a node that does not offer it carries the data and does not look (§10.2).
  assert.equal((await writer.deliver({ contract_id: may, ...statement([other]) })).state, 'delivered');

  // The profile is back: the rule is asked again, and the contract goes on.
  await reopen(EXAMPLES.rules);
  await rejects(writer.deliver({ contract_id: must, ...statement([other]) }), 'subject_mismatch');
  assert.equal((await writer.deliver({ contract_id: must, ...statement([doc]) })).state, 'delivered');
});

test('a profile directory, read by a tool: said or not said, a profile without code for its rules is left out; and code for rules a profile does not declare is no code for it', () => {
  const dir = tmpDir('ompp-profile-tool-');
  const ID = 'https://profiles.example.org/plain/1.0';
  mkdirSync(join(dir, 'plain', '1.0'), { recursive: true });
  writeFileSync(join(dir, 'plain', '1.0', 'profile.json'), JSON.stringify({ id: ID, name: 'plain', version: '1.0', title: 'Made up', kind: 'domain', status: 'example', parts: ['listing'], rules: [] }));
  writeFileSync(join(dir, 'plain', '1.0', 'schema.json'), JSON.stringify({ $id: ID, $defs: { listing: { type: 'object' } } }));
  assert.equal(loadProfiles(loadSpecSchemas(), [...EXAMPLES.profileDirs, dir]).size, 2, 'nobody listens, and it is the same');
  const said = [];
  const extra = { interface: RULE_INTERFACE, profiles: { [ID]: { rules: ['R1'], onListing() {} } } };
  assert.equal(loadProfiles(loadSpecSchemas(), [dir], (m) => said.push(m), ruleSet([extra])).size, 0);
  assert.deepEqual(said, [`profile ${ID}: this node has no code for its rules (none); not offering it`]);
  assert.equal(loadAll([dir]).profiles.size, 1);
});
