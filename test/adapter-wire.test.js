// The independent wire-level client (Python, standard library) against two real node processes.
// Acceptance test AT-16 of the requirements this was built to.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, spawnNode, kill, freePort, tmpDir } from './helpers.js';

const CLIENT = join(ROOT, 'conformance', 'wire_client.py');

test('AT-16: an independent client (Python, standard library only) completes a cross-node exchange on the wire', async (t) => {
  if (spawnSync('python3', ['--version']).error) return t.skip('python3 is not available');
  const [pa, pb] = [await freePort(), await freePort()];
  const [ua, ub] = [`http://127.0.0.1:${pa}`, `http://127.0.0.1:${pb}`];
  // Both nodes are told to offer the example profiles, with the code of their rules: the exchange runs under one of them.
  const fast = ['--sync-interval', '250', '--profile-dir', join(ROOT, 'spec/example-profiles'), '--rules', join(ROOT, 'spec/example-profiles/rules.js')];
  const a = await spawnNode({ name: 'alpha', port: pa, dataDir: tmpDir('ompp-wire-a-'), peers: [ub], extraArgs: fast });
  const b = await spawnNode({ name: 'beta', port: pb, dataDir: tmpDir('ompp-wire-b-'), peers: [ua], extraArgs: fast });
  t.after(() => Promise.all([kill(a.child), kill(b.child)]));
  const report = join(tmpDir('ompp-wire-report-'), 'report.json');
  const r = spawnSync('python3', ['-I', CLIENT, '--customer-node', ua, '--provider-node', ub, '--json', report], { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stdout.split('\n').filter((l) => l.includes('FAIL')).join('\n') + r.stderr);
  const out = r.stdout;
  // The client's own primitives, the exchange, and a payout by the mock provider. A check added or lost changes this number on purpose.
  assert.match(out, /\n286 checks passed, 0 failed\n/);
  const passed = out.split('\n').filter((l) => l.startsWith('  ok    ')).map((l) => l.slice(8));
  assert.equal(passed.length, 286);
  assert.ok(!out.includes('FAIL'));

  // the acknowledgements are kept apart (spec §1.1) ...
  for (const line of [
    'without a grant the private section is not disclosed',
    'node B relayed the offer and says so',
    'a recorded offer is NOT an acceptance: no contract exists yet',
    'a recorded change order is NOT an amendment: the contract is still at revision 1 with its old terms',
    'a notice changes no state: status, revision and every obligation are as before',
    'the milestone is accepted BY LAPSE: the record holds the provider\'s lapse message and no acceptance by the customer',
    'every acknowledgement is its own signed object',
    'the ledger holds all seven kinds of acknowledgement',
    // ... a payout, recomputed by a client that shares no code with the node (spec §9.6) ...
    'the rail that pays out abroad says of itself that it is simulated',
    'a payout the rail does not offer is refused before anything binds: refused with unsupported_payout (HTTP 422)',
    'the provider receipt is signed by the provider the host names for the rail, is about this payment and this payee, and pays out where the terms say',
    'price and payout are two things: 120000 EUR cents charged, 130680 USD cents paid out by the mock provider, at 11/10 less 1320 in fees, recomputed here',
    'what the customer owed is what the contract says, whatever the payee received',
    'transport receipts and settlement records are signed by the node',
    'the acceptances of the offer and of the deliverables are signed by the customer, the acceptance of the change order by the provider: never by a node',
    'the acceptance by lapse is signed by the provider who delivered: it is not the customer\'s acceptance',
    'the notice is signed by its sender\'s agent, and by nobody else',
    'the professional statement is signed by the provider, never by a node or the customer',
    // ... the exchange is the obligations model: milestones, instalments, an amendment, every payment settled ...
    'revision 1 is active: the first milestone is open, everything that comes after it is pending',
    'what depended on the milestone can proceed: the first instalment and the statement are open',
    'the same contract is now at revision 2, and its terms are those of the change order',
    'revision 2 cites the terms hash of revision 1: the revisions form a chain',
    'revision 2 holds both signatures: the customer\'s proposal and the provider\'s acceptance',
    'no kept obligation moved; the added delivery is open, the added payment pending',
    'the statement is signed by the provider\'s own key, with no agent in between, about exactly the contracted document hash',
    'the contract is complete: every delivery accepted, every payment settled',
    'each payment has its own settlement record for its own instruction; together they are what the customer owed',
    // ... and the client verified the record itself (spec §9.2), and its verification can fail
    'revision 2: amends this contract and cites the terms hash of revision 1, so the revisions form a chain',
    'the current terms are those of the last revision both parties signed',
    'the record lists exactly the obligations the signed revisions have had, each with the party and the amount that were signed',
    'a record from which the first revision was removed does not verify: the chain is broken',
    'a record whose signed terms were altered does not verify',
    'a settlement record with another amount does not verify',
    'a lapse presented as the customer\'s acceptance does not verify',
    'an obligation shown with another debtor than the parties signed does not verify',
  ]) assert.ok(passed.includes(line), `missing: ${line}`);
  // a check that only starts like this, once for each of the two deliveries that waited for a review, and for the statement's instalment
  const starting = (text) => passed.filter((l) => l.startsWith(text)).length;
  assert.equal(starting('a recorded delivery is NOT an accepted deliverable'), 2);
  assert.equal(starting('an accepted deliverable is NOT a payment'), 1);
  // per revision two checks of the signatures and what they cite; per delivery, review, lapse, instruction and settlement record one each
  for (const [text, n] of [
    [/^revision \d: proposal and acceptance verify against their signers, who are exactly the provider and the customer$/, 2],
    [/^revision \d: the acceptance cites this proposal and these terms, and the terms hash is the hash of the proposal's terms$/, 2],
    [/^delivery for "(interim|statement|meeting)": signed for its debtor, names this contract and this obligation$/, 3],
    [/^delivery for "(statement|meeting)": its review is signed for the creditor and cites exactly this delivery$/, 2],
    [/^delivery for "interim": its lapse is signed for the debtor who delivered, under terms that name a review period$/, 1],
    [/^instruction for "fee-[123]": signed for its debtor, names this obligation and exactly its amount$/, 3],
    [/^settlement record for "fee-[123]": signed by the host, for this instruction, amount, payer and payee$/, 3],
    [/^fee-[123]: the record is from the simulated rail and says so: no money moved$/, 3],
    [/^notice [0-9a-f]{12}: signed for one of the two parties, about this contract$/, 1],
    [/: refused with (invalid_state \(HTTP 409\)|forbidden \(HTTP 403\)|amount_mismatch \(HTTP 422\)|already_accepted \(HTTP 409\)|scope_missing \(HTTP 403\))$/, 8],
    [/: refused with unsupported_payout \(HTTP 422\)$/, 2],
  ]) assert.equal(passed.filter((l) => text.test(l)).length, n, String(text));

  // --json holds the same checks and the ledger: seven kinds of acknowledgement, each signed by the party it belongs to
  const written = JSON.parse(readFileSync(report, 'utf8'));
  assert.deepEqual(written.checks.map((c) => c.what), passed);
  assert.ok(written.checks.every((c) => c.ok === true));
  const kinds = {};
  for (const row of written.ledger) kinds[row.kind] = (kinds[row.kind] ?? 0) + 1;
  assert.deepEqual(kinds, { 'transport receipt': 2, 'commercial acceptance': 2, 'acceptance by lapse': 1, 'settlement record': 3, notice: 1, 'professional statement': 1, 'deliverable acceptance': 2 });
  assert.equal(new Set(written.ledger.map((row) => row.sig)).size, written.ledger.length);
  const settlement = written.ledger.filter((row) => row.kind === 'settlement record');
  assert.ok(settlement.every((row) => row.signed_by === a.info.node && /did not/.test(row.does_not_prove)), 'every settlement record is the host\'s and says that no money moved');
  t.diagnostic(out.trim().split('\n').at(-1));
});

test('the independent client stays independent: standard library only, nothing of this repository', () => {
  const source = readFileSync(CLIENT, 'utf8');
  const imported = [...source.matchAll(/^\s*(?:import|from)\s+([A-Za-z_][\w.]*)/gm)].map((m) => m[1].split('.')[0]);
  assert.deepEqual([...new Set(imported)].sort(), ['argparse', 'base64', 'datetime', 'hashlib', 'json', 'os', 're', 'sys', 'time', 'urllib', 'uuid']);
  assert.ok(!/\b(subprocess|importlib|__import__|exec\(|eval\()/.test(source), 'no way around the import list');
  assert.ok(!/src\/|\.js\b/.test(source.replace(/make-vectors\.js/g, '')), 'it names no file of the reference implementation');
});
