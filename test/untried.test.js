// Rules of the core that no other test had ever tried, found by going through every
// uncovered branch of the critical files. Each test states what must come out.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { startNodes, person, agentFor, termsFor, eur, inDays, rejects, fakeClock, tmpDir, ob, ALL_SCOPES } from './helpers.js';
import { Agent, Key, verifyContract, verifyListingRecord, mandateId, sha256 } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';
import { buildEnvelope, buildMandate, signObject, contentHash, sameAddress } from '../src/core/envelope.js';
import { didFromPublicKey, verifyBytes } from '../src/core/keys.js';
import { SchemaRegistry } from '../src/core/schema.js';
import { hashOf } from '../src/core/canonical.js';
import { fetchRetry } from '../src/core/http.js';

const RAIL = 'https://openmarketplaceprotocol.org/rails/simulated';
const note = [{ kind: 'note', title: 'x' }];
const DAY = 86_400_000;
const publish = (who, extra = {}, o) => who.publish({ side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5, who.clock()), ...extra }, o);
const bid = (who, pub, owner, price = 1000, extra) => who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: who.principal, customer: owner.principal, price, extra }) });
const cite = (p) => ({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
const reopen = (dataDir, url, extra = {}) => OmppNode.open({ dataDir, name: 'alpha', url, relayIntervalMs: 0, syncIntervalMs: 0, ...extra });
async function world(t, spec = {}, options = {}) {
  const nodes = await startNodes([{ name: 'alpha', ...spec }], options);
  t.after(nodes.stop);
  nodes.alpha.log = () => {};
  const [owner, maker, other] = [await person(nodes.alpha, 'owner', options), await person(nodes.alpha, 'maker', options), await person(nodes.alpha, 'other', options)];
  const contract = async (price = 1000, extra) => (await owner.accept(cite(await bid(maker, await publish(owner), owner, price, extra)))).contract_id;
  return { alpha: nodes.alpha, owner, maker, other, contract };
}
const status = async (who, listing_id) => (await who.search({ status: 'any' })).items.find((i) => i.summary.listing_id === listing_id).summary.status;

// ───────────────────────────── listings and proposals ─────────────────────────────

test('listing: sold out it closes, with more units it opens again, and it cannot begin or be accepted in the past', async (t) => {
  const clock = fakeClock();
  const { owner, maker, other } = await world(t, {}, { clock });
  const pub = await publish(owner);
  const late = await bid(other, pub, owner);
  await owner.accept(cite(await bid(maker, pub, owner)));
  assert.equal(await status(owner, pub.listing_id), 'closed');
  await rejects(owner.accept(cite(late)), 'listing_closed');
  const revised = await publish(owner, { listing_id: pub.listing_id, revision: 2, units_total: 2 });
  assert.equal(await status(owner, pub.listing_id), 'open');
  await owner.accept(cite(late)); // the offer had been alive all the time
  assert.equal(revised.revision, 2);
  await rejects(publish(owner, { valid_until: inDays(-1, clock()) }), 'listing_expired');
  const short = await publish(owner, { valid_until: inDays(1, clock()) });
  const p = await bid(maker, short, owner);
  clock.advance(1.5 * DAY);
  assert.equal(await status(owner, short.listing_id), 'expired');
  await rejects(owner.accept(cite(p)), 'listing_expired');
  assert.ok((await owner.search({ status: 'expired' })).items.length === 1);
});

test('proposal: neither expired nor too long, and about one thing', async (t) => {
  const { owner, maker, alpha } = await world(t);
  const pub = await publish(owner);
  const terms = termsFor({ provider: maker.did, customer: owner.did, price: 5 });
  const body = { listing_id: pub.listing_id, listing_hash: pub.listing_hash, seq: 1, supersedes: null, terms, valid_until: inDays(2) };
  const code = async (change) => (await maker.send('proposal.submit', { ...body, ...change })).error?.code ?? 'recorded';
  assert.equal(await code({ valid_until: inDays(-1) }), 'proposal_expired');
  assert.equal(await code({ valid_until: inDays(alpha.engine.policies.max_proposal_validity_seconds / 86400 + 1) }), 'terms_invalid');
  assert.equal(await code({ listing_id: undefined, listing_hash: undefined }), 'schema_invalid');
  assert.equal(await code({}), 'recorded');
  const thread_id = (await maker.query('threads.list')).items[0].thread_id;
  await rejects(maker.withdrawProposal({ thread_id, proposal_hash: 'sha256:' + '00'.repeat(32) }), 'proposal_mismatch');
  await rejects(owner.accept({ thread_id, proposal_hash: 'sha256:' + '00'.repeat(32) }), 'proposal_mismatch'); // the client does not even ask
});

test('access: not for oneself, not on a withdrawn listing, revoked by the owner only', async (t) => {
  const { owner, maker, other } = await world(t);
  const pub = await publish(owner);
  await rejects(owner.requestAccess({ listing_id: pub.listing_id }), 'invalid_state');
  await rejects(owner.grantAccess({ listing_id: pub.listing_id, grantee: owner.did }), 'invalid_state');
  await owner.grantAccess({ listing_id: pub.listing_id, grantee: maker.did });
  await rejects(other.revokeAccess({ listing_id: pub.listing_id, grantee: maker.did }), 'forbidden');
  await owner.withdrawListing(pub.listing_id);
  await rejects(maker.requestAccess({ listing_id: pub.listing_id }), 'listing_closed');
});

test('identifiers: a derived id that is taken is refused, never overwritten', async (t) => {
  const { alpha, owner, maker } = await world(t);
  const env = buildEnvelope({ key: owner.key, type: 'listing.publish', aud: alpha.did, body: { revision: 1, side: 'request', category: 'service', title: 'x', units_total: 1, valid_until: inDays(5) } });
  const [listings, contracts] = [alpha.engine.state.listings, alpha.engine.state.contracts];
  const lst = 'lst_' + contentHash(env).slice(7, 31);
  listings.set(lst, 'taken');
  assert.equal((await owner.post(env)).error.code, 'id_reuse_conflict');
  assert.equal(listings.get(lst), 'taken');
  listings.delete(lst);
  const p = await bid(maker, await publish(owner), owner);
  const { envelope } = (await owner.thread({ thread_id: p.thread_id })).proposals[0];
  const accept = buildEnvelope({ key: owner.key, type: 'proposal.accept', aud: alpha.did, body: { ...cite(p), terms_hash: hashOf(envelope.body.terms) } });
  const ctr = 'ctr_' + contentHash(accept).slice(7, 31);
  contracts.set(ctr, 'taken');
  assert.equal((await owner.post(accept)).error.code, 'id_reuse_conflict');
  assert.equal(contracts.get(ctr), 'taken');
  contracts.delete(ctr);
});

// ───────────────────────────── contracts ─────────────────────────────

test('cancellation: what an amendment had already removed keeps its history', async (t) => {
  const { owner, maker, contract } = await world(t);
  const contract_id = await contract();
  const a = await maker.amend({ contract_id, change: (x) => { const [w, p] = x.obligations; x.obligations = [w, { ...p, id: 'less', amount_minor: 900 }]; } });
  await owner.acceptAmendment({ contract_id, proposal_hash: a.proposal_hash });
  await rejects(owner.must('settlement.instruct', { contract_id, obligation: 'nothing', amount: eur(1) }), 'not_found');
  await rejects(owner.settle({ contract_id, obligation: 'work' }), 'no_open_obligation');
  await rejects(owner.acceptAmendment({ contract_id, proposal_hash: 'sha256:' + '00'.repeat(32) }), 'proposal_mismatch');
  await owner.cancel({ contract_id, reason: 'x' });
  const c = await owner.contract({ contract_id });
  assert.deepEqual(c.obligations.map((o) => [o.id, o.state, o.revision_voided]), [['work', 'void', 2], ['payment', 'void', 2], ['less', 'void', 2]]);
});

test('settlement: two starts at once pay once, and a report that comes after closing is not lost', async (t) => {
  let answer;
  const asked = [];
  const rails = { [RAIL]: { id: RAIL, simulated: true, settle: (x) => (asked.push(x.instruction), new Promise((r) => (answer = r))) } };
  const dataDir = tmpDir('ompp-twice-');
  const { alpha, owner, maker, contract } = await world(t, { dataDir, rails });
  const contract_id = await contract();
  const d = await maker.deliver({ contract_id, evidence: note });
  await owner.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
  const paying = owner.settle({ contract_id });
  while (!asked.length) await new Promise((r) => setTimeout(r, 5));
  const first = answer;
  alpha.start(); // asks the rail again for what is still settling
  const second = answer;
  first({ ok: true, reference: 'sim_1' });
  await paying;
  const settled = alpha.journal.seq;
  second({ ok: false, reference: 'sim_2' });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([alpha.journal.seq, ob(await owner.contract({ contract_id }), 'payment').settlement.reference], [settled, 'sim_1'], 'the second report changes nothing');
  // the node is closed while the rail is still thinking
  const other = await contract();
  const e = await maker.deliver({ contract_id: other, evidence: note });
  await owner.acceptDelivery({ contract_id: other, delivery_hash: e.delivery_hash });
  void owner.settle({ contract_id: other }).catch(() => {});
  while (asked.length < 3) await new Promise((r) => setTimeout(r, 5));
  alpha.close();
  answer({ ok: true, reference: 'sim_3' });
  await new Promise((r) => setTimeout(r, 10));
  const again = reopen(dataDir, alpha.url, { rails: { [RAIL]: { id: RAIL, simulated: true, settle: async (x) => (asked.push(x.instruction), { ok: true, reference: 'sim_4' }) } } });
  again.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ob(again.engine.state.contracts.get(other), 'payment').settlement.reference, 'sim_4');
  assert.equal(asked[2], asked[3], 'asked again with the same instruction');
  again.close();
});

// ───────────────────────────── the node ─────────────────────────────

test('node: closed registration, wrong use of the query endpoint, and what an unregistered asker is told', async (t) => {
  const { alpha, owner } = await world(t);
  const post = async (path, env) => (await fetch(alpha.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ envelope: env }) })).json();
  const guest = Key.generate();
  const env = (type, body, extra) => buildEnvelope({ key: guest, type, body, aud: alpha.did, ...extra });
  assert.equal((await post('/ompp/v0/query', env('access.request', { listing_id: 'lst_000000000000000000000000' }))).error.code, 'unsupported_type');
  assert.equal((await post('/ompp/v0/query', env('query', { q: 'everything' }))).error.code, 'schema_invalid');
  assert.equal((await post('/ompp/v0/query', env('query', { q: 'thread.get' }))).error.code, 'schema_invalid');
  assert.equal((await post('/ompp/v0/query', env('query', { q: 'whoami' }))).result.registered, false);
  assert.equal((await post('/ompp/v0/query', env('query', { q: 'peers.list' }))).error.code, 'registration_required');
  assert.throws(() => alpha.engine.query(env('query', { q: 'whoami' }, { aud: guest.did }), Date.now()), { code: 'wrong_audience' });
  const back = signObject({ ...env('query', { q: 'whoami' }), created_at: new Date(Date.now() + 200_000).toISOString(), expires_at: new Date(Date.now() + 100_000).toISOString(), sig: undefined }, guest);
  assert.equal((await post('/ompp/v0/query', back)).error.code, 'schema_invalid'); // it ends before it begins
  assert.deepEqual((await owner.query('peers.list')).items, []);
  const shut = await startNodes([{ name: 'shut', policies: { registration: 'closed' } }]);
  t.after(shut.stop);
  await rejects(person(shut.shut, 'x'), 'forbidden');
});

test('node: a fault in the program is answered as an internal error that tells nothing', async (t) => {
  const { alpha, owner } = await world(t);
  const logged = [];
  alpha.log = (...x) => logged.push(x.join(' '));
  const plan = alpha.engine.plan;
  alpha.engine.plan = () => { throw new TypeError('secret detail at /somewhere'); };
  t.after(() => (alpha.engine.plan = plan));
  const r = await owner.send('listing.withdraw', { listing_id: 'lst_000000000000000000000000' });
  assert.deepEqual([r.http, r.error.code, JSON.stringify(r.receipt).includes('secret')], [500, 'internal_error', false]);
  assert.match(logged.join(), /secret detail/);
});

test('documents: size and content have to be what the message says; notices without documents get in nobody\'s way', async (t) => {
  const { owner, maker, contract } = await world(t);
  const bytes = Buffer.from('SYNTHETIC');
  const put = (body, sidecar) => owner.send('blob.put', { hash: sha256(bytes), size: bytes.length, media_type: 'text/plain', ...body }, { sidecar });
  assert.equal((await put({})).error.code, 'blob_mismatch');
  assert.equal((await put({ size: 1 }, { content_b64: bytes.toString('base64') })).error.code, 'blob_mismatch');
  assert.ok((await put({}, { content_b64: bytes.toString('base64') })).ok);
  const contract_id = await contract();
  await owner.notify({ contract_id, text: 'no attachment' });
  await rejects(maker.getDocument({ hash: sha256(bytes) }), 'forbidden');
  await owner.notify({ contract_id, text: 'attached', evidence: [{ kind: 'document', title: 'x', hash: sha256(bytes), stored: true }] });
  assert.equal((await maker.getDocument({ hash: sha256(bytes) })).bytes.toString(), 'SYNTHETIC');
  // a node that hands out other bytes than were asked for
  const query = maker.query.bind(maker);
  maker.query = async (...a) => ({ ...(await query(...a)), content_b64: Buffer.from('something else').toString('base64') });
  await rejects(maker.getDocument({ hash: sha256(bytes) }), 'blob_mismatch');
});

test('start: with the usual intervals; an unfinished last line is dropped and logged; a forged result of the rail is refused', async (t) => {
  const dataDir = tmpDir('ompp-start-');
  const { alpha, owner, maker, contract } = await world(t, { dataDir });
  const contract_id = await contract();
  const d = await maker.deliver({ contract_id, evidence: note });
  await owner.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
  await owner.settle({ contract_id });
  alpha.close();
  const file = join(dataDir, 'journal.jsonl');
  const sound = readFileSync(file, 'utf8');
  appendFileSync(file, '{"seq":99,"unfin');
  const logged = [];
  const again = OmppNode.open({ dataDir, name: 'alpha', url: alpha.url, peers: ['http://127.0.0.1:9'], log: (...x) => logged.push(x.join(' ')) });
  assert.match(logged.join(), /discarded 16 bytes/);
  again.start();
  assert.equal(again.timers.length, 2);
  again.close();
  const lines = sound.trim().split('\n').map((l) => JSON.parse(l));
  const forge = (change) => {
    const copy = structuredClone(lines);
    change(copy);
    copy.forEach((e, i) => {
      e.seq = i + 1;
      if (i) e.prev = copy[i - 1].hash;
      delete e.hash;
      e.hash = hashOf(e);
    });
    writeFileSync(file, copy.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return () => reopen(dataDir, alpha.url);
  };
  assert.throws(forge((l) => l.push(structuredClone(l.at(-1)))), /not settling/); // paid twice
  assert.throws(forge((l) => (l.at(-1).internal.op = 'other')), /unknown internal op/);
  writeFileSync(file, sound);
  reopen(dataDir, alpha.url).close();
});

test('relay: with a private section, to a host that answers nonsense, to one no longer configured, and closed in between', async (t) => {
  const dataDir = tmpDir('ompp-relay2-');
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta', dataDir }], { pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  beta.log = () => {};
  const user = await person(beta, 'user');
  await user.must('participant.register', {}, { to: alpha.did });
  const priv = { salt: 'AAAAAAAAAAAAAAAAAAAAAA', details: 'SYNTHETIC' };
  const listing = { revision: 1, side: 'offer', category: 'goods', title: 'x', units_total: 1, valid_until: inDays(5), private_commitment: hashOf(priv) };
  assert.ok((await user.send('listing.publish', listing, { to: alpha.did, sidecar: { private: priv } })).ok);
  const real = beta.fetch;
  let release;
  beta.fetch = async (url, init) => (String(url).endsWith('/messages') ? new Response('<html>', { status: 500 }) : real(url, init));
  const queued = await user.send('participant.register', { display_name: 'a' }, { to: alpha.did });
  assert.equal(queued.relay.status, 'queued');
  assert.match((await user.relayStatus(queued.envelope.id)).last_error, /HTTP 500 without a receipt/);
  beta.fetch = async (url, init) => (await new Promise((r) => (release = r)), real(url, init));
  const pump = beta.pumpRelay();
  while (!release) await new Promise((r) => setTimeout(r, 2));
  const seq = beta.journal.seq;
  beta.close();
  release();
  await pump;
  assert.equal(beta.journal.seq, seq, 'nothing is written after closing');
  const again = OmppNode.open({ dataDir, name: 'beta', url: beta.url, relayIntervalMs: 0, syncIntervalMs: 0 });
  await again.pumpRelay();
  assert.equal([...again.relay.values()].at(-1).last_error, 'no route');
  again.close();
});

test('mandate: its use is told to a principal whose agent only accepted, or only paid, and to nobody else', async (t) => {
  const { owner, maker, other, contract } = await world(t);
  const limits = { currency: 'EUR', max_per_contract_minor: 5000, max_total_minor: 5000 };
  const [accepts, pays, idle] = [agentFor(owner, { limits }), agentFor(owner, { limits }), agentFor(owner, { limits })];
  const usage = (who, agent) => who.query('mandate.usage', { mandate_id: mandateId(agent.mandate) });
  await accepts.accept(cite(await bid(maker, await publish(owner), owner, 700)));
  const contract_id = await contract(300);
  const d = await maker.deliver({ contract_id, evidence: note });
  await owner.acceptDelivery({ contract_id, delivery_hash: d.delivery_hash });
  await pays.settle({ contract_id });
  assert.deepEqual([(await usage(owner, accepts)).committed_minor, (await usage(owner, pays)).committed_minor], [700, 300]);
  for (const who of [maker, other]) for (const a of [accepts, pays]) await rejects(usage(who, a), 'forbidden');
  await rejects(usage(owner, idle), 'forbidden'); // never used here: the node does not know it
});

test('index: a copy whose time has run out is shown as expired; a peer pinned by key is named before it was ever reached', async (t) => {
  const clock = fakeClock();
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { clock, pinPeers: true });
  t.after(nodes.stop);
  await publish(await person(nodes.alpha, 'owner', { clock }), { valid_until: inDays(1, clock()) });
  await nodes.beta.syncPeers();
  const user = await person(nodes.beta, 'user', { clock });
  assert.equal((await user.search()).items.length, 1);
  clock.advance(2 * DAY);
  assert.deepEqual([(await user.search()).items.length, (await user.search({ status: 'expired' })).items.length], [0, 1]);
  const lone = reopen(tmpDir('ompp-lone-'), 'http://127.0.0.1:7', { peers: [{ url: 'http://127.0.0.1:9', did: nodes.alpha.did }, 'http://127.0.0.1:10'], clock });
  const me = Key.generate();
  const ask = (type, body) => buildEnvelope({ key: me, type, body, aud: lone.did, now: clock() });
  await lone.handleMessage({ envelope: ask('participant.register', {}) });
  assert.deepEqual((await lone.handleQuery({ envelope: ask('query', { q: 'peers.list' }) })).body.result.items, [{ did: nodes.alpha.did, url: 'http://127.0.0.1:9', name: null }]);
  lone.close();
});

test('relay: two attempts at the same time are one; the host sees the message once', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const user = await person(beta, 'user');
  const real = beta.fetch;
  beta.fetch = async (url, init) => (String(url).endsWith('/messages') ? new Response('', { status: 503 }) : real(url, init));
  await user.send('participant.register', {}, { to: alpha.did });
  let sent = 0;
  const waiting = [];
  beta.fetch = async (url, init) => (sent++, await new Promise((r) => waiting.push(r)), real(url, init));
  const both = [beta.pumpRelay(), beta.pumpRelay()];
  while (!waiting.length) await new Promise((r) => setTimeout(r, 2));
  waiting.forEach((r) => r());
  await Promise.all(both);
  assert.deepEqual([sent, alpha.engine.state.participants.has(user.did)], [1, true]);
});

test('http: a browser hides where a redirect leads; it is refused all the same', async () => {
  await assert.rejects(fetchRetry(async () => ({ type: 'opaqueredirect', status: 0 }), 'http://x.example'), { cause: { code: 'REDIRECT_REFUSED' } });
  let tries = 0;
  const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  await assert.rejects(fetchRetry(async () => { tries++; throw reset; }, 'http://x.example'), reset);
  assert.equal(tries, 2, 'once more after a reset connection, and not for ever');
});

// ───────────────────────────── the client, facing a host that lies ─────────────────────────────

test('listing records: each member is checked against what the owner and the host signed', async (t) => {
  const { alpha, owner } = await world(t);
  await publish(owner);
  const [{ record }] = (await owner.search()).items;
  const other = Key.generate();
  const host = (change) => signObject({ ...record, ...change, sig: undefined }, alpha.key);
  const env = (o) => buildEnvelope({ key: owner.key, type: 'listing.publish', aud: alpha.did, body: record.envelope.body, ...o });
  const withEnv = (e) => host({ envelope: e, listing_hash: contentHash(e), listing_id: 'lst_' + contentHash(e).slice(7, 31) });
  const mandate = buildMandate({ principalKey: owner.key, agent: other.did, scopes: ['listing:write'], notBefore: Date.now() - DAY, expiresAt: Date.now() + DAY });
  const lies = {
    'record is incomplete': {},
    'published to a different host': withEnv(env({ aud: other.did })),
    'mandate does not verify': withEnv(env({ key: other, mandate: { ...mandate, note: 'changed' } })),
    'owner mismatch': host({ owner: other.did }),
    'not a listing': withEnv(env({ type: 'listing.withdraw', body: { listing_id: record.listing_id } })),
    'revision mismatch': host({ revision: 2 }),
    'hash mismatch': host({ listing_hash: 'sha256:' + '00'.repeat(32) }),
  };
  for (const [why, r] of Object.entries(lies)) assert.ok(verifyListingRecord(r).some((x) => x.includes(why)), `${why}: ${verifyListingRecord(r)}`);
  // a later revision names its id instead of deriving it
  const second = buildEnvelope({ key: owner.key, type: 'listing.publish', aud: alpha.did, body: { ...record.envelope.body, revision: 2, listing_id: record.listing_id } });
  const revised = host({ envelope: second, listing_hash: contentHash(second), revision: 2 });
  assert.deepEqual([verifyListingRecord(revised), alpha.verifyPeerRecord(revised, alpha.did)], [[], null]);
  const claims = signObject({ ...env({}), on_behalf_of: other.did, sig: undefined }, owner.key);
  assert.match(alpha.verifyPeerRecord(withEnv(claims), alpha.did), /claims a principal without a mandate/);
  assert.equal(alpha.verifyPeerRecord(withEnv(signObject({ ...env({}), on_behalf_of: owner.did, sig: undefined }, owner.key)), alpha.did), null);
  // search drops what does not verify, or comes with another host than signed it
  const real = owner.fetch;
  const answer = (change) => (owner.fetch = async (url, init) => { const j = await (await real(url, init)).json(); change(j); return new Response(JSON.stringify(j)); });
  answer((j) => (j.items[0].host.did = other.did));
  assert.deepEqual([(await owner.search()).items.length, (await owner.search()).dropped[0].problems], [0, ['host mismatch']]);
  owner.fetch = async () => new Response('{}', { status: 503 });
  await rejects(owner.search(), 'search_failed');
  await rejects(new Agent({ key: other, home: alpha.url, fetchImpl: async () => new Response('null') }).describe(), 'bad_descriptor');
});

test('contract record: every citation of a revision, and one message in two places', async (t) => {
  const { alpha, owner, maker, contract } = await world(t);
  const contract_id = await contract();
  const c = await owner.contract({ contract_id });
  const accept = (change, o = {}) => buildEnvelope({ key: owner.key, type: 'proposal.accept', aud: alpha.did, body: { ...c.acceptance.body, ...change }, ...o });
  const form = (acceptance, proposal = c.proposal) => {
    const x = structuredClone(c);
    Object.assign(x, { acceptance, proposal, id: 'ctr_' + contentHash(acceptance).slice(7, 31) });
    Object.assign(x.revisions[0], { acceptance, proposal });
    return x;
  };
  const finds = (x, why) => assert.ok(verifyContract(x).some((p) => p.includes(why)), `${why}: ${verifyContract(x)}`);
  assert.deepEqual(verifyContract(form(accept({}))), []);
  finds(form(accept({ proposal_hash: 'sha256:' + '00'.repeat(32) })), 'cites a different proposal');
  finds(form(accept({ thread_id: 'thr_000000000000000000000000' })), 'belongs to a different thread');
  finds(form(accept({}, { aud: owner.did })), 'addressed to a different host');
  const forOwner = buildMandate({ principalKey: owner.key, agent: maker.did, scopes: ALL_SCOPES, limits: { currency: 'EUR', max_per_contract_minor: 9999, max_total_minor: 9999 }, notBefore: Date.now() - DAY, expiresAt: Date.now() + DAY });
  finds(form(buildEnvelope({ key: maker.key, type: 'proposal.accept', aud: alpha.did, body: c.acceptance.body, mandate: forOwner })), 'signed for one party by the other');
  const noTerms = structuredClone(c);
  delete noTerms.revisions[0].proposal.body.terms;
  finds(noTerms, 'no complete revision');
  const parties = structuredClone(c);
  Object.assign(parties, { provider: c.customer, customer: c.provider });
  finds(parties, 'terms name other parties');
  const twice = structuredClone(c);
  twice.obligations.push(structuredClone(twice.obligations[0]));
  finds(twice, 'listed twice');

  // an amendment that accepts a delivery, signed for its creditor by an agent that may not review
  const d = await maker.deliver({ contract_id, evidence: note });
  const a = await maker.amend({ contract_id, acceptDeliveries: [d.delivery_hash], change: () => undefined });
  await owner.acceptAmendment({ contract_id, proposal_hash: a.proposal_hash });
  const after = await owner.contract({ contract_id });
  const by = (scopes) => {
    const agent = agentFor(owner, { scopes });
    const x = structuredClone(after);
    x.acceptance = x.revisions[1].acceptance = buildEnvelope({ key: agent.key, type: 'proposal.accept', aud: alpha.did, body: after.acceptance.body, mandate: agent.mandate });
    return x;
  };
  assert.deepEqual(verifyContract(by(ALL_SCOPES)), []);
  finds(by(ALL_SCOPES.filter((s) => s !== 'delivery:review')), 'without the scope delivery:review');
  // only the terms of a proposal say "amends", so the scope for amending is asked of the proposer
  const agent = agentFor(maker, { scopes: ALL_SCOPES.filter((s) => s !== 'contract:amend') });
  const x = structuredClone(after);
  x.amendments[0].envelope = buildEnvelope({ key: agent.key, type: 'proposal.submit', aud: alpha.did, body: after.amendments[0].envelope.body, mandate: agent.mandate });
  finds(x, 'lacks the scope contract:amend');
  // terms this contract never had
  const other = structuredClone(after);
  const body = structuredClone(after.amendments[0].envelope.body);
  body.terms.amends.terms_hash = 'sha256:' + '00'.repeat(32);
  const env = buildEnvelope({ key: maker.key, type: 'proposal.submit', aud: alpha.did, body });
  Object.assign(other.amendments[0], { envelope: env, proposal_hash: contentHash(env), terms_hash: hashOf(body.terms), status: 'declined' });
  finds(other, 'changes terms this contract never had');
  // what only a principal can send, sent by an agent
  const reg = structuredClone(after);
  const forged = agentFor(owner, {});
  reg.obligations[0].deliveries[0].envelope = buildEnvelope({ key: forged.key, type: 'participant.register', aud: alpha.did, body: {}, mandate: forged.mandate });
  finds(reg, 'only the principal can send participant.register');
});

test('client: a host that is away does not hide the listings of the others; a wallet keeps its mandate; an answer without a reason', async (t) => {
  const { alpha, owner } = await world(t);
  const guest = await person(alpha, 'guest');
  await publish(owner, {}, { addressedTo: [guest.did] });
  guest.routes.set(owner.did, 'http://127.0.0.1:9');
  const { items, unreachable } = await guest.addressedListings();
  assert.deepEqual([items.length, unreachable], [1, [{ host: owner.did, code: 'unreachable' }]]);
  const agent = agentFor(owner, {});
  assert.deepEqual(Agent.fromWallet(JSON.parse(JSON.stringify(agent.exportWallet()))).mandate, agent.mandate);
  assert.equal(owner.exportWallet().mandate, undefined);
  const real = owner.fetch;
  owner.fetch = async (url, init) => (String(url).endsWith('/messages') ? new Response('{}', { status: 418 }) : real(url, init));
  await rejects(owner.register(), 'unknown');
});

// ───────────────────────────── primitives ─────────────────────────────

test('primitives: keys, addresses and schemas refuse what they cannot use', () => {
  assert.throws(() => new Key(Buffer.alloc(31)), /32 bytes/);
  assert.throws(() => new Key('x'.repeat(32)), /32 bytes/);
  assert.throws(() => didFromPublicKey(Buffer.alloc(33)), /32 bytes/);
  assert.equal(verifyBytes('did:web:example.org', Buffer.from('x'), Buffer.alloc(64)), false);
  assert.equal(sameAddress('not an address', 'http://x'), false);
  assert.equal(sameAddress('http://x:80/', 'http://X'), true);
  // the cache of parsed keys is emptied when it is full, and verifying goes on
  const key = Key.generate();
  const sig = key.sign(Buffer.from('m'));
  for (let i = 0; i < 5002; i++) verifyBytes(didFromPublicKey(randomBytes(32)), Buffer.from('m'), sig);
  assert.ok(verifyBytes(key.did, Buffer.from('m'), sig));

  const add = (s) => new SchemaRegistry().add({ $id: 'https://x.example/s', ...s });
  assert.throws(() => new SchemaRegistry().add({ type: 'object' }), /needs \$id/);
  assert.throws(() => add({ type: 'int' }), /unknown type "int"/); // it would have refused every value, silently
  assert.throws(() => add({ properties: { a: { type: ['string', 'nil'] } } }), /unknown type "nil"/);
  assert.throws(() => add({ items: [{ type: 'string' }] }), /a list where a schema belongs/);
  const reg = add({ properties: { a: false, b: { type: ['string', 'null'] }, c: { enum: [0.5, 1] }, d: true } });
  const errors = (v) => reg.validate('https://x.example/s', v).length;
  assert.deepEqual([errors({ a: 1 }), errors({ b: null }), errors({ b: 1 }), errors({ c: 0.5 }), errors({ c: 0.6 }), errors({ d: 1 })], [1, 0, 1, 0, 1, 0]);
  assert.deepEqual([reg.has('https://x.example/s'), reg.has('https://x.example/other')], [true, false]);
  assert.throws(() => reg.validate('https://x.example/other', {}), /unknown schema/);
});

test('http: preflight and the published description', async (t) => {
  const { alpha } = await world(t);
  assert.equal((await fetch(alpha.url + '/ompp/v0/messages', { method: 'OPTIONS' })).status, 204);
  assert.equal((await (await fetch(alpha.url + '/ompp/v0/openapi.json')).json()).info.version, '0.1.0');
});
