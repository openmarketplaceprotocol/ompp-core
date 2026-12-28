// Conformance cases as data. The core cases (conformance/cases/) and the cases of the example
// profiles in this repository do not depend on this node; here they are played against it by
// two independently written runners (JavaScript and Python). Profiles that are published apart
// from the core bring cases of their own, in the same format.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { startNodes, person, tmpDir, inDays, ROOT, EXAMPLES, EXAMPLE } from './helpers.js';
import { runCaseFile } from './case-runner.js';
import { findProfiles, loadAll, ruleSet, EXAMPLE_PROFILES } from '../src/profiles/index.js';
import { RAIL_SIMULATED, schemaId, bodyRef } from '../src/core/ids.js';
import { Key } from '../src/core/keys.js';
import { signObject, contentHash } from '../src/core/envelope.js';

const CORE_CASES = join(ROOT, 'conformance', 'cases');
const coreFiles = () => readdirSync(CORE_CASES).filter((f) => f.endsWith('.json')).sort().map((f) => join(CORE_CASES, f));
const profiles = () => findProfiles([EXAMPLE_PROFILES]);
const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
const hasPython = () => !spawnSync('python3', ['--version']).error;

/** The Python runner. The node under test lives in this process, so the runner must not block it: spawn, do not spawnSync. */
function pythonRunner(url, files) {
  return new Promise((resolve) => {
    const child = spawn('python3', ['-I', join(ROOT, 'conformance', 'wire_client.py'), '--node', url, '--cases', ...files]);
    const out = { stdout: '', stderr: '' };
    child.stdout.on('data', (d) => (out.stdout += d));
    child.stderr.on('data', (d) => (out.stderr += d));
    child.on('exit', (status) => resolve({ ...out, status, lines: out.stdout.split('\n') }));
  });
}

test('conformance cases: core and the example profiles, all pass on the reference node, with both runners', async (t) => {
  const nodes = await startNodes([{ name: 'alpha', ...EXAMPLES }]);
  t.after(nodes.stop);
  const files = [...coreFiles(), ...profiles().map((p) => join(p.dir, 'cases.json'))];
  const counts = {};
  const ids = [];
  for (const f of files) {
    const file = read(f);
    const out = await runCaseFile(file, nodes.alpha.url);
    assert.equal(out.skipped, undefined, out.skipped);
    assert.deepEqual(out.results.filter((r) => !r.ok), [], `${out.about}`);
    assert.equal(new Set(file.cases.map((c) => c.id)).size, file.cases.length, `${f}: every case has its own id`);
    counts[relative(ROOT, f)] = out.results.length;
    ids.push(...file.cases.map((c) => c.id));
  }
  assert.deepEqual(counts, {
    'conformance/cases/addressed.json': 6,
    'conformance/cases/contracts.json': 55,
    'conformance/cases/inquiries.json': 10,
    'conformance/cases/mandates.json': 15,
    'conformance/cases/payout.json': 5,
    'spec/example-profiles/first-recorded/0.1/cases.json': 10,
    'spec/example-profiles/labelled/0.1/cases.json': 5,
    'spec/example-profiles/stated-briefly/0.1/cases.json': 3,
    'spec/example-profiles/stated/0.1/cases.json': 4,
  });
  const total = ids.length;
  assert.equal(total, 113);

  // every rule a manifest declares has at least one case that names it
  for (const p of profiles()) {
    const { cases } = read(join(p.dir, 'cases.json'));
    for (const rule of p.manifest.rules) assert.ok(cases.some((c) => c.rule === rule.id), `${p.manifest.name}: rule ${rule.id} has no case`);
  }
  // core cases need no profile, and each names the section of the specification it is about
  const sections = new Set([...readFileSync(join(ROOT, 'spec', 'ompp-0.1.md'), 'utf8').matchAll(/^#{2,3} (\d+(?:\.\d+)?)[. ]/gm)].map((m) => '§' + m[1]));
  for (const f of coreFiles()) {
    const file = read(f);
    assert.equal(file.requires?.profiles, undefined, `${f}: a core case file requires no profile`); // a rail it may require: the one that can show the rule
    assert.equal(file.about, 'https://openmarketplaceprotocol.org/spec/0.1');
    for (const c of file.cases) assert.ok(sections.has(c.rule), `${f}: case ${c.id} names "${c.rule}", which is no section of the specification`);
  }
  const contracts = read(join(CORE_CASES, 'contracts.json')).cases;
  for (const section of ['§8.5', '§9.3', '§9.4', '§9.5', '§9.6', '§9.7', '§9.8', '§9.9']) assert.ok(contracts.some((c) => c.rule === section), `contracts.json has no case for ${section}`);
  t.diagnostic(`JavaScript runner: ${total} cases in ${files.length} files`);

  if (!hasPython()) return t.diagnostic('python3 not available: second runner not exercised');
  const py = await pythonRunner(nodes.alpha.url, files);
  assert.equal(py.status, 0, py.lines.filter((l) => l.includes('FAIL')).join('\n') + py.stderr.slice(-600));
  assert.match(py.stdout, /\n113 cases passed\n/);
  assert.ok(!py.lines.some((l) => l.startsWith('  skip')), 'the second runner skipped no file');
  // the same cases, one by one: every id of every file has a line that says it passed
  const passed = py.lines.filter((l) => l.startsWith('  ok    ')).map((l) => l.slice(8));
  assert.deepEqual(passed.filter((l) => ids.includes(l)), ids);
  t.diagnostic(`Python runner: ${total} cases, same files, no shared code`);
});

test('the two runners read the format alike: the same cases pass and the same fail, also against a host that reports late or answers falsely', async (t) => {
  // What a case file can get wrong, or a node can answer wrongly. A runner that let one of these pass would prove nothing.
  const listing = { revision: 1, side: 'offer', category: 'service.test', title: 'First', summary: 'x', units_total: 1, valid_until: '${in:5d}', price: { currency: 'EUR', amount_minor: 5, kind: 'fixed' } };
  const whoami = (check) => ({ as: 'a', query: 'whoami', check });
  const mine = (check) => ({ as: 'a', query: 'listings.mine', check });
  const publish = { as: 'a', send: 'listing.publish', body: '${listing}', save: { first: 'listing_id' } };
  const publishWith = (edits) => ({ as: 'a', send: 'listing.publish', body: { $use: 'listing', ...edits } });
  const register = { as: 'agent', send: 'participant.register', body: {} }; // principal only: refused under a mandate
  const none = 'lst_000000000000000000000000';
  const pass = {
    'values-keep-their-type': [whoami([[['registered'], true], [['via_mandate'], false], [['display_name'], null], [['principal'], '${did:a}'], [['node'], '${node}']])],
    'an-agent-acts-for-its-principal': [{ as: 'agent', query: 'whoami', check: [[['via_mandate'], true], [['principal'], '${did:a}'], [['signer'], '${did:agent}']] }],
    'an-expected-refusal': [{ ...register, expect: 'principal_required' }, { as: 'a', query: 'listing.private', params: { listing_id: none }, expect: 'forbidden' }],
    'a-check-on-a-receipt': [{ ...publish, check: [[['revision'], 1]] }],
    'a-selector-finds-an-element-by-its-members': [publish, { ...publishWith({ $set: [[['title'], 'Second']] }), save: { second: 'listing_id' } },
      mine([[['items', { listing_id: '${second}' }, 'envelope', 'body', 'title'], 'Second'], [['items', { listing_id: '${first}', revision: 1 }, 'envelope', 'body', 'title'], 'First']])],
    'objects-are-equal-in-any-order-of-members': [publish, mine([[['items', 0, 'envelope', 'body', 'price'], { kind: 'fixed', amount_minor: 5, currency: 'EUR' }]])],
    // "${in:5d}" is another millisecond each time it is used: the time is pinned by a variable, then the whole body is compared
    'with-sets-variables-in-order-and-use-reads-them': [
      { run: 'publish_it', with: { until: '${in:5d}', n: 7, listing: { $use: 'listing', $set: [[['title'], 'Third'], [['price', 'amount_minor'], '${n}'], [['valid_until'], '${until}']], $unset: [['summary']] } } },
      mine([[['items', 0, 'envelope', 'body'], '${listing}'], [['items', 0, 'envelope', 'body', 'price', 'amount_minor'], 7], [['items', 0, 'envelope', 'body', 'valid_until'], '${until}']]),
      mine([[['items', 0, 'envelope', 'body'], { $use: 'listing', $set: [[['title'], 'Third']] }]])],
    'set-replaces-an-element-of-a-list': [{ as: 'a', send: 'listing.publish', body: { $use: 'with_profile', $set: [[['critical', 0], '${goods}']] } }],
    'a-text-or-a-number-is-inserted-into-a-text': [publishWith({ $set: [[['title'], '${word}: ${size:word} and ${n}']] }), mine([[['items', 0, 'envelope', 'body', 'title'], 'abc: 3 and 1']])],
  };
  const fail = {
    'refused-where-recorded-was-expected': [register],
    'recorded-where-a-refusal-was-expected': [{ ...publish, expect: 'forbidden' }],
    'another-error-than-expected': [{ ...register, expect: 'forbidden' }],
    'a-query-refused': [{ as: 'a', query: 'listing.private', params: { listing_id: none } }],
    'a-value-differs': [whoami([[['registered'], false]])],
    'one-is-not-true': [whoami([[['registered'], 1]])],
    'a-text-is-not-a-number': [publish, mine([[['items', 0, 'revision'], '1']])],
    'missing-is-not-null': [whoami([[['no_such_member'], null]])],
    'nothing-is-below-null': [whoami([[['display_name', 'first'], null]])],
    'an-index-past-the-end': [publish, mine([[['items', 1, 'revision'], 1]])],
    'a-selector-that-matches-nothing': [publish, mine([[['items', { listing_id: none }, 'revision'], 1]])],
    'a-selector-with-one-member-wrong': [publish, mine([[['items', { listing_id: '${first}', revision: 2 }, 'revision'], 1]])],
    'an-object-with-a-member-less': [publish, mine([[['items', 0, 'envelope', 'body', 'price'], { kind: 'fixed', amount_minor: 5 }]])],
    'a-check-on-a-receipt-differs': [{ ...publish, check: [[['revision'], 2]] }],
    'a-check-needs-a-recorded-message': [{ ...register, expect: 'principal_required', check: [[['x'], 1]] }],
    'save-of-a-member-the-result-has-not': [{ ...publish, save: { x: 'no_such_member' } }],
    'an-unknown-placeholder': [whoami([[['principal'], '${nobody}']])],
    'an-unknown-actor': [{ as: 'nobody', query: 'whoami' }],
    'an-unknown-run': [{ run: 'nothing' }],
    'a-time-that-is-not-a-number-of-days-or-hours': [publishWith({ $set: [[['valid_until'], '${in:1.5d}']] })],
    'a-time-in-weeks': [publishWith({ $set: [[['valid_until'], '${in:1w}']] })],
    'the-list-element-was-not-replaced': [{ as: 'a', send: 'listing.publish', body: '${with_profile}' }],
    // both would be valid listings if a runner appended to the list, or took an element out of it
    'set-past-the-end-of-a-list': [{ as: 'a', send: 'listing.publish', body: { $use: 'with_profile', $set: [[['critical', 0], '${goods}'], [['profiles', '${goods}', 'tags', 1], 'heavy']] } }],
    'unset-of-a-list-element': [{ as: 'a', send: 'listing.publish', body: { $use: 'with_profile', $set: [[['critical', 0], '${goods}']], $unset: [['profiles', '${goods}', 'tags', 0]] } }],
    'set-below-something-that-is-not-there': [publishWith({ $set: [[['region', 'country'], 'DE']] })],
    'unset-of-a-member-that-is-not-there': [publishWith({ $unset: [['region']] })],
    // short enough to make a valid title, if a runner turned them into text
    'an-object-inserted-into-a-text': [publishWith({ $set: [[['title'], 'Costs ${pair}']] })],
    'a-boolean-inserted-into-a-text': [publishWith({ $set: [[['title'], 'Costs ${flag}']] })],
  };
  const file = {
    format: 'ompp-cases/0.1', about: 'runner self-check', actors: { a: {}, agent: { agent_of: 'a', scopes: ['read'] } },
    define: {
      listing, n: 1, word: 'abc', pair: { a: 1 }, flag: true, goods: EXAMPLE.labelled,
      with_profile: { $use: 'listing', $set: [[['profiles'], { '${goods}': { colour: 'green', tags: ['small'] } }], [['critical'], ['urn:example:replace-me']]] },
      publish_it: [{ as: 'a', send: 'listing.publish', body: '${listing}' }],
    },
    setup: [{ as: 'a', send: 'participant.register', body: {} }],
    cases: [...Object.entries(pass), ...Object.entries(fail)].map(([id, steps]) => ({ id, steps })),
  };

  const nodes = await startNodes([{ name: 'alpha', ...EXAMPLES }]);
  t.after(nodes.stop);
  const js = await runCaseFile(file, nodes.alpha.url);
  const verdicts = (results) => Object.fromEntries(results.map((r) => [r.id, r.ok]));
  const expected = { ...Object.fromEntries(Object.keys(pass).map((id) => [id, true])), ...Object.fromEntries(Object.keys(fail).map((id) => [id, false])) };
  assert.deepEqual(verdicts(js.results), expected, JSON.stringify(js.results.filter((r) => r.ok !== expected[r.id])));

  // What the reference node never does: a stand-in that reports late, and that answers with receipts a runner must not take.
  const [key, other] = [Key.generate(), Key.generate()];
  let asked = 0;
  const receipt = (envelope, signer, fields) => signObject({
    ompp: '0.1', object: 'receipt', node: key.did, message_id: envelope.id, message_hash: contentHash(envelope), message_type: envelope.type, from: envelope.from,
    received_at: new Date().toISOString(), ...fields,
  }, signer);
  const answers = {
    'participant.register': (e) => receipt(e, key, { status: 'recorded', result: {} }),
    'listing.withdraw': (e) => receipt(e, other, { status: 'recorded', result: {} }), // names the node, signed by somebody else
    'access.request': (e) => receipt(e, key, { status: 'recorded', result: {}, message_hash: contentHash({ ...e, id: 'another-message' }) }),
    'mandate.revoke': (e) => receipt(e, other, { status: 'rejected', error: { code: 'forbidden', message: 'x' } }),
    'access.revoke': (e) => receipt(e, other, { node: other.did, status: 'recorded', result: {} }), // a true receipt, of another node
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      const descriptor = { ompp: '0.1', object: 'node', node: key.did, name: 'stand-in', url: `http://${req.headers.host}`, versions: ['0.1'], endpoints: {}, profiles: [], rails: [], policies: {}, issued_at: new Date().toISOString() };
      let answer;
      if (req.url.endsWith('/.well-known/ompp')) answer = signObject(descriptor, req.url.startsWith('/liar') ? other : key);
      else if (req.url.endsWith('/messages')) answer = { receipt: answers[JSON.parse(body).envelope.type](JSON.parse(body).envelope) };
      else answer = { result: { n: ++asked } }; // every query: a counter
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const standIn = `http://127.0.0.1:${server.address().port}`;
  const selfCheck = (cases) => ({ format: 'ompp-cases/0.1', about: 'runner self-check', actors: { a: {} }, cases: Object.entries(cases).map(([id, steps]) => ({ id, steps })) });
  const waiting = selfCheck({ 'waits-for-the-third-answer': [{ as: 'a', query: 'whoami', wait: true, check: [[['n'], 3]] }] });
  const impatient = selfCheck({ 'does-not-wait': [{ as: 'a', query: 'whoami', check: [[['n'], 3]] }] });
  const receipts = selfCheck({
    'a-receipt-of-the-node': [{ as: 'a', send: 'participant.register', body: {} }],
    'a-receipt-signed-by-somebody-else': [{ as: 'a', send: 'listing.withdraw', body: { listing_id: none } }],
    'a-receipt-for-another-message': [{ as: 'a', send: 'access.request', body: { listing_id: none } }],
    'a-refusal-signed-by-somebody-else': [{ as: 'a', send: 'mandate.revoke', body: { mandate_id: 'sha256:' + '0'.repeat(64) }, expect: 'forbidden' }],
    'a-receipt-of-another-node': [{ as: 'a', send: 'access.revoke', body: { listing_id: none, grantee: other.did } }],
  });
  const taken = { 'a-receipt-of-the-node': true, 'a-receipt-signed-by-somebody-else': false, 'a-receipt-for-another-message': false, 'a-refusal-signed-by-somebody-else': false, 'a-receipt-of-another-node': false };
  assert.deepEqual((await runCaseFile(waiting, standIn)).results, [{ id: 'waits-for-the-third-answer', ok: true }]);
  assert.equal(asked, 3, 'the query was repeated until its check held, and not once more');
  asked = 0;
  assert.equal((await runCaseFile(impatient, standIn)).results[0].ok, false);
  assert.equal(asked, 1);
  assert.deepEqual(verdicts((await runCaseFile(receipts, standIn)).results), taken);
  await assert.rejects(runCaseFile(receipts, standIn + '/liar'), /descriptor does not verify/);

  if (!hasPython()) return t.diagnostic('python3 not available: second runner not exercised');
  const dir = tmpDir('ompp-runner-check-');
  for (const [name, content] of Object.entries({ file, waiting, impatient, receipts })) writeFileSync(join(dir, name + '.json'), JSON.stringify(content));
  const said = (py) => Object.fromEntries(py.lines.filter((l) => /^ {2}(ok|FAIL) /.test(l)).map((l) => [l.slice(8).split(':')[0], l.startsWith('  ok')]));
  const py = await pythonRunner(nodes.alpha.url, [join(dir, 'file.json')]);
  assert.equal(py.status, 1, 'a failed case makes the second runner exit with status 1');
  for (const [id, ok] of Object.entries(expected)) assert.equal(said(py)[id], ok, `second runner, case ${id}: ${py.lines.find((l) => l.slice(8).startsWith(id))}`);
  assert.match(py.stdout, new RegExp(`\\n${Object.keys(pass).length} cases passed, ${Object.keys(fail).length} failed\\n`));
  asked = 0;
  const pyWaiting = await pythonRunner(standIn, [join(dir, 'waiting.json')]);
  assert.equal(pyWaiting.status, 0, pyWaiting.stdout + pyWaiting.stderr);
  assert.equal(asked, 3);
  asked = 0;
  assert.equal((await pythonRunner(standIn, [join(dir, 'impatient.json')])).status, 1);
  assert.equal(asked, 1);
  const pyReceipts = await pythonRunner(standIn, [join(dir, 'receipts.json')]);
  for (const [id, ok] of Object.entries(taken)) assert.equal(said(pyReceipts)[id], ok, `second runner, case ${id}`);
  const pyLiar = await pythonRunner(standIn + '/liar', [join(dir, 'receipts.json')]);
  assert.equal(pyLiar.status, 1);
  assert.ok(pyLiar.lines.some((l) => l.startsWith('  FAIL  node descriptor of ')) && !pyLiar.stdout.includes('cases passed'), 'no case is played against a node whose descriptor does not verify');
});

test('a node offers only what it can honour: example profile absent by default, vocabulary by configuration, no rules without code', async (t) => {
  // a vocabulary-only profile somebody else wrote, and one that declares a rule this node has no code for
  const dir = tmpDir('ompp-profile-dirs-');
  const put = (name, manifest, schema) => {
    mkdirSync(join(dir, name, '1.0'), { recursive: true });
    writeFileSync(join(dir, name, '1.0', 'profile.json'), JSON.stringify(manifest));
    writeFileSync(join(dir, name, '1.0', 'schema.json'), JSON.stringify(schema));
  };
  const BOAT = 'https://boats.example.org/profiles/charter/1.0';
  const RULED = 'https://boats.example.org/profiles/licensed-skipper/1.0';
  put('charter', { id: BOAT, name: 'charter', version: '1.0', title: 'Boat charter vocabulary', kind: 'domain', status: 'example', parts: ['listing'], rules: [] },
    { $id: BOAT, $defs: { listing: { type: 'object', required: ['berths'], additionalProperties: false, properties: { berths: { type: 'integer', minimum: 1 }, skipper: { type: 'boolean' } } } } });
  put('licensed-skipper', { id: RULED, name: 'licensed-skipper', version: '1.0', title: 'Has a rule', kind: 'domain', status: 'example', parts: ['listing'], rules: [{ id: 'R1', on: 'listing.publish', error: 'forbidden', summary: 'Something this node has no code for.' }] },
    { $id: RULED, $defs: { listing: { type: 'object' } } });

  const nodes = await startNodes([{ name: 'plain' }, { name: 'configured', profileDirs: [dir] }]);
  t.after(nodes.stop);
  const { plain, configured } = nodes;
  const offered = async (n) => (await (await fetch(n.url + '/.well-known/ompp')).json()).profiles;
  assert.deepEqual(await offered(plain), [], 'a node that is told of no profile offers none');
  assert.deepEqual(await offered(configured), [BOAT], 'the vocabulary profile is offered; the one whose rule the node has no code for is not');
  assert.ok(!(await offered(configured)).includes(RULED));

  // an example profile is not offered unless the node is told to, so its cases are skipped, not failed: by both runners
  const exampleFile = join(EXAMPLE_PROFILES, 'stated-briefly', '0.1', 'cases.json');
  assert.match((await runCaseFile(read(exampleFile), plain.url)).skipped, /does not offer/);
  if (hasPython()) {
    const py = await pythonRunner(plain.url, [exampleFile]);
    assert.equal(py.status, 0, py.stdout + py.stderr);
    assert.ok(py.lines.some((l) => l.startsWith('  skip  node does not offer ')) && /\n0 cases passed\n/.test(py.stdout), py.stdout);
  }

  // on the configured node the foreign vocabulary is enforced; on the plain node it is carried untouched
  const listing = (berths) => ({ revision: 1, side: 'offer', category: 'service.charter', title: 'Sailing boat', units_total: 1, valid_until: inDays(5), profiles: { [BOAT]: { berths } } });
  const a = await person(configured, 'a');
  assert.equal((await a.send('listing.publish', listing('six'))).error.code, 'schema_invalid');
  assert.ok((await a.send('listing.publish', listing(6))).ok);
  const b = await person(plain, 'b');
  assert.ok((await b.send('listing.publish', listing('six'))).ok, 'a node that does not know a non-critical profile does not interpret it');
  assert.equal((await b.send('listing.publish', { ...listing(6), critical: [BOAT] })).error.code, 'unsupported_critical_profile');
  // schema and manifest of an offered profile are served by the node
  const served = (await (await fetch(configured.url + '/ompp/v0/schemas')).json()).schemas;
  assert.ok(served.includes('profile.charter.1.0.schema.json') && served.includes('profile.charter.1.0.manifest.json') && !served.some((f) => f.includes('licensed-skipper')));
  assert.equal((await (await fetch(configured.url + '/ompp/v0/schemas/profile.charter.1.0.manifest.json')).json()).id, BOAT);
});

test('the texts next to the cases are true: every declared rule is described, every example validates, no word of the model before obligations is left', () => {
  const { registry } = loadAll(EXAMPLES.profileDirs, ruleSet(EXAMPLES.rules));
  const [provider, customer] = [Key.generate().did, Key.generate().did];
  let examples = 0;
  for (const p of profiles()) {
    const text = readFileSync(join(p.dir, 'README.md'), 'utf8');
    assert.ok(text.includes(`\`${p.manifest.id}\``), `${p.manifest.name}: the text names the identifier`);
    assert.match(text, new RegExp(`\\*\\*Rules:\\*\\* ${p.manifest.rules.length ? `R1–R${p.manifest.rules.length}` : 'none'} `), `${p.manifest.name}: the header says which rules there are`);
    for (const rule of p.manifest.rules) {
      const row = text.split('\n').find((line) => line.startsWith(`| **${rule.id} `));
      assert.ok(row?.includes(`\`${rule.error}\``), `${p.manifest.name}: the text describes ${rule.id} with the error ${rule.error}`);
    }
    for (const [, block] of text.matchAll(/```json\n([\s\S]*?)```/g)) {
      const v = JSON.parse(block.trim().startsWith('{') ? block : `{${block}}`); // an example is a whole object or the members of one
      examples++;
      if (v.obligations) {
        const terms = { provider, customer, title: 'Example', units: 1, currency: 'EUR', rail: RAIL_SIMULATED, ...v };
        assert.deepEqual(registry.validate(schemaId('terms'), terms), [], `${p.manifest.name}: terms example`);
        assert.deepEqual(registry.validate(`${p.manifest.id}#/$defs/terms`, terms.profiles[p.manifest.id]), [], `${p.manifest.name}: profile data of the terms example`);
        assert.ok((terms.critical ?? []).every((id) => Object.hasOwn(terms.profiles, id)));
        const named = terms.profiles[p.manifest.id].statement_obligation;
        if (named !== undefined) assert.deepEqual(terms.obligations.filter((o) => o.id === named).map((o) => [o.kind, o.debtor]), [['deliver', 'provider']], 'the example satisfies the rule about the statement obligation');
      } else {
        assert.deepEqual(registry.validate(bodyRef('delivery.submit'), v), [], `${p.manifest.name}: delivery example`);
        assert.deepEqual(registry.validate(`${p.manifest.id}#/$defs/delivery`, v.profiles[p.manifest.id]), [], `${p.manifest.name}: profile data of the delivery example`);
      }
    }
  }
  assert.equal(examples, 2, 'the example with rules shows terms and the delivery that carries its statement');

  const format = readFileSync(join(ROOT, 'conformance', 'README.md'), 'utf8');
  for (const f of coreFiles()) assert.ok(format.includes(`\`${relative(ROOT, f)}\``), `conformance/README.md names ${relative(ROOT, f)}`);
  const index = readFileSync(join(EXAMPLE_PROFILES, 'README.md'), 'utf8');
  for (const p of profiles()) assert.ok(index.includes(`[${p.manifest.name}/${p.manifest.version}]`), `the index of the examples names ${p.manifest.name}`);

  // price, payment trigger, delivery method and the old contract states are gone from terms and records; a listing keeps its price
  const texts = [...profiles().map((p) => join(p.dir, 'README.md')), join(EXAMPLE_PROFILES, 'README.md'), join(ROOT, 'conformance', 'README.md'), join(ROOT, 'conformance', 'wire_client.py')];
  const caseFiles = [...coreFiles(), ...profiles().map((p) => join(p.dir, 'cases.json'))];
  for (const f of [...texts, ...caseFiles]) {
    assert.equal(/on-delivery-acceptance|due_by|"trigger"|"method"|settlement_instruction|["']completed["']/.exec(readFileSync(f, 'utf8'))?.[0], undefined, relative(ROOT, f));
  }
  const objects = (v, out = []) => {
    if (v && typeof v === 'object') {
      if (!Array.isArray(v)) out.push(v);
      for (const x of Object.values(v)) objects(x, out);
    }
    return out;
  };
  for (const f of caseFiles) {
    for (const o of objects(read(f))) {
      if (Object.hasOwn(o, 'price')) assert.ok(Object.hasOwn(o, 'side') && Object.hasOwn(o, 'category'), `${relative(ROOT, f)}: a price outside a listing`);
      if (Array.isArray(o.obligations)) assert.deepEqual(['price', 'payment', 'delivery', 'items'].filter((k) => Object.hasOwn(o, k)), [], `${relative(ROOT, f)}: terms with a member of the old model`);
    }
  }
});
