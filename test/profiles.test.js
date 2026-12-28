// How a node comes to offer a profile: it holds none and knows none by name. Its operator names
// the directories to read profiles from and, for the profiles that declare rules, hands it the
// code of those rules. Nothing else makes a node offer a profile, and nothing a message says
// makes a node load code.
//
// The profiles here are the examples of this repository (spec/example-profiles) and ones made
// up on the spot. Everything is on this machine, between made-up parties.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, EXAMPLES, EXAMPLE, startNodes, person, agentFor, termsFor, inDays, rejects, fakeClock, spawnNode, kill, freePort, tmpDir } from './helpers.js';
import { RULE_INTERFACE, HOOKS, EXAMPLE_PROFILES, ruleSet, importRules, loadAll, loadProfiles, findProfiles } from '../src/profiles/index.js';
import * as forRules from '../src/profiles/interface.js';
import { loadSpecSchemas } from '../src/core/schema.js';
import { sha256 } from '../src/sdk/client.js';

const RULES_FILE = join(ROOT, 'spec/example-profiles/rules.js');
const names = (profiles) => [...profiles.values()].map((p) => p.name).sort();

test('rule code is handed over by the operator, says which interface it was written for, and is refused when it is anything else', async () => {
  assert.deepEqual([RULE_INTERFACE, HOOKS.length, Object.keys(forRules).sort()], ['ompp-rules/1', 8, ['HOOKS', 'RULE_INTERFACE', 'allocate', 'canonicalize', 'convert', 'fail', 'hashOf', 'parseTime', 'profileId']]);
  // from a file the operator names: the examples of this repository, written against the package by its name
  const [set] = await importRules([RULES_FILE]);
  assert.deepEqual([set.interface, Object.keys(set.profiles).map((id) => id.split('/').at(-2)).sort()], [RULE_INTERFACE, ['first-recorded', 'stated', 'stated-briefly']]);
  const rules = ruleSet([set]);
  assert.deepEqual([rules.size, rules.get(EXAMPLE.stated).rules, ruleSet().size, ruleSet([]).size], [3, ['R1', 'R2', 'R3'], 0, 0]);
  // a file that is no rule code
  const other = join(tmpDir('ompp-rules-'), 'other.mjs');
  writeFileSync(other, 'export const something = 1;\n');
  await assert.rejects(importRules([other]), /other\.mjs exports no omppRules/);

  // written for another interface, handed over twice, or not what the interface names: refused, each in words
  const impl = { rules: ['R1'], onProposal() {} };
  const set1 = (profiles, version = RULE_INTERFACE) => ({ interface: version, profiles });
  for (const [sets, why] of [
    [[set1({ 'urn:x:p': impl }, 'ompp-rules/2')], /written for the interface "ompp-rules\/2"; this node has ompp-rules\/1/],
    [[null], /written for the interface null/],
    [[{ profiles: { 'urn:x:p': impl } }], /written for the interface null/],
    [[set1({ 'urn:x:p': impl }), set1({ 'urn:x:p': impl })], /rule code for profile urn:x:p was handed over twice/],
    [[set1({ 'urn:x:p': { onProposal() {} } })], /urn:x:p is not what the interface ompp-rules\/1 names: it lists no rules/],
    [[set1({ 'urn:x:p': { rules: [1] } })], /it lists no rules/],
    [[set1({ 'urn:x:p': null })], /it lists no rules/],
    [[set1({ 'urn:x:p': { ...impl, onPropose() {} } })], /is not what the interface ompp-rules\/1 names: onPropose/], // a hook under a name the node never calls
    [[set1({ 'urn:x:p': { ...impl, onDelivery: true } })], /names: onDelivery/],
    [[set1({ 'urn:x:p': { ...impl, decides: 'yes' } })], /names: decides/],
  ]) assert.throws(() => ruleSet(sets), why);
  assert.equal(ruleSet([set1({ 'urn:x:p': { ...impl, decides: true } }), set1({}), { interface: RULE_INTERFACE }]).get('urn:x:p').decides, true);
});

test('a node offers what it was told of and has the code for: without any, no profile; without the code, the vocabulary only; and it says what it leaves out', () => {
  assert.deepEqual([names(loadAll().profiles), names(loadAll([EXAMPLE_PROFILES]).profiles)], [[], ['labelled']]);
  const said = [];
  const all = loadProfiles(loadSpecSchemas(), EXAMPLES.profileDirs, (m) => said.push(m), ruleSet(EXAMPLES.rules));
  assert.deepEqual([names(all), said], [['first-recorded', 'labelled', 'stated', 'stated-briefly'], []]);
  const [stated, mechanism, label] = [all.get(EXAMPLE.stated), all.get(EXAMPLE['first-recorded']), all.get(EXAMPLE.labelled)];
  assert.deepEqual([stated.kind, stated.parts, typeof stated.onProposal, typeof stated.onDelivery, stated.onBid, stated.decides], ['domain', ['terms', 'delivery'], 'function', 'function', undefined, false]);
  assert.deepEqual([mechanism.kind, mechanism.decides, HOOKS.filter((h) => mechanism[h]).length, label.rules, HOOKS.filter((h) => label[h])], ['mechanism', true, 6, [], []]);

  // code for a part of what a profile declares is no code for it; a profile that restricts one the node does not offer goes with it
  const some = (ids) => ({ interface: RULE_INTERFACE, profiles: Object.fromEntries(Object.entries(EXAMPLES.rules[0].profiles).filter(([id]) => ids.includes(id))) });
  const without = loadProfiles(loadSpecSchemas(), EXAMPLES.profileDirs, (m) => said.push(m), ruleSet([some([EXAMPLE['stated-briefly'], EXAMPLE['first-recorded']])]));
  assert.deepEqual(names(without), ['first-recorded', 'labelled']);
  assert.deepEqual(said.map((m) => m.replace(/https:\S*example-profiles\//g, '')), [
    'profile stated/0.1: this node has no code for its rules (R1,R2,R3); not offering it',
    'profile stated-briefly/0.1: its base stated/0.1 is not offered here; not offering it',
  ]);
  const partly = { interface: RULE_INTERFACE, profiles: { [EXAMPLE.stated]: { rules: ['R1', 'R2'], onProposal() {} } } };
  assert.deepEqual(names(loadProfiles(loadSpecSchemas(), EXAMPLES.profileDirs, () => {}, ruleSet([partly]))), ['labelled']);
  // and code for a profile nobody told the node of changes nothing
  assert.deepEqual(names(loadAll([], ruleSet(EXAMPLES.rules)).profiles), []);
  assert.equal(findProfiles([EXAMPLE_PROFILES]).length, 4);
});

test('a profile directory that is not in order stops the node, whoever wrote it', () => {
  const dir = tmpDir('ompp-profile-bad-');
  const put = (name, manifest, schema) => {
    mkdirSync(join(dir, name, '1.0'), { recursive: true });
    writeFileSync(join(dir, name, '1.0', 'profile.json'), JSON.stringify(manifest));
    writeFileSync(join(dir, name, '1.0', 'schema.json'), JSON.stringify(schema));
    return join(dir, name);
  };
  const id = (name) => `https://profiles.example.org/${name}/1.0`;
  const manifest = (name, more = {}) => ({ id: id(name), name, version: '1.0', title: 'Made up', kind: 'domain', status: 'example', parts: ['listing'], rules: [], ...more });
  const schema = (name, parts = ['listing']) => ({ $id: id(name), $defs: Object.fromEntries(parts.map((p) => [p, { type: 'object' }])) });
  const load = (...roots) => loadAll(roots.map((r) => join(r, '..')));
  put('fine', manifest('fine'), schema('fine'));
  assert.deepEqual(names(loadAll([dir]).profiles), ['fine']);
  for (const [name, m, s, why] of [
    ['no-kind', { ...manifest('no-kind'), kind: 'national' }, schema('no-kind'), /profile manifest .*no-kind/],
    ['other-id', manifest('other-id'), schema('somebody-else'), /schema \$id differs from the manifest id/],
    ['parts', manifest('parts', { parts: ['listing', 'terms'] }), schema('parts'), /manifest parts differ from the parts its schema defines/],
    ['alone', manifest('alone', { kind: 'jurisdiction' }), schema('alone'), /a jurisdiction profile must restrict a base profile and may add nothing/],
  ]) {
    const root = tmpDir('ompp-profile-one-');
    mkdirSync(join(root, name, '1.0'), { recursive: true });
    writeFileSync(join(root, name, '1.0', 'profile.json'), JSON.stringify(m));
    writeFileSync(join(root, name, '1.0', 'schema.json'), JSON.stringify(s));
    assert.throws(() => loadAll([root]), why, name);
  }
  // the same profile from two directories, and a restriction of a restriction
  assert.throws(() => loadAll([dir, dir]), /is defined twice/);
  put('base', manifest('base'), schema('base'));
  put('narrow', manifest('narrow', { kind: 'jurisdiction', restricts: id('base') }), schema('narrow'));
  put('narrower', manifest('narrower', { kind: 'jurisdiction', restricts: id('narrow') }), schema('narrower'));
  assert.throws(() => loadAll([dir]), /a restricting profile cannot restrict another restricting profile/);
  assert.ok(load);
});

test('a node started from the command line offers the profiles it is told of, with the code it is handed, and does not start with code it cannot use', async (t) => {
  const start = (extraArgs) => spawnNode({ name: 'profiles', port: 0, dataDir: tmpDir('ompp-cli-profiles-'), extraArgs });
  const offered = async (extraArgs) => {
    const port = await freePort();
    const s = await spawnNode({ name: 'profiles', port, dataDir: tmpDir('ompp-cli-profiles-'), extraArgs });
    t.after(() => kill(s.child));
    const said = (await (await fetch(s.url + '/.well-known/ompp')).json()).profiles.map((id) => id.split('/').at(-2)).sort();
    await kill(s.child, 'SIGTERM');
    return said;
  };
  assert.deepEqual(await offered([]), [], 'told of nothing, it offers nothing');
  assert.deepEqual(await offered(['--profile-dir', EXAMPLE_PROFILES]), ['labelled'], 'a directory alone: the vocabulary');
  assert.deepEqual(await offered(['--profile-dir', EXAMPLE_PROFILES, '--rules', RULES_FILE]), ['first-recorded', 'labelled', 'stated', 'stated-briefly']);
  assert.deepEqual(await offered(['--rules', RULES_FILE]), [], 'code alone is for no profile the node was told of');
  // code that is not rule code, or was written for another interface: the node says so and does not start
  const dir = tmpDir('ompp-cli-rules-');
  writeFileSync(join(dir, 'none.mjs'), 'export const something = 1;\n');
  writeFileSync(join(dir, 'later.mjs'), "export const omppRules = { interface: 'ompp-rules/2', profiles: {} };\n");
  const refused = async (file, why) => {
    const s = await spawnNode({ name: 'profiles', port: await freePort(), dataDir: tmpDir('ompp-cli-profiles-'), extraArgs: ['--rules', file] }).catch((e) => e);
    if (s.child) await kill(s.child); // it must not start; if it does, it is not left running
    assert.ok(s.exitCode !== 0 && s.exitCode !== undefined && why.test(s.stderr), String(s.stderr ?? 'it runs'));
  };
  await refused(join(dir, 'none.mjs'), /none\.mjs exports no omppRules/);
  await refused(join(dir, 'later.mjs'), /refusing to start: rule code was written for the interface "ompp-rules\/2"; this node has ompp-rules\/1/);
  await refused(join(dir, 'missing.mjs'), /missing\.mjs/);
  assert.ok(start);
});

test('with the examples: a rule refuses what the core would record, records its check, and is not asked again for an amendment; a node without the profile carries the data and refuses what must be understood', async (t) => {
  const nodes = await startNodes([{ name: 'with', ...EXAMPLES }, { name: 'without' }]);
  t.after(nodes.stop);
  const P = EXAMPLE.stated;
  const doc = sha256(Buffer.from('SYNTHETIC document'));
  const data = { statement_obligation: 'statement', documents: [{ title: 'A made-up document', hash: doc }] };
  const obligations = [{ id: 'statement', kind: 'deliver', debtor: 'provider', what: 'Statement' }, { id: 'fee', kind: 'pay', debtor: 'customer', amount_minor: 100, after: ['statement'] }];
  const world = async (node) => {
    const [asker, writer] = [await person(node, 'asker'), await person(node, 'writer')];
    const pub = await asker.publish({ side: 'request', category: 'example.statement', title: 'A statement', units_total: 3, valid_until: inDays(5) });
    const propose = (extra) => writer.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: writer.did, customer: asker.did, price: 100, extra: { obligations, ...extra } }) });
    return { asker, writer, propose };
  };
  // the node that offers the profile
  const a = await world(nodes.with);
  await rejects(a.propose({ profiles: { [P]: { ...data, statement_obligation: 'fee' } } }), 'terms_invalid');
  await rejects(a.propose({ profiles: { [P]: { ...data, documents: 'one' } } }), 'schema_invalid');
  const p = await a.propose({ profiles: { [P]: data }, critical: [P] });
  assert.deepEqual(p.checks, [{ check: 'statement', result: 'named', obligation: 'statement' }]);
  const { contract_id } = await a.asker.accept({ thread_id: p.thread_id, proposal_hash: p.proposal_hash });
  // an amendment proposal is not checked by R1 again, and carries no check
  const amended = await a.writer.amend({ contract_id, change: (x) => void x.obligations.push({ id: 'extra', kind: 'pay', debtor: 'customer', what: 'An extra', amount_minor: 50, after: ['statement'] }) });
  assert.equal(amended.checks, undefined);
  await rejects(a.writer.deliver({ contract_id, evidence: [{ kind: 'note', title: 'x' }] }), 'schema_invalid');
  await rejects(a.writer.deliver({ contract_id, evidence: [{ kind: 'note', title: 'x' }], profiles: { [P]: { statement: { documents: [sha256(Buffer.from('another'))], finding: 'as-described' } } } }), 'subject_mismatch');
  const d = await a.writer.deliver({ contract_id, evidence: [{ kind: 'note', title: 'x' }], profiles: { [P]: { statement: { documents: [doc], finding: 'as-described' } } } });
  assert.equal(d.state, 'delivered');

  // the node that does not: the same data is carried as it is, also data no schema would take; what must be understood is refused
  const b = await world(nodes.without);
  const carried = await b.propose({ profiles: { [P]: { ...data, statement_obligation: 'fee', anything: [1, 2, 3] } } });
  assert.equal(carried.checks, undefined);
  const made = await b.asker.accept({ thread_id: carried.thread_id, proposal_hash: carried.proposal_hash });
  assert.deepEqual((await b.asker.contract({ contract_id: made.contract_id })).terms.profiles[P].anything, [1, 2, 3]);
  const critical = await rejects(b.propose({ profiles: { [P]: data }, critical: [P] }), 'unsupported_critical_profile');
  assert.deepEqual([critical.http, critical.details], [422, { profile: P }]);
  // what a profile's data is, is for the profile; that the message is well formed is for the core, on every node
  await rejects(b.propose({ profiles: { 'not a uri': {} } }), 'schema_invalid');
  await rejects(b.propose({ profiles: { [P]: 'not an object' } }), 'schema_invalid');
  await rejects(b.propose({ profiles: {}, critical: [P] }), 'schema_invalid');
});

test('what a hook is handed is what the page of the interface says: the arguments by their names, and the members of the records a rule may rely on', async (t) => {
  // the code of the examples, with every hook watched: nothing is changed in what it is handed or in what it answers
  // The records are the node's own and go on changing: what stood in them when a hook was called is noted at the call.
  const [seen, then] = [{}, {}];
  const watched = { interface: RULE_INTERFACE, profiles: Object.fromEntries(Object.entries(EXAMPLES.rules[0].profiles).map(([id, impl]) => [id, Object.fromEntries(Object.entries(impl).map(([k, v]) => [k,
    typeof v !== 'function' ? v : (a) => {
      (seen[k] ??= []).push(a);
      (then[k] ??= []).push({ listing: a.listing?.status, proposal: a.proposal?.status, deliveries: a.obligation?.deliveries.length });
      return v(a);
    }]))])) };
  const clock = fakeClock();
  const nodes = await startNodes([{ name: 'alpha', profileDirs: EXAMPLES.profileDirs, rules: [watched] }], { clock });
  t.after(nodes.stop);
  const { alpha } = nodes;
  const [M, P] = [EXAMPLE['first-recorded'], EXAMPLE.stated];
  const [owner, p1, p2] = await Promise.all(['owner', 'p1', 'p2'].map((n) => person(alpha, n, { clock })));
  // a listing with the mechanism: published, revised, answered twice, read, one answer taken back, the other accepted, the result asked for
  const listing = { side: 'request', category: 'example.work', title: 'Made-up work', units_total: 1, valid_until: inDays(20, clock()), profiles: { [M]: { closes_at: inDays(1, clock()) } }, critical: [M] };
  const first = await owner.publish(listing);
  const pub = await owner.publish({ ...listing, listing_id: first.listing_id, revision: 2, title: 'Made-up work, revised' });
  const doc = sha256(Buffer.from('SYNTHETIC document'));
  const obligations = [{ id: 'statement', kind: 'deliver', debtor: 'provider', what: 'Statement' }, { id: 'fee', kind: 'pay', debtor: 'customer', amount_minor: 100, after: ['statement'] }];
  const offer = (who) => who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: who.did, customer: owner.did, price: 100, extra: { obligations, profiles: { [P]: { statement_obligation: 'statement', documents: [{ title: 'A made-up document', hash: doc }] } } } }) });
  const [o1, o2] = [await offer(p1), await offer(p2)];
  await p2.thread({ thread_id: o2.thread_id });
  await p2.withdrawProposal({ thread_id: o2.thread_id, proposal_hash: o2.proposal_hash });
  clock.advance(86_400_000 + 1000);
  const { contract_id } = await owner.accept({ thread_id: o1.thread_id, proposal_hash: o1.proposal_hash });
  await owner.mechanismResult({ listing_id: pub.listing_id });
  await p1.deliver({ contract_id, obligation: 'statement', evidence: [{ kind: 'note', title: 'x' }], profiles: { [P]: { statement: { documents: [doc], finding: 'as-described' } } } });
  await p1.amend({ contract_id, change: (x) => void x.obligations.push({ id: 'extra', kind: 'pay', debtor: 'customer', what: 'An extra', amount_minor: 50, after: ['statement'] }) });

  // every hook the interface names was called, with the arguments the page names and no other
  const ARGUMENTS = {
    onProposal: ['terms', 'data', 'listing', 'contract', 'ctx', 'now', 'engine'],
    onDelivery: ['contract', 'obligation', 'termsData', 'data', 'ctx', 'engine'],
    onListing: ['body', 'data', 'existing', 'ctx', 'now', 'engine'],
    onBid: ['listing', 'data', 'thread', 'terms', 'body', 'contract', 'ctx', 'now', 'engine'],
    onAward: ['listing', 'data', 'thread', 'proposal', 'ctx', 'now', 'engine'],
    onRetract: ['listing', 'data', 'thread', 'proposal', 'kind', 'ctx', 'now', 'engine'],
    sealedUntil: ['listing', 'data', 'thread', 'reader', 'now', 'engine'],
    result: ['listing', 'data', 'ctx', 'now', 'engine'],
  };
  assert.deepEqual(Object.keys(ARGUMENTS).sort(), [...HOOKS].sort());
  for (const [hook, names] of Object.entries(ARGUMENTS)) {
    assert.ok(seen[hook]?.length, `${hook} was called`);
    for (const a of seen[hook]) assert.deepEqual(Object.keys(a).sort(), [...names].sort(), hook);
  }
  // the records, by the members the page names
  const kinds = (o, names) => Object.fromEntries(names.map((n) => [n, Array.isArray(o[n]) ? 'array' : typeof o[n]]));
  const award = seen.onAward[0];
  assert.deepEqual(kinds(award.listing, ['id', 'owner', 'hash', 'body', 'status']), { id: 'string', owner: 'string', hash: 'string', body: 'object', status: 'string' });
  assert.deepEqual([award.listing.id, award.listing.owner, award.listing.hash, then.onAward[0].listing, award.listing.status, award.listing.body.title, award.data], [pub.listing_id, owner.did, pub.listing_hash, 'open', 'closed', 'Made-up work, revised', listing.profiles[M]]);
  assert.deepEqual([award.thread.id, award.thread.listing_id, award.thread.owner, award.thread.counterparty, award.thread.proposals.length], [o1.thread_id, pub.listing_id, owner.did, p1.did, 1]);
  assert.deepEqual([award.proposal.hash, then.onAward[0].proposal, award.proposal.status, award.proposal.cited.hash, typeof award.proposal.at, typeof award.proposal.recorded_seq, award.proposal.envelope.body.terms.provider], [o1.proposal_hash, 'live', 'accepted', pub.listing_hash, 'string', 'number', p1.did]);
  assert.deepEqual([award.ctx.principal, award.ctx.signer, award.ctx.viaMandate, award.now], [owner.did, owner.did, false, clock()]);
  const retract = seen.onRetract[0];
  assert.deepEqual([retract.kind, retract.proposal.hash, retract.thread.counterparty], ['withdraw', o2.proposal_hash, p2.did]);
  assert.deepEqual([alpha.engine.state.threads.get(o2.thread_id).proposals[0].status, typeof alpha.engine.state.threads.get(o2.thread_id).proposals[0].ended_at], ['withdrawn', 'string']);
  // a revision is handed the listing as it was; the first publication, nothing
  assert.deepEqual(seen.onListing.map((a) => [a.existing?.id ?? null, a.body.title]), [[null, 'Made-up work'], [first.listing_id, 'Made-up work, revised']]);
  assert.deepEqual(seen.sealedUntil.at(0).reader, p2.did);
  // a proposal for a new contract comes without a contract, an amendment with the one it would change
  assert.deepEqual(seen.onProposal.map((a) => a.contract?.id ?? null), [null, null, contract_id]);
  const delivery = seen.onDelivery[0];
  assert.deepEqual([delivery.contract.id, delivery.contract.listing_id, delivery.contract.provider, delivery.contract.customer, delivery.contract.status, delivery.contract.terms.profiles[P].statement_obligation], [contract_id, pub.listing_id, p1.did, owner.did, 'active', 'statement']);
  assert.deepEqual([delivery.obligation.id, delivery.obligation === delivery.contract.obligations[0], then.onDelivery[0].deliveries, delivery.termsData.statement_obligation, delivery.data.statement.finding], ['statement', true, 0, 'statement', 'as-described']);
  const recorded = alpha.engine.state.contracts.get(contract_id).obligations[0].deliveries[0];
  assert.deepEqual([typeof recorded.hash, recorded.envelope.body.obligation], ['string', 'statement']);
});

test('what a rule may ask of the node beyond what its hook is handed: whether terms nobody has sent yet could be the terms of a proposal', async (t) => {
  const nodes = await startNodes([{ name: 'alpha' }]);
  t.after(nodes.stop);
  const { engine } = nodes.alpha;
  const terms = termsFor({ provider: nodes.alpha.did, customer: nodes.alpha.did, price: 100 });
  assert.equal(engine.checkTerms(terms, 'provider'), undefined);
  assert.throws(() => engine.checkTerms({ ...terms, currency: 'euro' }, 'provider'), (e) => e.code === 'schema_invalid');
  assert.throws(() => engine.checkTerms({ ...terms, obligations: [{ ...terms.obligations[0], after: ['nothing'] }] }, 'provider'), (e) => e.code === 'terms_invalid');
  assert.throws(() => engine.checkTerms({ ...terms, rail: 'https://rails.example.org/none' }, 'provider'), (e) => e.code === 'unsupported_rail');
  // what else it may read, and nothing it may write: the record as the node holds it, and what the node is and allows
  assert.deepEqual([typeof engine.node, engine.state.threads instanceof Map, engine.state.contracts instanceof Map, typeof engine.policies.max_proposal_validity_seconds], ['string', true, true, 'number']);
});

test('with the example mechanism: sealed until the close, the first recorded can be accepted and no other, an agent that may only award can accept it, and the host states the result', async (t) => {
  const clock = fakeClock();
  const nodes = await startNodes([{ name: 'alpha', ...EXAMPLES }], { clock });
  t.after(nodes.stop);
  const { alpha } = nodes;
  const M = EXAMPLE['first-recorded'];
  const [owner, p1, p2, stranger] = await Promise.all(['owner', 'p1', 'p2', 'stranger'].map((n) => person(alpha, n, { clock })));
  const listing = (more = {}) => ({ side: 'request', category: 'example.work', title: 'Made-up work', units_total: 1, valid_until: inDays(20, clock()), profiles: { [M]: { closes_at: inDays(1, clock()) } }, critical: [M], ...more });
  const pub = await owner.publish(listing());
  const offer = (who, price = 1000) => who.propose({ listing_id: pub.listing_id, listing_hash: pub.listing_hash, terms: termsFor({ provider: who.did, customer: owner.did, price }) });
  const [o1, o2] = [await offer(p1), await offer(p2, 900)];
  assert.deepEqual(o1.checks, [{ check: 'received', result: 'before-close' }]);
  // sealed: the owner reads nothing and accepts nothing, and the list of its threads says until when
  const sealed = await rejects(owner.thread({ thread_id: o1.thread_id }), 'forbidden');
  assert.equal(sealed.details.sealed_until, inDays(1, clock() - 0));
  assert.deepEqual((await owner.query('threads.list', { listing_id: pub.listing_id })).items.map((x) => [x.latest, x.sealed_until]), [[null, sealed.details.sealed_until], [null, sealed.details.sealed_until]]);
  await rejects(owner.accept({ thread_id: o1.thread_id, proposal_hash: o1.proposal_hash }), 'forbidden');
  // Whatever the owner sends about a sealed thread gets one and the same answer, whether it guessed right or wrong:
  // nothing in an answer may depend on what a sealed proposal says, or on whether there is one with that hash.
  const guess = 'sha256:' + '11'.repeat(32);
  const counter = (supersedes) => owner.must('proposal.submit', { listing_id: pub.listing_id, listing_hash: pub.listing_hash, thread_id: o1.thread_id, seq: 2, supersedes, valid_until: inDays(2, clock()), terms: termsFor({ provider: p1.did, customer: owner.did, price: 1 }) });
  const answers = [];
  for (const send of [
    () => owner.thread({ thread_id: o1.thread_id }),
    () => owner.must('proposal.accept', { thread_id: o1.thread_id, proposal_hash: o1.proposal_hash, terms_hash: o1.terms_hash }),
    () => owner.must('proposal.accept', { thread_id: o1.thread_id, proposal_hash: guess, terms_hash: o1.terms_hash }),
    () => owner.declineProposal({ thread_id: o1.thread_id, proposal_hash: o1.proposal_hash }),
    () => owner.declineProposal({ thread_id: o1.thread_id, proposal_hash: guess }),
    () => counter(o1.proposal_hash),
    () => counter(guess),
  ]) answers.push(await rejects(send(), 'forbidden'));
  assert.deepEqual([...new Set(answers.map((e) => JSON.stringify([e.message, e.details])))], [JSON.stringify([answers[0].message, { sealed_until: sealed.details.sealed_until }])]);
  assert.equal((await p1.thread({ thread_id: o1.thread_id })).proposals.length, 1, 'and nothing of it was recorded');
  await rejects(p1.query('mechanism.result', { listing_id: pub.listing_id }), 'invalid_state');
  // the author still reads its own, and can take it back before the close
  assert.equal((await p2.thread({ thread_id: o2.thread_id })).proposals.length, 1);
  const o3 = await offer(stranger, 5);
  await stranger.withdrawProposal({ thread_id: o3.thread_id, proposal_hash: o3.proposal_hash });

  clock.advance(86_400_000 + 1000);
  await rejects(p2.withdrawProposal({ thread_id: o2.thread_id, proposal_hash: o2.proposal_hash }), 'invalid_state');
  const result = await owner.mechanismResult({ listing_id: pub.listing_id });
  assert.deepEqual([result.profile, result.first, result.proposals.map((x) => x.proposal_hash), result.node], [M, o1.proposal_hash, [o1.proposal_hash, o2.proposal_hash], alpha.did]);
  await rejects((await person(alpha, 'nobody', { clock })).query('mechanism.result', { listing_id: pub.listing_id }), 'forbidden');
  // only the first; and an agent whose mandate covers nothing but an award can make it
  const awarder = agentFor(owner, { scopes: ['read', 'mechanism:award'], limits: { currency: 'EUR', max_per_contract_minor: 100000, max_total_minor: 100000 } });
  await rejects(awarder.accept({ thread_id: o2.thread_id, proposal_hash: o2.proposal_hash }), 'forbidden');
  // the owner can decline what the rule would not award, and not what it would
  await rejects(owner.declineProposal({ thread_id: o1.thread_id, proposal_hash: o1.proposal_hash }), 'forbidden');
  await owner.declineProposal({ thread_id: o2.thread_id, proposal_hash: o2.proposal_hash });
  // The scope for an award is enough only where the rules of the listing decide. A profile that has a say at an
  // acceptance and does not decide leaves the decision with whoever accepts, and that needs the scope to accept.
  const mechanism = alpha.engine.profiles.get(M);
  mechanism.decides = false;
  await rejects(awarder.accept({ thread_id: o1.thread_id, proposal_hash: o1.proposal_hash }), 'scope_missing');
  mechanism.decides = true;
  const award = await awarder.accept({ thread_id: o1.thread_id, proposal_hash: o1.proposal_hash });
  assert.deepEqual(award.checks, [{ check: 'award', result: 'first-recorded' }]);
  // what the rules recorded, at the proposal and at its acceptance, is part of the contract
  assert.deepEqual((await owner.contract({ contract_id: award.contract_id })).checks, [{ check: 'received', result: 'before-close' }, { check: 'award', result: 'first-recorded' }]);
  // on a listing without a mechanism the same agent accepts nothing: the scope covers an award a rule decides, and no other acceptance
  const plain = await owner.publish({ side: 'request', category: 'example.work', title: 'Plain work', units_total: 1, valid_until: inDays(20, clock()) });
  const ordinary = await p1.propose({ listing_id: plain.listing_id, listing_hash: plain.listing_hash, terms: termsFor({ provider: p1.did, customer: owner.did, price: 10 }) });
  await rejects(awarder.accept({ thread_id: ordinary.thread_id, proposal_hash: ordinary.proposal_hash }), 'scope_missing');
  await rejects(p1.query('mechanism.result', { listing_id: plain.listing_id }), 'forbidden');
  // an amendment of the contract that was awarded is no proposal on the listing: the mechanism has had its say
  const changed = await p1.amend({ contract_id: award.contract_id, change: (x) => void x.obligations.push({ id: 'extra', kind: 'pay', debtor: 'customer', what: 'An extra', amount_minor: 50, after: ['work'] }) });
  assert.equal(changed.checks, undefined);
});
