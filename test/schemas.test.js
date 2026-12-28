// Schemas, test vectors and the two cross-implementation checks.
// Acceptance test AT-15 of the requirements this was built to.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { build } from '../scripts/make-vectors.js';
import { SPEC_DIR } from '../src/core/schema.js';
import { loadAll, findProfiles, ruleSet, EXAMPLE_PROFILES } from '../src/profiles/index.js';
import { omppRules } from '../spec/example-profiles/rules.js';
import { canonicalize, hashOf, unsigned } from '../src/core/canonical.js';
import { Key } from '../src/core/keys.js';
import { verifyObject, contentHash, signObject, buildEnvelope } from '../src/core/envelope.js';
import { schemaId, bodyRef } from '../src/core/ids.js';
import { OmppNode } from '../src/node/node.js';
import { ROUTES } from '../src/node/server.js';
import { ERRORS } from '../src/core/errors.js';
import { verifyContract } from '../src/sdk/client.js';
import { ROOT, tmpDir } from './helpers.js';

const vectorsFile = JSON.parse(readFileSync(join(SPEC_DIR, 'test-vectors', 'vectors.json'), 'utf8'));
const corpusFile = JSON.parse(readFileSync(join(SPEC_DIR, 'test-vectors', 'schema-corpus.json'), 'utf8'));
const keyOf = (name) => new Key(Buffer.from(vectorsFile.keys.find((k) => k.name === name).seed_hex, 'hex'));
// Documents that end one value in a line feed. A pattern's `$` matches only at the very end (spec §12), so all are invalid.
const lineFeedCases = corpusFile.cases.filter((c) => c.name.includes('a line feed after'));

/** Every `pattern` of the given schemas. Only the keyword has a string as its value; a property of that name would hold a schema. */
function patternsOf(node, found = []) {
  if (Array.isArray(node)) node.forEach((x) => patternsOf(x, found));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) k === 'pattern' && typeof v === 'string' ? found.push(v) : patternsOf(v, found);
  }
  return found;
}

/**
 * A node holding the node key of the vectors, given the messages one by one, each at the time
 * it was created. The customer registers first, because only a registered participant can
 * publish, and the listing's private section travels next to its message.
 */
async function hostOf(t, messages) {
  const dataDir = tmpDir('ompp-vectors-');
  let now = Date.parse(messages[0].created_at);
  // The story of the vectors runs under an example profile of this repository: the node is told to offer the examples.
  const node = OmppNode.open({ dataDir, name: 'vectors', url: 'http://127.0.0.1:9', key: keyOf('node'), clock: () => now, profileDirs: [EXAMPLE_PROFILES], rules: [omppRules] });
  t.after(() => {
    node.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const customer = keyOf('customer');
  const send = async (envelope) => {
    now = Date.parse(envelope.created_at);
    const sidecar = envelope.type === 'listing.publish' ? { private: vectorsFile.canonical.find((v) => v.hash === envelope.body.private_commitment).value } : undefined;
    const { receipt } = (await node.handleMessage({ envelope, sidecar })).body;
    assert.equal(receipt.status, 'recorded', `${envelope.type}: ${JSON.stringify(receipt.error)}`);
    return receipt;
  };
  await send(buildEnvelope({ key: customer, type: 'participant.register', body: { display_name: 'Hanna (synthetic)', kind: 'person' }, aud: node.did, now }));
  const receipts = [];
  for (const m of messages) receipts.push(await send(m));
  const contract = async (contract_id) => {
    const query = buildEnvelope({ key: customer, type: 'query', body: { q: 'contract.get', params: { contract_id } }, aud: node.did, now });
    return (await node.handleQuery({ envelope: query })).body.result;
  };
  return { receipts, contract };
}

test('AT-15: the published test vectors are what the code produces', async (t) => {
  const { vectors, corpus } = build();
  assert.deepEqual(vectorsFile, JSON.parse(JSON.stringify(vectors)));
  assert.deepEqual(corpusFile, JSON.parse(JSON.stringify(corpus)));
  for (const v of vectorsFile.canonical) {
    assert.equal(canonicalize(v.value), v.canonical, v.name);
    assert.equal(hashOf(v.value), v.hash, v.name);
  }
  for (const v of vectorsFile.keys) assert.equal(new Key(Buffer.from(v.seed_hex, 'hex')).did, v.did, v.name);
  for (const v of vectorsFile.signed) {
    assert.equal(canonicalize(unsigned(v.object)), v.signing_input, v.name);
    assert.equal(contentHash(v.object), v.content_hash, v.name);
    assert.ok(verifyObject(v.object, v.signer), v.name);
    assert.deepEqual(signObject(v.object, new Key(Buffer.from(v.seed_hex, 'hex'))).sig, v.object.sig, `${v.name}: Ed25519 signatures are deterministic`);
    assert.ok(!verifyObject({ ...v.object, [v.tamper_member]: v.tamper_value }, v.signer), `${v.name}: tampered`);
  }

  // `amends` is part of what is hashed: an amendment and the same terms as a new contract never share a hash (spec §9.1).
  const amending = vectorsFile.canonical.find((v) => v.value.amends);
  const { amends, ...sameTerms } = amending.value;
  const asNew = vectorsFile.canonical.find((v) => canonicalize(v.value) === canonicalize(sameTerms));
  assert.ok(asNew && asNew.hash !== amending.hash, 'the vectors hold the same terms with and without "amends", under two hashes');
  assert.ok(vectorsFile.canonical.some((v) => v.hash === amends.terms_hash), 'the amendment names the terms it replaces');

  // The signed objects are a history, in the order of the file. A node with the same key records every
  // message, derives the same identifiers and signs the same settlement record.
  const d = vectorsFile.derived;
  const objects = vectorsFile.signed.map((v) => v.object);
  const the = (kind) => objects.find((o) => o.object === kind);
  const messages = objects.filter((o) => o.object === 'message');
  const story = messages.filter((m) => m.type !== 'contract.cancel');
  assert.deepEqual(story.map((m) => m.type), ['listing.publish', 'proposal.submit', 'proposal.accept', 'delivery.submit', 'delivery.lapse', 'settlement.instruct', 'contract.notice', 'proposal.submit', 'proposal.accept']);
  assert.equal(d.mandate_id, contentHash(the('mandate')));
  assert.ok(vectorsFile.canonical.some((v) => v.hash === story[0].body.private_commitment), 'the private section the listing commits to is among the vectors');
  const main = await hostOf(t, story);
  const [published, proposed, accepted, delivered, lapsed, instructed, , amended, agreed] = main.receipts;
  assert.deepEqual([published.result.listing_id, published.result.listing_hash], [d.listing_id, d.listing_hash]);
  assert.deepEqual(proposed.result, { thread_id: d.thread_id, proposal_hash: d.proposal_hash, seq: 1, terms_hash: d.terms_hash, checks: [{ check: 'statement', result: 'named', obligation: 'statement' }] });
  // the receipt among the vectors is the one a node gives, except for its place in that node's own record
  const said = ({ seq, prev, sig, ...rest }) => rest; // eslint-disable-line no-unused-vars
  assert.deepEqual(said(accepted), said(the('receipt')));
  assert.equal(accepted.result.contract_id, d.contract_id);
  assert.deepEqual([delivered.result.delivery_hash, lapsed.result.accepted_by, instructed.message_hash], [d.delivery_hash, 'lapse', d.instruction_hash]);
  assert.deepEqual(amended.result, { thread_id: d.thread_id, proposal_hash: d.amendment_proposal_hash, seq: 1, terms_hash: d.amendment_terms_hash, contract_id: d.contract_id }); // the rule of the example profile is about new contracts: an amendment records no check
  assert.deepEqual([agreed.result.revision, agreed.result.terms_hash], [2, d.amendment_terms_hash]);
  const contract = await main.contract(d.contract_id);
  assert.deepEqual(verifyContract(contract), []);
  assert.deepEqual(Object.fromEntries(contract.obligations.map((o) => [o.id, o.state])), { statement: 'accepted', fee: 'settled', refund: 'open' });
  assert.deepEqual(contract.obligations.find((o) => o.id === 'fee').settlement, the('settlement'), 'the settlement record, signature included');
  assert.equal(contract.notices.length, 1);

  // The other ending: the cancellation, recorded the day after the acceptance, ends the contract before anything else.
  const other = await hostOf(t, [...story.slice(0, 3), messages.find((m) => m.type === 'contract.cancel')]);
  assert.equal((await other.contract(d.contract_id)).status, 'cancelled');
});

test('AT-15: every schema loads, every reference resolves, the corpus gets the expected verdicts', () => {
  const { registry: reg, profiles } = loadAll([EXAMPLE_PROFILES], ruleSet([omppRules]));
  const files = readdirSync(join(SPEC_DIR, 'schemas')).filter((f) => f.endsWith('.schema.json'));
  const dirs = findProfiles([EXAMPLE_PROFILES]);
  assert.equal(reg.byId.size, files.length + dirs.length);
  assert.equal(profiles.size, dirs.length, 'with the code of their rules handed over, every example profile of the repository is offered');
  for (const { dir } of dirs) for (const f of ['profile.json', 'schema.json', 'README.md', 'cases.json']) assert.ok(readFileSync(join(dir, f), 'utf8').length > 0, `${dir}/${f}`);
  const refs = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === 'object') {
      if (typeof node.$ref === 'string') refs.add(node.$ref);
      Object.values(node).forEach(walk);
    }
  };
  for (const s of reg.byId.values()) walk(s);
  assert.ok(refs.size > 10);
  for (const r of refs) assert.ok(reg.has(r), `unresolvable $ref ${r}`);
  // every pattern is anchored at both ends (spec §12)
  const patterns = patternsOf([...reg.byId.values()]);
  assert.ok(patterns.length > 30);
  for (const p of patterns) assert.ok(p.startsWith('^') && p.endsWith('$') && !p.endsWith('\\$'), `pattern ${p} is not anchored at both ends`);

  let valid = 0;
  let invalid = 0;
  for (const c of corpusFile.cases) {
    const errors = reg.validate(c.schema, c.doc);
    assert.equal(errors.length === 0, c.valid, `${c.name}: ${errors.join('; ')}`);
    c.valid ? valid++ : invalid++;
  }
  assert.equal(new Set(corpusFile.cases.map((c) => c.name)).size, corpusFile.cases.length, 'every case has its own name');
  assert.deepEqual({ valid, invalid }, { valid: 73, invalid: 390 }, 'the corpus changed size: make sure no case was lost, then set the new numbers');

  // "The schema corpus contains such documents" (spec §12): each is a valid document of the corpus with one line
  // feed added, after a value, and the schema refuses it. There is one at least for each kind of value listed below.
  assert.ok(lineFeedCases.length >= 7);
  for (const c of lineFeedCases) {
    const text = JSON.stringify(c.doc);
    assert.equal(c.valid, false, c.name);
    assert.equal(text.split('\\n').length - 1, 1, `${c.name}: exactly one line feed`);
    const without = text.replace('\\n"', '"');
    assert.ok(corpusFile.cases.some((v) => v.valid && v.schema === c.schema && JSON.stringify(v.doc) === without), `${c.name}: without the line feed it is a valid case of the same schema`);
  }
  for (const what of ['message id', 'DID', 'time', 'hash', 'currency code', 'obligation id', 'rail']) assert.ok(lineFeedCases.some((c) => c.name.includes(what)), `no document with a line feed after a ${what}`);

  // every signed vector has the shape of its kind, every message body the shape of its type, and all terms the shape of terms
  for (const { name, object: o } of vectorsFile.signed) {
    assert.deepEqual(reg.validate(schemaId(o.object === 'message' ? 'envelope' : o.object), o), [], name);
    if (o.object === 'message') assert.deepEqual(reg.validate(bodyRef(o.type), o.body), [], name);
  }
  for (const v of vectorsFile.canonical) if (v.value.obligations) assert.deepEqual(reg.validate(schemaId('terms'), v.value), [], v.name);
});

test('AT-15: an independent implementation (pure Python, standard library) reproduces every vector', (t) => {
  const r = spawnSync('python3', ['-I', join(ROOT, 'conformance', 'wire_client.py'), '--vectors', join(SPEC_DIR, 'test-vectors', 'vectors.json')], { encoding: 'utf8' });
  if (r.error) return t.skip('python3 is not available');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\d+ checks passed, 0 failed/);
  assert.match(r.stdout, /this client produces the identical signature: message proposal.accept, signed by an agent under mandate/);
  // every vector, not only that one: each has a check that passed, and each signed object was signed again to the same bytes
  const passed = r.stdout.split('\n').filter((line) => line.startsWith('  ok')).map((line) => line.slice(8));
  for (const v of [...vectorsFile.canonical, ...vectorsFile.keys]) assert.ok(passed.some((what) => what.endsWith(': ' + v.name)), `not checked: ${v.name}`);
  for (const v of vectorsFile.signed) assert.ok(passed.includes('this client produces the identical signature: ' + v.name), `signature not reproduced: ${v.name}`);
  t.diagnostic(r.stdout.trim().split('\n').at(-1));
});

test('AT-15: a standard JSON Schema validator agrees with the built-in one on the whole corpus', (t) => {
  const r = spawnSync('python3', ['-W', 'ignore', join(ROOT, 'tools', 'crosscheck.py')], { encoding: 'utf8' });
  if (r.error) return t.skip('python3 is not available');
  if (r.status === 3) return t.skip(`cross-check not run: ${r.stdout.trim()}`); // the tool says why: jsonschema is missing, or too different
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /, 0 disagreements/);
  assert.equal(Number(/(\d+) corpus cases checked/.exec(r.stdout)?.[1]), corpusFile.cases.length, 'the standard validator was given the whole corpus');
  // The tool runs on Python, where `$` also matches before a final line feed. It does what spec §12 asks of such an
  // implementation, for every pattern of every schema.
  const { registry: reg } = loadAll([EXAMPLE_PROFILES], ruleSet([omppRules]));
  const patterns = patternsOf([...reg.byId.values()]).length;
  assert.deepEqual(/(\d+) of (\d+) patterns given an absolute end anchor/.exec(r.stdout)?.slice(1).map(Number), [patterns, patterns]);
  t.diagnostic(r.stdout.trim());

  // That step is what the agreement rests on, and the documents with a line feed are what checks it: handed the
  // patterns as published, the same validator accepts exactly those documents and disagrees on nothing else.
  const u = spawnSync('python3', ['-W', 'ignore', join(ROOT, 'tools', 'crosscheck.py'), '--unadapted'], { encoding: 'utf8' });
  assert.equal(u.status, 1, u.stdout + u.stderr);
  const disagreements = u.stdout.split('\n').filter((line) => line.startsWith('  DISAGREE ')).map((line) => line.slice(11));
  assert.deepEqual(disagreements, lineFeedCases.map((c) => `${c.name}: expected False, standard validator says True`));
});

test('the OpenAPI document describes exactly the routes the node serves', () => {
  const api = JSON.parse(readFileSync(join(SPEC_DIR, 'openapi.json'), 'utf8'));
  assert.equal(api.openapi, '3.1.0');
  const described = Object.entries(api.paths).flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`)).sort();
  assert.deepEqual(described, ROUTES.map(([m, p]) => `${m} ${p}`).sort());
  const ids = Object.values(api.paths).flatMap((ops) => Object.values(ops).map((o) => o.operationId));
  assert.equal(new Set(ids).size, ids.length);
  // every external schema reference points at a file that exists
  const refs = JSON.stringify(api).match(/"schemas\/[a-z-]+\.schema\.json"/g).map((s) => s.slice(1, -1));
  for (const f of new Set(refs)) assert.ok(readFileSync(join(SPEC_DIR, f), 'utf8').length > 0);
});

test('the specification documents every error code and every message type the code knows', () => {
  const spec = readFileSync(join(SPEC_DIR, 'ompp-0.1.md'), 'utf8');
  for (const code of Object.keys(ERRORS)) assert.ok(spec.includes('`' + code + '`'), `error code ${code} is not in the spec`);
  const bodies = JSON.parse(readFileSync(join(SPEC_DIR, 'schemas', 'bodies.schema.json'), 'utf8')).$defs;
  for (const type of Object.keys(bodies)) assert.ok(spec.includes('`' + type + '`'), `message type ${type} is not in the spec`);
  for (const q of bodies.query.properties.q.enum) assert.ok(spec.includes('`' + q + '`'), `query ${q} is not in the spec`);
});
