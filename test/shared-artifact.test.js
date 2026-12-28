// AT-19 (use case U32): two parties who work on the same thing, each under its own contract with
// somebody else and at its own node, ask each other to clarify or change a revision of it.
// Nothing is offered, owed or edited by that (spec §7.8 rules 7 to 9).

import test from 'node:test';
import assert from 'node:assert/strict';
import { startNodes, person, agentFor, termsFor, inDays, rejects, fakeClock, tmpDir } from './helpers.js';
import { requestsIn } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';
import { buildEnvelope } from '../src/core/envelope.js';
import { hashOf } from '../src/core/canonical.js';

const text = 'text/plain';
const hashIn = (r) => r.receipt.result.inquiry_hash;

/** The architect works for the owner at alpha, the MEP firm for the same owner at beta. Between the two there is no contract. */
async function job(t, { alphaDir, clock, policies } = {}) {
  const nodes = await startNodes([{ name: 'alpha', dataDir: alphaDir, policies }, { name: 'beta' }], { pinPeers: true, clock });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const [owner, architect, mep, rival] = [await person(alpha, 'owner', { clock }), await person(alpha, 'architect', { clock }), await person(beta, 'mep', { clock }), await person(beta, 'rival', { clock })];
  await owner.must('participant.register', {}, { to: beta.did });
  const hire = async (who, node) => {
    const pub = await who.publish({ side: 'offer', category: 'service.planning', title: 'x', units_total: 1, valid_until: inDays(9, who.clock()) });
    const p = await owner.propose({ to: node.did, listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: who.did, customer: owner.did, price: 1000 }) });
    return (await who.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash })).contract_id;
  };
  const [design, services] = [await hire(architect, alpha), await hire(mep, beta)];
  /** Everything that binds or is for sale, on both nodes. */
  const binding = () => hashOf([alpha, beta].map((n) => { const s = n.engine.snapshot(); return [s.contracts, s.threads, s.listings, n.fed.index]; }));
  return { alpha, beta, owner, architect, mep, rival, design, services, binding };
}
const about = (hash) => ({ scope: 'House 7', artifact: 'Floor plan, level 2', revision: 'C', hash });

test('AT-19: across two nodes and without a contract between them, one asks for a change, the other answers, declines or resolves it with a new revision', async (t) => {
  const { alpha, beta, owner, architect, mep, rival, design, services, binding } = await job(t);
  const before = binding();
  const at = { to: alpha.did };

  // the MEP firm, which got revision C on another way, asks for a change of exactly that revision
  const planC = await architect.putDocument({ bytes: 'SYNTHETIC plan, revision C', media_type: text, title: 'Level 2, C' });
  const document = (d, title) => [{ kind: 'document', title, hash: d.hash, media_type: text, stored: true }];
  await rejects(architect.inquire({ recipient: mep.did, text: 'For your coordination.', evidence: document(planC, 'Level 2, C') }), 'not_found'); // unknown at this node until it writes or registers
  const change = hashIn(await mep.inquire({ ...at, recipient: architect.did, text: 'The duct needs 60 cm at axis 4. Can the opening move?', about: about(planC.hash) }));
  const clarify = hashIn(await mep.inquire({ ...at, recipient: architect.did, text: 'Is the ceiling at axis 7 suspended?', about: about(planC.hash) }));
  const open = async (who, o = {}) => requestsIn((await who.inquiries(o))[0]);
  assert.deepEqual((await open(architect)).map((r) => [r.inquiry_hash, r.asked_by, r.about, r.status]), [[change, mep.did, about(planC.hash), 'open'], [clarify, mep.did, about(planC.hash), 'open']]);

  // a question back, an answer, an outcome with the new revision; the other request is declined
  const back = hashIn(await architect.inquire({ recipient: mep.did, in_reply_to: change, text: 'By how much?' }));
  await mep.inquire({ ...at, recipient: architect.did, in_reply_to: back, text: '40 cm to the north.' });
  const planD = await architect.putDocument({ bytes: 'SYNTHETIC plan, revision D', media_type: text, title: 'Level 2, D' });
  await rejects(mep.getDocument({ ...at, hash: planD.hash }), 'forbidden');
  const done = hashIn(await architect.inquire({ recipient: mep.did, in_reply_to: change, outcome: 'resolved', text: 'Moved in revision D.', evidence: document(planD, 'Level 2, D') }));
  await architect.inquire({ recipient: mep.did, in_reply_to: clarify, outcome: 'declined', text: 'Not mine to say; please ask the owner.' });
  for (const [who, o] of [[architect, {}], [mep, at]]) assert.deepEqual((await open(who, o)).map((r) => [r.status, r.replies.length]), [['resolved', 2], ['declined', 1]]);
  assert.equal((await open(mep, at))[0].outcome, done);
  const got = await mep.getDocument({ ...at, hash: planD.hash });
  assert.deepEqual([got.bytes.toString(), got.title], ['SYNTHETIC plan, revision D', 'Level 2, D']);

  // private to the two: not even the owner, who has a contract with each, and no event says what it was about
  assert.deepEqual([await owner.inquiries(), await rival.inquiries(at)], [[], []]);
  for (const who of [owner, rival]) await rejects(who.getDocument({ ...at, hash: planD.hash }), 'forbidden');
  assert.doesNotMatch(JSON.stringify([(await architect.query('events.list')).items, alpha.feed(0, 200), beta.engine.snapshot().inquiries]), /Level 2|House 7|axis/);

  // nothing that binds has changed: no contract, obligation, price, listing or thread, on either node; revision C is still revision C
  assert.equal(binding(), before);
  assert.equal((await architect.getDocument({ hash: planC.hash })).bytes.toString(), 'SYNTHETIC plan, revision C');

  // if it costs something after all, that is an amendment of the contract concerned, signed by its two parties
  const more = await mep.amend({ contract_id: services, change: (x) => void x.obligations.push({ id: 'reroute', kind: 'pay', debtor: 'customer', what: 'Rerouting the duct', amount_minor: 200, after: ['work'] }) });
  assert.equal((await mep.contract({ contract_id: services })).revision, 1);
  await owner.acceptAmendment({ to: beta.did, contract_id: services, proposal_hash: more.proposal_hash });
  assert.deepEqual([(await mep.contract({ contract_id: services })).totals.customer_owes_minor, (await architect.contract({ contract_id: design })).revision], [1200, 1]);
});

test('AT-19: sent twice it is there once; replayed, altered or stated by the wrong party it is refused; a restart keeps it', async (t) => {
  const clock = fakeClock();
  const alphaDir = tmpDir('ompp-shared-');
  const { alpha, architect, mep, rival } = await job(t, { alphaDir, clock });
  const at = { to: alpha.did };
  const ask = { recipient: architect.did, text: 'Please move it.', about: { artifact: 'Plan', revision: 'C' } };
  const r = await mep.inquire({ ...at, ...ask });
  const request = hashIn(r);
  const again = await mep.post(r.envelope);
  assert.deepEqual([again.receipt.result, (await architect.inquiries())[0].messages.length], [r.receipt.result, 1]);
  const other = buildEnvelope({ key: mep.key, type: 'inquiry.send', body: { ...ask, text: 'Please delete it.' }, aud: alpha.did, id: r.envelope.id, now: clock() });
  assert.equal((await mep.post(other, { url: alpha.url })).error.code, 'id_reuse_conflict');
  assert.equal((await rival.post({ ...r.envelope, body: { ...ask, text: 'y' } }, { url: alpha.url })).error.code, 'bad_signature');

  // an outcome is the word of the party that was asked, about a request it was asked
  const say = (who, body) => who.inquire({ ...at, text: 'x', ...body });
  await rejects(say(mep, { recipient: architect.did, in_reply_to: request, outcome: 'resolved' }), 'invalid_state');
  await rejects(say(rival, { recipient: architect.did, in_reply_to: request, outcome: 'resolved' }), 'not_found');
  await rejects(say(architect, { recipient: mep.did, outcome: 'resolved' }), 'invalid_state');
  const plain = hashIn(await say(mep, { recipient: architect.did, text: 'Thank you.' }));
  await rejects(say(architect, { recipient: mep.did, in_reply_to: plain, outcome: 'resolved' }), 'invalid_state');
  await rejects(say(architect, { recipient: mep.did, in_reply_to: request, outcome: 'resolved', about: ask.about }), 'schema_invalid');
  await rejects(say(architect, { recipient: mep.did, in_reply_to: request, outcome: 'resolved', evidence: [{ kind: 'attestation', title: 'Checked' }] }), 'schema_invalid');

  // a lying host cannot make one up either: what does not come from the party asked is not counted
  await say(architect, { recipient: mep.did, in_reply_to: request, outcome: 'declined' });
  await say(architect, { recipient: mep.did, in_reply_to: request, outcome: 'resolved' });
  const [talk] = await mep.inquiries(at);
  assert.equal(requestsIn(talk)[0].status, 'resolved', 'the last word counts');
  const forged = structuredClone(talk);
  for (const m of forged.messages) if (m.envelope.body.outcome) m.sender = mep.did;
  assert.equal(requestsIn(forged)[0].status, 'open');

  const digest = alpha.engine.digest();
  alpha.close();
  const node = OmppNode.open({ dataDir: alphaDir, name: 'alpha', url: alpha.url, clock, relayIntervalMs: 0, syncIntervalMs: 0 });
  assert.equal(node.engine.digest(), digest);
  assert.equal((await node.handleMessage({ envelope: r.envelope })).body.receipt.result.inquiry_hash, request, 'still the same one after a restart');
  node.close();
});

test('AT-19: what is handed over is one\'s own; a grant that was revoked stays revoked; an agent needs the right to give access', async (t) => {
  const { alpha, owner, architect, mep, rival } = await job(t);
  const at = { to: alpha.did };
  const plan = await architect.putDocument({ bytes: 'SYNTHETIC plan', media_type: text, title: 'Plan' });
  const hand = (hash) => [{ kind: 'document', title: 'Plan', hash, stored: true }];
  // read through a listing: may be read, not handed on, and ends with the grant
  const { listing_id } = await architect.publish({ side: 'offer', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5) }, { private: { documents: [plan] } });
  const grant = (type, grantee) => architect.must(type, { listing_id, grantee });
  for (const who of [owner, mep]) await grant('access.grant', who.did);
  assert.equal((await mep.getDocument({ ...at, hash: plan.hash })).bytes.toString(), 'SYNTHETIC plan');
  await rejects(owner.inquire({ recipient: architect.did, text: 'x', evidence: hand(plan.hash) }), 'not_found');
  await mep.inquire({ ...at, recipient: architect.did, text: 'About this one', about: { artifact: 'Plan', revision: 'A', hash: plan.hash } });
  await grant('access.revoke', mep.did);
  await rejects(mep.getDocument({ ...at, hash: plan.hash }), 'forbidden');
  await rejects(mep.inquire({ ...at, recipient: architect.did, text: 'x', evidence: hand(plan.hash) }), 'not_found');
  await rejects(mep.inquire({ ...at, recipient: architect.did, text: 'x', evidence: [{ kind: 'document', title: 'no hash', stored: true }] }), 'not_found');

  // handed over in an inquiry: for good, but not to be passed on
  const secret = await architect.putDocument({ bytes: 'SYNTHETIC detail', media_type: text, title: 'Detail' });
  await architect.inquire({ recipient: mep.did, text: 'Here.', evidence: hand(secret.hash) });
  assert.equal((await mep.getDocument({ ...at, hash: secret.hash })).bytes.toString(), 'SYNTHETIC detail');
  await mep.must('participant.register', {}, at);
  await rival.must('participant.register', {}, at);
  await rejects(mep.inquire({ ...at, recipient: rival.did, text: 'psst', evidence: hand(secret.hash) }), 'not_found');
  await rejects(rival.getDocument({ ...at, hash: secret.hash }), 'forbidden');

  // agents: asking needs one scope, giving access another; a revoked mandate can do neither
  const third = await architect.putDocument({ bytes: 'SYNTHETIC third', media_type: text });
  const asks = agentFor(architect, { scopes: ['read', 'inquiry:write'] });
  assert.equal((await rejects(asks.inquire({ recipient: mep.did, text: 'x', evidence: hand(third.hash) }), 'scope_missing')).details.required, 'access:grant');
  await asks.inquire({ recipient: mep.did, text: 'x', evidence: [{ kind: 'note', title: 'only a note', text: 'x' }] });
  await agentFor(architect, { scopes: ['read', 'inquiry:write', 'access:grant'] }).inquire({ recipient: mep.did, text: 'x', evidence: hand(third.hash) });
  assert.equal((await mep.getDocument({ ...at, hash: third.hash })).bytes.toString(), 'SYNTHETIC third');
  await architect.revokeMandate({ mandate: asks.mandate });
  await rejects(asks.inquire({ recipient: mep.did, text: 'x' }), 'mandate_revoked');
  await rejects(asks.inquiries(), 'mandate_revoked');
});

test('AT-19: whoever was asked several times can settle every request; the limit still holds for everything else', async (t) => {
  const { alpha, architect, mep } = await job(t);
  const at = { to: alpha.did };
  const about = (revision) => ({ artifact: 'Plan', revision });
  const asked = [];
  for (const x of ['A', 'B', 'C']) asked.push(hashIn(await mep.inquire({ ...at, recipient: architect.did, text: 'x', about: about(x) })));
  await rejects(mep.inquire({ ...at, recipient: architect.did, text: 'x', about: about('D') }), 'limit_exceeded');
  const say = (body) => architect.inquire({ recipient: mep.did, text: 'x', ...body });
  for (const in_reply_to of asked) await say({ in_reply_to });
  for (const in_reply_to of asked) await say({ in_reply_to, outcome: 'resolved' });
  await rejects(say({}), 'limit_exceeded');
  await rejects(say({ in_reply_to: asked[0], outcome: 'declined' }), 'limit_exceeded'); // a second outcome is one more message
  await mep.inquire({ ...at, recipient: architect.did, text: 'Thank you.' });
  await say({ in_reply_to: asked[0], outcome: 'declined' });
  assert.deepEqual(requestsIn((await architect.inquiries())[0]).map((r) => r.status), ['declined', 'resolved', 'resolved']);
});
