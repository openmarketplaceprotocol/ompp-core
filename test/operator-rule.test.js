// What whoever runs a node does not take, and does not show: two places for a rule of theirs, which the protocol leaves to
// them (src/node/node.js, `admit` and `shows`). The names of categories here are made up.

import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { startNodes, person, agentFor, termsFor, eur, inDays, rejects, tmpDir } from './helpers.js';
import { OmppError } from '../src/core/errors.js';
import { OmppNode } from '../src/node/node.js';
import { buildEnvelope } from '../src/core/envelope.js';

const TAKEN = 'goods.placeholder-one';
const NOT_TAKEN = 'goods.placeholder-two';
const listing = (category, more = {}) => ({ side: 'offer', category, title: 'Placeholder', units_total: 5, valid_until: inDays(10), price: { ...eur(1000), kind: 'fixed' }, ...more });

test('a rule of the operator refuses before anything is recorded, whichever way a message comes, and is not asked about what is on record', async (t) => {
  // a node says which questions it asks, so that nobody has to rely on a rule that is never asked
  assert.deepEqual([OmppNode.ASKS, Object.isFrozen(OmppNode.ASKS)], [['admit', 'shows'], true]);
  const asked = [];
  let rule = (ctx) => (ctx.type === 'listing.publish' && ctx.body.category !== TAKEN ? new OmppError('forbidden', 'not taken here', { reason: 'category-not-taken' }) : null);
  const [aDir, bDir] = [tmpDir(), tmpDir()];
  t.after(() => { for (const d of [aDir, bDir]) rmSync(d, { recursive: true, force: true }); });
  const nodes = await startNodes([{ name: 'alpha', dataDir: aDir }, { name: 'beta', dataDir: bDir }], { pinPeers: true });
  const { alpha, beta } = nodes;
  alpha.o.admit = (ctx, more) => { asked.push([ctx.type, typeof more.now]); return rule(ctx); };
  const anna = await person(alpha, 'anna');
  const ben = await person(beta, 'ben');
  const agent = agentFor(anna);
  const seq = alpha.journal.seq;
  for (const who of [anna, agent]) {
    const e = await rejects(who.publish(listing(NOT_TAKEN)), 'forbidden');
    assert.equal(e.details.reason, 'category-not-taken');
  }
  assert.equal(alpha.journal.seq, seq, 'nothing of it is on record');
  // Sent by another node, for somebody registered at both.
  await alpha.handleMessage({ envelope: buildEnvelope({ key: ben.key, type: 'participant.register', body: { display_name: 'Ben', kind: 'person' }, aud: alpha.did, now: Date.now() }) });
  const far = buildEnvelope({ key: ben.key, type: 'listing.publish', body: { revision: 1, ...listing(NOT_TAKEN) }, aud: alpha.did, now: Date.now() });
  const { body } = await beta.handleMessage({ envelope: far });
  assert.equal(body.relay.receipt?.error.code ?? body.receipt.error.code, 'forbidden');
  assert.equal(alpha.engine.state.listings.size, 0);
  // Taken: once asked, and a repeated message gets the first answer without being asked about.
  asked.length = 0;
  const once = buildEnvelope({ key: anna.key, type: 'listing.publish', body: { revision: 1, ...listing(TAKEN) }, aud: alpha.did, now: Date.now() });
  const first = await alpha.handleMessage({ envelope: once });
  const again = await alpha.handleMessage({ envelope: once });
  assert.deepEqual([first.body.receipt.status, again.body.duplicate, asked], ['recorded', true, [['listing.publish', 'number']]]);
  // What the protocol refuses stays refused, and the rule is not asked: it cannot allow anything.
  rule = () => null;
  asked.length = 0;
  await rejects(anna.publish(listing(TAKEN, { valid_until: '2020-01-01T00:00:00Z' })), 'listing_expired');
  assert.deepEqual(asked, []);
  // A rule that breaks takes nothing.
  const logged = [];
  alpha.log = (...x) => logged.push(x[0]);
  for (const broken of [() => { throw new TypeError('broken'); }, () => 'no']) {
    rule = broken;
    await rejects(anna.publish(listing(TAKEN)), 'internal_error');
  }
  assert.deepEqual([alpha.engine.state.listings.size, logged], [1, ['internal error', 'internal error']]);
  nodes.stop();
  // Opened with a narrower rule: it starts, with everything that is on record.
  const node = OmppNode.open({ dataDir: aDir, name: 'alpha', url: 'http://alpha.invalid', relayIntervalMs: 0, syncIntervalMs: 0, admit: () => new OmppError('forbidden', 'nothing is taken any more') });
  assert.equal(node.engine.state.listings.size, 1);
  node.close();
});

test('what is not shown is found nowhere by the public, comes back when it is shown again, and stays what it is for its parties', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const anna = await person(alpha, 'anna');
  const cara = await person(alpha, 'cara');
  const one = await anna.publish(listing(TAKEN));
  const two = await anna.publish(listing(NOT_TAKEN));
  await beta.syncPeers();
  const origins = new Set();
  let shows = (r) => r.envelope.body.category === TAKEN;
  for (const node of [alpha, beta]) node.o.shows = (record, origin) => { origins.add(origin); return shows(record); };
  const get = async (node, path) => (await fetch(`${node.url}/ompp/v0/${path}`));
  const public_ = async (node) => [
    (await (await get(node, 'listings?status=any')).json()).items.map((i) => i.summary.listing_id),
    (await (await get(node, 'feed?after=0')).json()).items.map((r) => r.listing_id),
    (await get(node, 'listings/' + two.listing_id)).status,
  ];
  assert.deepEqual(await public_(alpha), [[one.listing_id], [one.listing_id], 404]);
  assert.deepEqual((await public_(beta))[0], [one.listing_id], 'nor what another node had sent before');
  assert.deepEqual([...origins].sort(), ['local', 'peer']);
  // The place in the feed goes on, so that nothing after it is held up.
  assert.equal((await (await get(alpha, 'feed?after=0')).json()).next, alpha.engine.state.listings.get(two.listing_id).updated_seq);
  // An offer made before is still its parties' own to read.
  shows = () => true;
  const bid = await cara.propose({ listing_id: two.listing_id, listing_hash: two.listing_hash, terms: termsFor({ provider: anna.did, customer: cara.did, price: 1000 }) });
  const named = async (who) => { const t = await who.thread({ thread_id: bid.thread_id }); const [item] = (await who.query('threads.list', {})).items; return [t.listing_id === two.listing_id, t.listing_title, t.listing_hash === two.listing_hash, item.listing_title, item.listing_status]; };
  assert.deepEqual(await named(cara), [true, 'Placeholder', true, 'Placeholder', 'open']);
  shows = () => false;
  // The conversation goes on. How the listing is called now is told to its owner alone.
  assert.deepEqual([await named(cara), await named(anna)], [[true, null, false, null, null], [true, 'Placeholder', true, 'Placeholder', 'open']]);
  // What answers anything but yes, or breaks, shows nothing.
  alpha.log = () => {};
  for (const wrong of [() => 1, () => undefined, () => { throw new Error('broken'); }]) {
    shows = wrong;
    assert.deepEqual(await public_(alpha), [[], [], 404]);
  }
  shows = () => true;
  assert.equal((await public_(alpha))[0].length, 2);
});

test('a private section: not for those who were let in while it is not shown, but for its owner, and for whoever has a contract about it', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }]);
  t.after(nodes.stop);
  const { alpha } = nodes;
  const [anna, cara, dora] = [await person(alpha, 'anna'), await person(alpha, 'cara'), await person(alpha, 'dora')];
  const l = await anna.publish(listing(TAKEN), { private: { details: 'Where it is' } });
  const bid = await cara.propose({ listing_id: l.listing_id, listing_hash: l.listing_hash, terms: termsFor({ provider: anna.did, customer: cara.did, price: 1000 }) });
  await anna.accept({ thread_id: bid.thread_id, proposal_hash: bid.proposal_hash });
  for (const who of [cara, dora]) await anna.grantAccess({ listing_id: l.listing_id, grantee: who.did });
  const reads = (who) => who.query('listing.private', { listing_id: l.listing_id }).then((x) => x.private.details, (e) => e.code);
  alpha.o.shows = () => false;
  assert.deepEqual([await reads(anna), await reads(cara), await reads(dora)], ['Where it is', 'Where it is', 'forbidden']);
  // Another version is another matter.
  await anna.publish({ ...listing(TAKEN), listing_id: l.listing_id, revision: 2 }, { private: { details: 'Somewhere else' } });
  assert.deepEqual([await reads(anna), await reads(cara)], ['Somewhere else', 'forbidden']);
  alpha.o.shows = () => true;
  assert.equal(await reads(dora), 'Somewhere else');
  // One for some alone is in their list while it is shown, and in its owner's hands whatever happens.
  const some = await anna.publish(listing(TAKEN), { addressedTo: [dora.did] });
  const has = async () => (await dora.addressedListings()).items.map((i) => i.summary.listing_id);
  assert.deepEqual(await has(), [some.listing_id]);
  alpha.o.shows = (_r, _origin, where) => where !== 'addressed';
  assert.deepEqual(await has(), []);
});

test('another node reads past a whole page of what is not shown', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const anna = await person(alpha, 'anna');
  const first = await anna.publish(listing(NOT_TAKEN));
  const records = alpha.engine.state.listings;
  // As if two hundred had been published after it that nobody is shown.
  const one = records.get(first.listing_id);
  for (let i = 0; i < 250; i++) records.set('lst_' + i, { ...one, id: 'lst_' + i, updated_seq: one.updated_seq + i / 1000 });
  const last = await anna.publish(listing(TAKEN));
  alpha.o.shows = (r) => r.envelope.body.category === TAKEN;
  assert.deepEqual([alpha.feed().items.length, alpha.feed().next > 0], [0, true]);
  await beta.syncPeers();
  assert.deepEqual(Object.values(beta.fed.index).map((e) => e.record.listing_id), [last.listing_id]);
});

test('what a rule answers: nothing, or the refusal. Any other answer, a promise, an exception, and a rule that changes the message it is asked about are an error of the rule: refused, logged, and nothing is recorded', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }]);
  t.after(nodes.stop);
  const { alpha } = nodes;
  const said = [];
  alpha.log = (...m) => said.push(m.map((x) => (x instanceof Error ? x.message : String(x))).join(' '));
  let rule = () => undefined;
  const seen = [];
  alpha.o.admit = (ctx, more) => {
    seen.push([Object.keys(ctx).sort().join(), Object.keys(more).sort().join()]);
    return rule(ctx, more);
  };
  const owner = await person(alpha, 'owner');

  // the two answers that are answers
  for (const nothing of [undefined, null]) {
    rule = () => nothing;
    assert.match((await owner.publish(listing(TAKEN))).listing_id, /^lst_/);
  }
  rule = () => new OmppError('forbidden', 'not taken here', { reason: 'made-up' });
  const refused = await rejects(owner.publish(listing(TAKEN)), 'forbidden');
  assert.deepEqual([refused.http, refused.details], [403, { reason: 'made-up' }]);
  // what a rule is handed: the message as it was authenticated, by the names the page gives, and the time and the sidecar
  const DOCUMENTED = ['body', 'env', 'hash', 'mandate', 'principal', 'signer', 'type', 'viaMandate'];
  assert.deepEqual([DOCUMENTED.filter((k) => !seen.at(-1)[0].split(',').includes(k)), seen.at(-1)[1]], [[], 'now,sidecar']);

  // everything else is no answer
  const seq = alpha.journal.seq;
  const listings = alpha.engine.state.listings.size;
  const NO_ANSWER = {
    'false': () => false, 'zero': () => 0, 'an empty word': () => '', 'true': () => true, 'a word': () => 'no', 'something that looks like a refusal': () => ({ code: 'forbidden', message: 'no', status: 403 }),
    'a promise of nothing': async () => undefined, 'a promise of a refusal': async () => new OmppError('forbidden', 'later'),
    'an exception': () => { throw new Error('the rule broke'); },
    'a changed message': (ctx) => void (ctx.body.title = 'Something else'),
    'a changed envelope': (ctx) => void (ctx.env.expires_at = '2099-01-01T00:00:00.000Z'),
  };
  for (const [what, answer] of Object.entries(NO_ANSWER)) {
    rule = answer;
    said.length = 0;
    const e = await rejects(owner.publish(listing(TAKEN)), 'internal_error');
    assert.deepEqual([e.http, e.details ?? null], [500, null], `${what}: the sender is told that the node failed, and nothing about the rule`);
    assert.equal(said.filter((m) => m.startsWith('internal error')).length, 1, `${what}: the node's log says so, once`);
  }
  assert.match(said.join(' '), /changed the message it was asked about/);
  assert.deepEqual([alpha.journal.seq, alpha.engine.state.listings.size], [seq, listings], 'nothing of all that was recorded');
  // and the node goes on: the next message under a rule that answers is taken
  rule = () => null;
  assert.match((await owner.publish(listing(TAKEN))).listing_id, /^lst_/);

  // What comes beside a message is handed over as a copy as well: the rule reads it, and what it does to it reaches nothing.
  const beside = [];
  rule = (_message, more) => {
    beside.push(structuredClone(more.sidecar));
    if (more.sidecar?.private) more.sidecar.private.details = 'changed by the rule';
    return null;
  };
  const hidden = await owner.publish(listing(TAKEN), { private: { details: 'SYNTHETIC: where it is' } });
  assert.equal(beside.at(-1).private.details, 'SYNTHETIC: where it is');
  assert.equal(alpha.engine.state.listings.get(hidden.listing_id).private.details, 'SYNTHETIC: where it is');
});

test('a record made under a rule is read again without it, and with another one, and comes to the same state: the rule is asked about what is new, never about what is on record', async (t) => {
  const dir = tmpDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nodes = await startNodes([{ name: 'alpha', dataDir: dir }]);
  const { alpha } = nodes;
  alpha.o.admit = (ctx) => (ctx.type === 'listing.publish' && ctx.body.category !== TAKEN ? new OmppError('forbidden', 'not taken here') : null);
  alpha.o.shows = () => true;
  const owner = await person(alpha, 'owner');
  const kept = await owner.publish(listing(TAKEN));
  await rejects(owner.publish(listing(NOT_TAKEN)), 'forbidden');
  const [digest, seq, url] = [alpha.engine.digest(), alpha.journal.seq, alpha.url];
  await nodes.stop();

  // the same directory: with no rule at all, with one that would take nothing, and with one that breaks
  const asked = [];
  for (const [what, admit] of [['no rule', undefined], ['a rule that takes nothing', (ctx) => { asked.push(ctx.type); return new OmppError('forbidden', 'nothing is taken'); }], ['a rule that breaks', () => { asked.push('broken'); throw new Error('broken'); }]]) {
    const again = OmppNode.open({ dataDir: dir, name: 'alpha', url, relayIntervalMs: 0, syncIntervalMs: 0, log: () => {}, ...(admit ? { admit } : {}) });
    assert.deepEqual([again.engine.digest(), again.journal.seq, again.getListing(kept.listing_id)?.record.listing_hash], [digest, seq, kept.listing_hash], what);
    again.close();
  }
  assert.deepEqual(asked, [], 'no rule was asked about anything that is on record');
});
