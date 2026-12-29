// What the core is used through when nothing but the core is there: the client, a node somebody
// starts from the command line, a home node that passes messages on, and what an operator asks.
//
// The demonstration console, the adapter for agents and the simulation are kept in repositories
// of their own. Their tests ran these parts of the core in passing; here they are run on purpose.
// Everything is on this machine, between made-up parties and nodes this file starts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT, startNodes, person, termsFor, inDays, adminStatus, adminSync, spawnNode, kill, freePort, tmpDir } from './helpers.js';
import { Agent, Key, simpleTerms, dueAt, verifyContract } from '../src/sdk/client.js';
import { OmppNode } from '../src/node/node.js';
import { listen } from '../src/node/server.js';

const note = [{ kind: 'note', title: 'x' }];
const request = (who, title, o) => who.publish({ side: 'request', category: 'service', title, units_total: 1, valid_until: inDays(5) }, o);
const pause = () => new Promise((r) => setTimeout(r, 5));

test('a host that is away: every step sent through the home node is kept there, said to be queued, and arrives once when the host is back', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }, { name: 'beta' }], { pinPeers: true });
  t.after(nodes.stop);
  const { alpha, beta } = nodes;
  const owner = await person(alpha, 'owner');
  // maker is at home at beta and deals at alpha through it; what its client asks and is answered is written down
  const trace = [];
  const maker = new Agent({ key: Key.generate(), home: beta.url, name: 'maker', onTrace: (x) => trace.push(x) });
  await maker.register({ display_name: 'maker', kind: 'person' });
  const to = { to: alpha.did };
  await maker.must('participant.register', { display_name: 'maker', kind: 'person' }, to);
  assert.deepEqual([trace.length > 2, trace.at(-1).actor, trace.at(-1).method, trace.at(-1).http, typeof trace.at(-1).response.receipt], [true, 'maker', 'POST', 200, 'object']);

  // The host takes no message for a while. Questions still reach it: a client asks before it sends.
  const real = beta.fetch;
  const away = () => (beta.fetch = async (url, init) => (String(url).endsWith('/messages') ? new Response('', { status: 502 }) : real(url, init)));
  const back = async () => {
    beta.fetch = real;
    await beta.pumpRelay();
  };
  /** Sent while the host was away: kept, no receipt yet. Returns what the host answered once it was back. */
  const later = async (step) => {
    away();
    const kept = await step();
    assert.deepEqual([kept.relay.status, kept.receipt, kept.relay.attempts], ['queued', null, 1]);
    assert.equal((await adminStatus(beta.url)).relay.queued, 1, 'the operator of the home node sees what waits');
    await back();
    const arrived = await maker.post(kept.envelope);
    assert.deepEqual([arrived.relay.status, arrived.receipt.status, (await adminStatus(beta.url)).relay.queued], ['delivered', 'recorded', 0]);
    return arrived.receipt.result;
  };

  const pub = await request(owner, 'A job');
  const terms = (price) => termsFor({ provider: maker.did, customer: owner.did, price });
  // a proposal
  const first = await later(() => maker.propose({ ...to, listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: terms(1000) }));
  // the acceptance of what the owner proposed back
  const counter = await owner.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: first.thread_id, terms: terms(900) });
  const { contract_id } = await later(() => maker.accept({ ...to, thread_id: first.thread_id, proposal_hash: counter.proposal_hash }));
  // an amendment, which the owner then sees waiting in the list of its contracts
  const more = (amount_minor) => (x) => void x.obligations.push({ id: 'extra', kind: 'pay', debtor: 'customer', what: 'An extra', amount_minor, after: ['work'] });
  const asked = await later(() => maker.amend({ ...to, contract_id, change: more(200) }));
  const listed = (await owner.query('contracts.list')).items.find((c) => c.contract_id === contract_id);
  assert.deepEqual([listed.open_amendment, listed.revision, listed.status], [asked.proposal_hash, 1, 'active']);
  // the acceptance of the amendment the owner proposed instead
  const instead = await owner.amend({ contract_id, change: more(150) });
  const amended = await later(() => maker.acceptAmendment({ ...to, contract_id, proposal_hash: instead.proposal_hash }));
  assert.equal(amended.revision, 2);
  // a delivery
  await later(() => maker.deliver({ ...to, contract_id, evidence: note }));
  const record = await owner.contract({ contract_id });
  assert.deepEqual([record.revision, record.totals.customer_owes_minor, record.obligations.find((o) => o.id === 'work').deliveries.length, (await owner.query('contracts.list')).items[0].open_amendment], [2, 1050, 1, null]);

  // the record of a contract is checked by the client: a proposal that says another place in its chain than it has is found
  assert.deepEqual(verifyContract(record), []);
  const lied = structuredClone(record);
  lied.amendments[0].seq = 7;
  assert.ok(verifyContract(lied).some((p) => /sequence number does not match its place/.test(p)), JSON.stringify(verifyContract(lied)));

  // the operator: who the node knows, and a round of its background work asked for by hand
  const status = await adminStatus(beta.url);
  assert.deepEqual([status.peers.map((p) => [p.url, p.did]), status.relay.total], [[[alpha.url, alpha.did]], 6]);
  const round = await adminSync(beta.url);
  assert.deepEqual(round.peers.map((p) => [p.url, p.error]), [[alpha.url, null]]);
  // after that round a search at the home node shows its own listings and those of the host it knows, the newest first
  await request(maker, 'Asked at home');
  assert.deepEqual((await maker.search({ status: 'any' })).items.map((i) => [i.summary.title, i.origin]), [['Asked at home', 'local'], ['A job', 'peer']]);

  // A home node that somebody starts with nothing said about how long it waits for a host passes a message on all the same.
  const port = await freePort();
  const gamma = OmppNode.open({ dataDir: tmpDir('ompp-gamma-'), name: 'gamma', url: `http://127.0.0.1:${port}`, peers: [alpha.url], relayIntervalMs: 0, syncIntervalMs: 0 });
  const { server } = await listen(gamma, { port });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    gamma.close();
  });
  await gamma.syncPeers();
  const guest = await person(gamma, 'guest');
  assert.equal((await guest.must('participant.register', { display_name: 'guest', kind: 'person' }, to)).relay.status, 'delivered');
  assert.deepEqual([(await guest.query('whoami', {}, to)).registered, (await guest.query('whoami', {}, to)).node], [true, alpha.did]);
});

test('what a party sees of its own: who was given access to a listing, and the listings of a search with the newest first', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }]);
  t.after(nodes.stop);
  const { alpha } = nodes;
  const owner = await person(alpha, 'owner');
  const guest = await person(alpha, 'guest');
  const closed = await request(owner, 'For one party only', { addressedTo: [guest.did] });
  const mine = (await owner.query('listings.mine')).items.find((l) => l.listing_id === closed.listing_id);
  const access = await owner.query('access.list', { listing_id: closed.listing_id });
  assert.deepEqual([mine.grants.map((g) => g.grantee), access.grants.map((g) => [g.grantee, typeof g.at]), access.listing_id], [[guest.did], [[guest.did, 'string']], closed.listing_id]);
  // three public listings, published one after the other: a search shows them newest first, and not the one that is addressed
  const titles = ['first', 'second', 'third'];
  for (const title of titles) {
    await pause();
    await request(owner, title);
  }
  const found = await guest.search({ scope: 'local' });
  assert.deepEqual([found.items.map((i) => i.summary.title), found.dropped], [['third', 'second', 'first'], []]);
});

test('terms and mandates as the client builds them: a period for review, a day something is due, a note on a mandate', () => {
  const owner = new Agent({ key: Key.generate(), home: 'http://127.0.0.1:9' });
  const terms = simpleTerms({ provider: 'did:key:p', customer: 'did:key:c', title: 'Work', amount_minor: 100, due_by: inDays(3), review_days: 4 });
  const work = terms.obligations.find((o) => o.kind === 'deliver');
  assert.deepEqual([work.review_days, work.due.by === dueAt(work), dueAt({ due: { within_days: 2 } }), dueAt({})], [4, true, null, null]);
  const mandate = owner.delegate({ agent: Key.generate().did, scopes: ['read'], note: 'reads only' });
  assert.deepEqual([mandate.note, mandate.principal], ['reads only', owner.did]);
});

test('a node started from the command line: by flags or by environment, it says what it is, stops when asked, and says why it does not start', async (t) => {
  const cli = join(ROOT, 'src/node/cli.js');
  // by flags, closed to new participants, passing nothing on, with a peer whose key is named
  const pinned = Key.generate().did;
  const flagged = await spawnNode({ name: 'by flags', port: await freePort(), dataDir: tmpDir('ompp-cli-'), peers: [`http://127.0.0.1:9=${pinned}`], extraArgs: ['--registration', 'closed', '--relay', 'off', '--description', 'A made-up node'] });
  t.after(() => kill(flagged.child));
  const said = await (await fetch(flagged.url + '/.well-known/ompp')).json();
  assert.deepEqual([flagged.info.name, flagged.info.node, said.node, said.description, said.policies.registration, said.policies.relay], ['by flags', said.node, flagged.info.node, 'A made-up node', 'closed', 'off']);
  assert.deepEqual((await (await fetch(flagged.url + '/admin/status', { headers: { authorization: 'Bearer test-admin-token' } })).json()).peers.map((p) => [p.url, p.did, p.pinned_by]), [['http://127.0.0.1:9', pinned, 'config']]);
  const stranger = new Agent({ key: Key.generate(), home: flagged.url });
  assert.equal((await stranger.send('participant.register', { display_name: 'x', kind: 'person' })).error.code, 'forbidden');
  // asked to stop, it stops in order
  const ended = new Promise((resolve) => flagged.child.once('exit', (code, signal) => resolve([code, signal])));
  flagged.child.kill('SIGTERM');
  assert.deepEqual(await ended, [0, null]);

  // by environment alone, as a service starts it
  const port = await freePort();
  const child = spawn(process.execPath, ['--max-old-space-size=128', cli], {
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE ?? '', OMPP_PORT: String(port), OMPP_HOST: '127.0.0.1', OMPP_DATA: tmpDir('ompp-cli-env-'), OMPP_NAME: 'by environment', OMPP_URL: `http://127.0.0.1:${port}`, OMPP_PEERS: 'http://127.0.0.1:9', OMPP_ADMIN_TOKEN: 'from-the-environment', OMPP_DESCRIPTION: 'Started by a service' },
  });
  t.after(() => kill(child));
  const line = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('"listening"')) resolve(JSON.parse(out.split('\n').find((l) => l.includes('"listening"'))));
    });
    child.once('exit', (code) => reject(new Error(`the node ended with ${code}`)));
  });
  const status = await (await fetch(line.url + '/admin/status', { headers: { authorization: 'Bearer from-the-environment' } })).json();
  assert.deepEqual([line.name, line.url, status.name, status.peers.map((p) => p.url), (await (await fetch(line.url + '/.well-known/ompp')).json()).description], ['by environment', `http://127.0.0.1:${port}`, 'by environment', ['http://127.0.0.1:9'], 'Started by a service']);
  child.kill('SIGINT');
  await new Promise((resolve) => child.once('exit', resolve));

  // it says how it is started, and why it does not start: here, a data directory that another node is using
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.deepEqual([help.status, /usage: ompp-node --name NAME --port PORT --data DIR/.test(help.stdout)], [0, true]);
  const dataDir = tmpDir('ompp-cli-taken-');
  const holder = await spawnNode({ name: 'holder', port: await freePort(), dataDir });
  t.after(() => kill(holder.child));
  const refused = await spawnNode({ name: 'second', port: await freePort(), dataDir }).catch((e) => e);
  if (refused.child) await kill(refused.child); // it must not start; if it does, it is not left running
  assert.ok(refused.exitCode === 2 && /refusing to start: .* is in use by process [0-9]+/.test(refused.stderr), String(refused.message));
  await kill(holder.child, 'SIGTERM');
});

test('the entry for the protocol\'s primitives gives the names its page lists, the very objects the node works with, and a list of message types nobody can change', async (t) => {
  const protocol = await import('ompp-core/protocol');
  assert.deepEqual(Object.keys(protocol).sort(), ['Key', 'MESSAGE_TYPES', 'OMPP_VERSION', 'OmppError', 'SKEW', 'buildEnvelope', 'canonicalize', 'contentHash', 'fail', 'hashOf', 'parseTime', 'sha256', 'signObject', 'termsHash', 'verifyObject']);
  const inside = { ...(await import('../src/core/envelope.js')), ...(await import('../src/core/canonical.js')), ...(await import('../src/core/errors.js')), Key };
  for (const name of Object.keys(protocol).filter((n) => n !== 'MESSAGE_TYPES')) assert.equal(protocol[name], inside[name], name);
  assert.deepEqual([...protocol.MESSAGE_TYPES], inside.MESSAGE_TYPES);
  assert.throws(() => protocol.MESSAGE_TYPES.push('made.up'), TypeError);
  assert.deepEqual([protocol.OMPP_VERSION, protocol.SKEW, protocol.MESSAGE_TYPES.includes('listing.publish'), inside.MESSAGE_TYPES.includes('made.up')], ['0.1', 300_000, true, false]);

  // signed with it, an object is taken by whoever checks with it, and by nobody for another key or after a change
  const [key, other] = [protocol.Key.generate(), protocol.Key.generate()];
  const signed = protocol.signObject({ ompp: protocol.OMPP_VERSION, object: 'made-up', said: 'SYNTHETIC' }, key);
  assert.deepEqual([protocol.verifyObject(signed, key.did), protocol.verifyObject(signed, other.did), protocol.verifyObject({ ...signed, said: 'something else' }, key.did)], [true, false, false]);
  assert.equal(protocol.contentHash(signed), protocol.hashOf(Object.fromEntries(Object.entries(signed).filter(([k]) => k !== 'sig'))));
  assert.equal(protocol.sha256(protocol.canonicalize({ b: 1, a: 2 })), protocol.hashOf({ a: 2, b: 1 }));
  const refusal = new protocol.OmppError('forbidden', 'not here', { reason: 'made-up' });
  assert.deepEqual([refusal.status, refusal.toJSON().code, refusal.toJSON().details], [403, 'forbidden', { reason: 'made-up' }]);
  assert.throws(() => protocol.fail('forbidden', 'not here'), protocol.OmppError);

  // an envelope built with it is one a node takes
  const nodes = await startNodes([{ name: 'alpha' }]);
  t.after(nodes.stop);
  const envelope = protocol.buildEnvelope({ key, type: 'participant.register', body: { display_name: 'made up', kind: 'person' }, aud: nodes.alpha.did });
  const answer = await (await fetch(`${nodes.alpha.url}/ompp/v0/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ envelope }) })).json();
  assert.deepEqual([answer.receipt.status, answer.receipt.message_hash], ['recorded', protocol.contentHash(envelope)]);
});
