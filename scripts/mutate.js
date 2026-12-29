#!/usr/bin/env node
// Does a test notice when a rule is taken out? Breaks one rule at a time in a copy of the
// project and runs the tests that should object. Not part of `npm run check` (it takes a few
// minutes); run it after changing the engine or the client:
//
//   npm run mutate                      all
//   npm run mutate -- --only M9,M12     some
//   npm run mutate -- --list            their numbers and names
//   npm run mutate -- --write-hints     all, and remember which test file noticed which mutation
//
// A mutation nobody notices is a rule without a test: write one. A mutation whose text is no
// longer in the code fails too, so that the list keeps up with the code.
//
// "Noticed" means one thing only: a test file ran to its end and reported a failing test. A run
// that was stopped, ran out of time or memory, could not load the changed file, or ended without
// saying how its tests went, is no verdict of any test: it is reported as NOT MEASURED and never
// counted as noticed. Before any mutation the unchanged copy has to pass every test file used.
// Exit status: 0 every mutation noticed, 1 a rule without a test, 2 something was not measured.

import { spawn } from 'node:child_process';
import { mkdtempSync, cpSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { outcomeOfTest } from './maintenance/lib.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1].split(',') : null;
const E = 'src/node/engine.js';
const N = 'src/node/node.js';
const C = 'src/sdk/client.js';
const J = 'src/node/journal.js';
const PAY = 'src/core/payout.js';
const MONEY = 'src/core/money.js';
const TESTS = ['operator-rule', 'profiles', 'core-rest', 'core-entry', 'payout', 'exact', 'shared-artifact', 'final-review', 'untried', 'gaps', 'review-findings', 'addressed', 'obligations', 'verification', 'use-cases', 'protocol-authz', 'protocol-negotiation', 'persistence', 'transitions', 'pairwise', 'composition'];

/** [name, file, what is there, what takes its place, first test files to try] */
const MUTATIONS = [
  // what whoever runs a node does not take, and does not show (docs/around-a-node.md)
  ['rule of the operator not applied', N, 'if (said instanceof OmppError) throw said;', 'if (said instanceof OmppError) return;'],
  ['rule of the operator asked about a repeated message', N, 'if (!planned.duplicate && this.o.admit) this.#asked(', 'if (this.o.admit) this.#asked('],
  ['an answer of a rule that is no answer is taken for none', N, 'if (said !== undefined && said !== null) throw new Error(', 'if (false) throw new Error('],
  ['false is taken for no answer of a rule', N, 'if (said !== undefined && said !== null) throw new Error(', 'if (said) throw new Error('],
  ['a rule that changed the message it was asked about goes on', N, 'if (contentHash(env) !== ctx.hash) throw new Error(', 'if (false) throw new Error('],
  ['a rule is handed the message itself, not a copy', N, 'const env = structuredClone(ctx.env);', 'const env = ctx.env;'],
  ['anything but yes shows a listing', N, 'try { return this.o.shows(record, origin, where) === true; }', 'try { return Boolean(this.o.shows(record, origin, where)); }'],
  ['another node stops at an empty page of the feed', N, 'if (!(feed.next > peer.cursor)) break;', 'if (!feed.items.length || !(feed.next > peer.cursor)) break;'],
  ['a private section read while it is not shown', N, "if (ctx.body.q === 'listing.private' && !this.#mayRead(", "if (false && !this.#mayRead("],
  ['a party loses the private section of its contract', N, 'c.listing.hash === record.listing_hash && ', 'false && '],
  ['a conversation tells how a listing is called that is not shown', N, "if (ctx.body.q === 'thread.get') this.#untitled(ctx.principal, result);", ''],
  ['addressed listings are given whatever is shown', N, ".filter(({ $sign }) => this.#shown($sign, 'local', 'addressed'))", ''],
  ['a broken rule of the operator shows a listing', N, "this.log('shows', e);\n      return false;", "this.log('shows', e);\n      return true;"],
  ['revoked guest still told of the closing', E, 'x.id !== exceptThread && this.canSeeListing(rec, x.counterparty)', 'x.id !== exceptThread'],
  ['revoked guest can accept', E, "if (!this.canSeeListing(rec, P)) fail('forbidden', 'this listing is no longer addressed", "if (false) fail('forbidden', 'this listing is no longer addressed"],
  ['addressed listing in the feed', N, '.filter((l) => l.updated_seq > after && isPublic(l))', '.filter((l) => l.updated_seq > after)'],
  ['visibility can change', E, "(b.visibility ?? 'public') !== (rec.body.visibility ?? 'public')", 'false'],
  ['inquiry reaches who opted out', E, 'if (!theirs && !p?.accepts_inquiries)', 'if (!theirs && !p)'],
  ['unanswered inquiries unlimited', E, 'unanswered >= this.policies.max_unanswered_inquiries', 'false'],
  ['closed listing frees budget', E, "this.state.listings.get(t.listing_id).status === 'withdrawn'", "this.listingStatus(this.state.listings.get(t.listing_id), now) !== 'open'"],
  ['agreed commitment not capped', E, 'Math.min((c.commit[side][mid] ?? 0) + commitDelta, owes(terms, side))', '(c.commit[side][mid] ?? 0) + commitDelta'],
  ['payment ignores a live amendment', E, 'const p = this._reservingAmendment(c, ctx.mandateId, now);', 'const p = null;'],
  ['prepayments stack', E, 'if (addsUnsecured) this._checkUnsecured(lim, unsecured(terms, side));', 'if (addsUnsecured) this._checkUnsecured(lim, unsecured(terms, side, (o) => !used.has(o.id)));'],
  ['waiver of the proposer not counted', E, 'if (d.giveup > 0) c.waived[s][mid]', 'if (d.giveup > 0 && s === side) c.waived[s][mid]'],
  ['A2-stale amendment reserves', E, 'touched_seq > p.recorded_seq)) return true;', 'touched_seq > p.recorded_seq)) return false;'],
  ['A3-stale amendment reserves', E, "return !f || f.o.state !== 'delivered' || f.o.deliveries.at(-1) !== f.d;", 'return false;'],
  ['A2-stale amendment accepted', E, "if (touched) fail('proposal_stale'", "if (false) fail('proposal_stale'"],
  ['lapse counts from the first delivery', E, 'const admissible = ms(d.at) + days * DAY;', 'const admissible = ms(o.deliveries[0].at) + days * DAY;'],
  ['lapse a day early', E, 'const admissible = ms(d.at) + days * DAY;', 'const admissible = ms(d.at) + (days - 1) * DAY;'],
  ['agent acts for both sides', E, 'if (ctx.viaMandate && parties.includes(ctx.signer))', 'if (false)'],
  ['documents of terms unchecked', E, 'if (!this.canReadBlob(P, d.hash)) fail(', 'if (false) fail('],
  ['private section given to who had none', E, 'const seen = rec.grants.has(counterparty) ? rec.private : null;', 'const seen = rec.private;'],
  ['foreign profile data in a delivery', E, "if (stray) fail('schema_invalid'", "if (false) fail('schema_invalid'"],
  ['event page ends between two', E, 'items.length >= limit && this.state.events[i + 1]?.seq !== e.seq', 'items.length >= limit'],
  ['clock runs backwards', N, 'Math.max(this.latest, (o.clock ?? Date.now)())', '(o.clock ?? Date.now)()'],
  ['settlement record not verified on replay', N, 'if (st && !verifyObject(st, this.did))', 'if (false)'],
  ['mandate usage told to strangers', E, 'if (!ctx.mandateId && !this._isMandateOf(ctx.principal, mid))', 'if (false)'],
  ['record: cancellation without right', C, "if (by !== 'either' && who !== partyOf(by))", 'if (false)'],
  ['record: cancellation too late', C, "bad('cancellation: the agreed time had passed')", 'void 0'],
  ['record: lapse without a period', C, 'if (spec.review_days === undefined) bad(', 'if (false) bad('],
  ['record: message about another delivery', C, 'env?.body?.delivery_hash === d.hash ||', 'true ||'],
  ['record: agent without scope', C, 'if (env.mandate) for (const x of authorityProblems(env)) problems.push(`${label}: ${x}`);', ''],
  ['record: beyond the mandate', C, 'if (counts > 0 && (', 'if (false && ('],
  ['record: chain not checked', C, 'bad(`${label}: does not continue the chain of revisions`)', 'void 0'],
  ['record: hidden acceptance', C, 'if (acceptedBy.get(hash) !== r.proposal_hash) bad(', 'if (false) bad('],
  ['record: other listing', C, "bad('the listing shown is not the one the first proposal refers to')", 'void 0'],
  ['record: states not recomputed', C, 'if (o.state !== expected) bad(', 'if (false) bad('],
  ['inquiries unchecked', C, "throw new OmppClientError('bad_inquiry', 'the node showed", "void new OmppClientError('bad_inquiry', 'the node showed"],
  ['addressed listings unchecked', C, 'if (!verifyListingRecord(i.record).length && i.record.node === did) items.push', 'if (true) items.push'],
  ['thread: terms under a forged mandate', C, 'if (problems.length || contentHash(p.envelope) !== p.proposal_hash', 'if (contentHash(p.envelope) !== p.proposal_hash'],
  ['journal: goes on after an entry could not be taken back', J, 'this.stop(`an unfinished entry could not be taken back (${f.message})`);', 'void f;'],
  ['journal: not all bytes written', J, 'for (let done = 0; done < bytes.length;) {', 'for (let done = 0; done < 1;) {'],
  ['recorded, not applied, and goes on', N, 'this.journal.stop(`entry ${this.journal.seq} was recorded', 'void (`entry ${this.journal.seq} was recorded'],
  ['document recorded but not written', N, 'planned.before?.();', 'void 0;'],
  ['a wrong clock that was only looked at stays', N, 'this.clock = () => Math.max(this.latest,', 'this.clock = () => this.latest = Math.max(this.latest,'],
  ['two processes on one directory', 'src/node/files.js', 'if (pid > 0 && pid !== process.pid && alive(pid)) throw', 'if (false) throw'],
  ['removed peer still relayed to', N, 'this.fed.peers = {}; // only', '// only'],
  ['pins forgotten silently', N, "throw new Error(`${fedFile} is unreadable; delete it to pin the peers' keys anew`, { cause: e });", 'void e;'],
  ['a second report of the rail counts', N, "if (this.closed || o.state !== 'settling' || o.settling !== s) return;", 'if (this.closed) return;'],
  ['document passed on by naming its hash', E, '(c.listing.passes_on.includes(hash) || b.owners.includes(principalOf(c.listing.envelope)))', 'true'],
  ['other party writes a notice for the principal', E, "    this._checkOneSide(ctx, c.provider, c.customer);\n    if (b.obligation !== undefined", '    if (b.obligation !== undefined'],
  ['other party declines or withdraws for the principal', E, '  this._checkOneSide(ctx, t.owner, t.counterparty);\n  return { t, p };', '  return { t, p };'],
  ['one key agrees with itself', E, 'this._checkTwoKeys(ctx, p.signer);', ''],
  ['one key reviews its own delivery', E, "if (role === 'creditor') this._checkTwoKeys(ctx, d.signer);", ''],
  ['agent moves a listing into its field', E, 'this._checkCategory(ctx, rec.body.category); // no agent', '// no agent'],
  ['category of what the listing has become', E, 'this._checkCategory(ctx, p.cited.envelope.body.category);', 'this._checkCategory(ctx, rec.body.category);'],
  ['amendment: category of what the listing has become', E, 'contract ? contract.listing.envelope.body.category : rec.body.category', 'rec.body.category'],
  ['ceilings turned into amounts for free', E, 'owes(b, s) - owes(a, s), fixed(b, s) - fixed(a, s)', 'owes(b, s) - owes(a, s)'],
  ['sold-out listing never reopens', E, "if (next.status === 'closed' && next.units_total > next.units_contracted) {", 'if (false) {'],
  ['expired listing accepts', E, "if (status === 'expired') fail('listing_expired', 'listing has expired');\n    if (status !== 'open') fail('listing_closed', `listing is ${status}`, { status });\n    const available", 'const available'],
  ['relay answers for the host', C, "json.relay?.status === 'refused' && receipt.status === 'rejected'", "json.relay?.status === 'refused'"],
  ['refusal of another message taken as the answer', C, 'if (receipt.message_hash !== hashOrNull(envelope) && (hashOrNull(envelope) !== null || receipt.status === \'recorded\'))', "if (receipt.status === 'recorded' && receipt.message_hash !== hashOrNull(envelope))"],
  ['copied descriptor: client', C, 'if (!sameAddress(json.url, url))', 'if (false)'],
  ['copied descriptor: peer', N, 'if (!sameAddress(desc.url, url))', 'if (false)'],
  ['redirects followed', 'src/core/http.js', "redirect: 'manual'", "redirect: 'follow'"],
  ['listing under a mandate that does not cover it: client', C, 'if (env.mandate) for (const x of authorityProblems(env)) problems.push(x);', ''],
  ['listing under a mandate that does not cover it: index', N, 'if (authorityProblems(env).length)', 'if (false)'],
  ['another conversation than asked for', C, 'if (other && c.with !== other)', 'if (false)'],
  ['record: one key for both sides', C, 'if (r.proposal.from === r.acceptance.from) bad(', 'if (false) bad('],
  ['record: one party signs for the other', C, 'if (env.mandate && parties.includes(env.from)) bad(', 'if (false) bad('],
  ['another contract than asked for', C, 'if (c?.id !== contract_id || c?.host !== aud)', 'if (false)'],
  // requests about a revision of something shared, spec §7.8
  ['outcome of what was no request', E, 'if (!cited?.envelope.body.about || cited.sender === P)', 'if (cited?.sender === P)'],
  ['outcome stated by who asked', E, 'if (!cited?.envelope.body.about || cited.sender === P)', 'if (!cited?.envelope.body.about)'],
  ['request and outcome in one', E, 'if (b.about) fail(', 'if (false) fail('],
  ['a professional statement in an inquiry', E, "if (e.kind === 'attestation') fail(", 'if (false) fail('],
  ['an agent gives access without the scope', E, "if (ctx.viaMandate && !ctx.mandate.scopes.includes('access:grant'))", 'if (false)'],
  ['a revoked reader hands the document on', E, '!this._entitled(ctx.principal, e.hash)) fail(', '!this.canReadBlob(ctx.principal, e.hash)) fail('],
  ['an inquiry hands over what the sender has not', E, 'if (!e.hash || !this._entitled(ctx.principal, e.hash)) fail(', 'if (false) fail('],
  ['documents of an inquiry open to all', E, 'filter((t) => t.parties.includes(principal)).flatMap((t) => t.messages)', 'filter(() => true).flatMap((t) => t.messages)'],
  ['outcomes held up by the limit', E, '!replay && !askedFor && unanswered', '!replay && unanswered'],
  ['outcomes without any limit', E, 'const askedFor = b.outcome !== undefined && !first.has(b.in_reply_to);', 'const askedFor = b.outcome !== undefined;'],
  ['client counts anybody\'s outcome', C, '&& r.sender === m.envelope.body.recipient', ''],
  // found by the exact measurement (scripts/untried.js)
  ['mandate used for somebody else', E, 'if (env.on_behalf_of !== m.principal) fail(', 'if (false) fail('],
  ['a mandate for oneself', E, 'if (m.principal === m.agent) fail(', 'if (false) fail('],
  ['ceilings are not unsecured', E, 'if (!secured) sum += o.amount_minor ?? o.up_to_minor;', 'if (!secured) sum += o.amount_minor ?? 0;'],
  ['units below what is contracted', E, 'if (b.units_total < rec.units_contracted) fail(', 'if (false) fail('],
  ['link to a past revision', E, 'if (t.hash && t.hash !== l.hash) fail(', 'if (false) fail('],
  ['expired relayed message still pending', N, "if (rec.status === 'expired') fail(", 'if (false) fail('],
  ['record: cancelled by the other', C, 'if (who !== c.cancellation.by) bad(', 'if (false) bad('],
  ['record: another payment instructed', C, 'if (b.obligation !== o.id || !same(b.amount,', 'if (false && !same(b.amount,'],
  ['record: delivery after an open one', C, "if (!isLast && d.status !== 'rejected') bad(", 'if (false) bad('],
  // mechanisms: what core holds a listing's rules to (spec §10.7)
  ['two mechanisms on one listing', E, "if (named.length > 1) fail(", 'if (false) fail('],
  ['a mechanism that is not critical', E, "if (named.length && !(b.critical ?? []).includes(named[0])) fail(", 'if (false) fail('],
  ['a mechanism dropped by a revision', E, "if (rec && mechanisms(rec.body).join() !== named.join()) fail(", 'if (false) fail('],
  ['the award scope accepts anything', E, '&& !awarding.some(([x]) => x.decides)) {', '&& false) {'],
  ['the award scope where no rule decides', E, '!awarding.some(([x]) => x.decides)', '!awarding.length'],
  ['a sealed thread can be read', E, "if (sealed) fail('forbidden', `the proposals", "if (false) fail('forbidden', `the proposals"],
  ['a sealed thread shows its bid in the list', E, 'latest: unreadable ? null : p && {', 'latest: p && {'],
  ['an answer that tells the hash of a sealed bid', E, 'if (thread && !replay) this._checkSealed(thread, P, now);', ''],
  ['a decline that depends on a sealed bid', E, 'if (!replay) this._checkSealed(t, ctx.principal, now);', ''],
  ['a sealed thread read through thread.get', E, '    this._checkSealed(t, ctx.principal, now);\n    if (ctx.principal !== t.counterparty) this._checkOffered(l.body);', '    if (ctx.principal !== t.counterparty) this._checkOffered(l.body);'],
  ['a proposal on a listing whose rules are gone', E, 'if (!replay) this._checkOffered(contract ? contract.listing.envelope.body : rec.body);', ''],
  ['an acceptance on a listing whose rules are gone', E, 'if (!replay) this._checkOffered((contract ? contract.listing : p.cited).envelope.body);', ''],
  ['bids shown to the owner when the rules are gone', E, 'if (ctx.principal !== t.counterparty) this._checkOffered(l.body);', ''],
  ['bids listed for the owner when the rules are gone', E, 'const unreadable = sealed || (principal !== t.counterparty && this._notOffered(l.body));', 'const unreadable = sealed;'],
  ['a result for anybody', E, "const [rule] = party ? this._rules(l.body, 'result') : [];", "const [rule] = this._rules(l.body, 'result');"],
  ['rules on withdrawal skipped', E, "if (!replay) this._checkRetract(t, p, ctx, now, 'withdraw');", ''],
  ['rules on decline skipped', E, "if (!replay) this._checkRetract(t, p, ctx, now, 'decline');", ''],
  ['the check of an award is not recorded', E, 'const checks = [...p.checks, ...awardChecks];', 'const checks = [...p.checks];'],
  ['a delivery under terms whose rules are gone', E, "if (gone) fail('unsupported_critical_profile', `the terms of this contract", "if (false) fail('unsupported_critical_profile', `the terms of this contract"],
  // a mechanism on a listing
  ['auction: awarded before the close', E, 'if (!replay) this._checkSealed(t, P, now);', ''],
  // exact arithmetic
  ['split: the rest by order, not by remainder', MONEY, '(a.rest === b.rest ? a.i - b.i : a.rest > b.rest ? -1 : 1)', '(a.i - b.i)'],
  ['split: a tie to the later share', MONEY, 'a.rest === b.rest ? a.i - b.i', 'a.rest === b.rest ? b.i - a.i'],
  ['conversion rounds up', MONEY, '(BigInt(amount_minor) * BigInt(num)) / BigInt(den);', '(BigInt(amount_minor) * BigInt(num)) / BigInt(den) + 1n;'],
  // payout: what a rail can do, and what its provider reports (spec §9.6)
  ['payout on a rail that states nothing', E, "if (terms.payout) fail('unsupported_payout'", "if (false) fail('unsupported_payout'"],
  ['a currency the rail does not charge', E, 'if (!can.denominations.includes(terms.currency)) fail(', 'if (false) fail('],
  ['a payee without a payout', E, "if (side !== open && terms.obligations.some((o) => o.kind === 'pay' && o.debtor !== side)) fail(", 'if (false) fail('],
  ['an auction on a rail that cannot do what its template asks', E, 'this._checkRail(terms, open);', ''],
  ['a payout the rail does not offer', E, 'if (!assets.includes(want.asset)) fail(', 'if (false) fail('],
  ['the rail is not asked again at acceptance', E, 'if (!replay) this._checkRail(terms); // what a rail can do', '// what a rail can do'],
  ['a payout moved by an amendment', E, 'if (agreed && canonicalize(terms.payout?.[side] ?? null) !== canonicalize(agreed)) fail(', 'if (false) fail('],
  ['the payout is not fixed with the instruction', E, 'if (payout) o.settling.payout = payout;', ''],
  ['any report of a rail is recorded', N, 'if (problems.length) throw new Error(`the report of', 'if (false) throw new Error(`the report of'],
  ['one transfer settles two payments', N, "&& this.engine.referenceSettled(rail.id, r.reference)) problems.push(", '&& false) problems.push('],
  ['a receipt that is not simulated on a simulated rail', N, 'if (!problems.length && r.simulated !== rail.simulated) problems.push(', 'if (false) problems.push('],
  ['receipt: unsigned', PAY, "if (r?.object !== 'provider-receipt' || !verifyObject(r, r.provider)) return [", "if (r?.object !== 'provider-receipt') return ["],
  ['receipt: of another provider', PAY, 'if (x.provider && r.provider !== x.provider) out.push(', 'if (false) out.push('],
  ['receipt: for another instruction', PAY, 'if (r.rail !== x.rail || r.instruction !== x.instruction) out.push(', 'if (false) out.push('],
  ['receipt: for another payee', PAY, 'if (r.payee !== x.payee) out.push(', 'if (false) out.push('],
  ['receipt: over another amount', PAY, 'if (r.charged.currency !== x.amount.currency || r.charged.amount_minor !== x.amount.amount_minor) out.push(', 'if (false) out.push('],
  ['receipt: a payout for a failed payment', PAY, "return r.payout ? [...out, 'it reports a payout for a payment that failed'] : out;", 'return out;'],
  ['receipt: paid out elsewhere', PAY, "if (r.payout?.country !== x.payout?.country || r.payout?.asset !== x.payout?.asset || !r.payout) return [", 'if (!r.payout) return ['],
  ['receipt: a rate where none belongs', PAY, 'if (sameAsset !== (r.fx === undefined)) out.push(', 'if (false) out.push('],
  ['receipt: numbers that do not add up', PAY, 'if (converted === null || r.payout.amount_minor !== converted - fees) out.push(', 'if (converted === null) out.push('],
  ['record: no receipt where a payout was agreed', C, 'if (!agreed && r === undefined) return;', 'if (r === undefined) return;'],
  ['record: receipt and record disagree', C, "if (r && ((r.status === 'paid') !== (st.status === 'settled') || r.reference !== st.reference || r.simulated !== st.simulated)) bad(", 'if (false) bad('],
  ['record: a receipt by a key that is not the rail\'s', C, 'if (receipts.some((st) => rails.some((x) => x.rail === st.rail && x.provider !== st.provider_receipt.provider))) problems.push(', 'if (false) problems.push('],
  ['result: unsigned', C, "if (record?.object !== 'mechanism-result' || !verifyObject(record, record.node)) return [", "if (record?.object !== 'mechanism-result') return ["],
];

// Which test file noticed a mutation the last time somebody wrote it down: that one is tried first. The order
// decides how long a run takes and nothing else: every test file is still tried until one reports a failure.
const HINTS = join(ROOT, 'maintenance', 'mutation-hints.json');
const hints = existsSync(HINTS) ? JSON.parse(readFileSync(HINTS, 'utf8')) : {};
const order = (m) => (TESTS.includes(hints[m.name]) ? [hints[m.name], ...TESTS.filter((t) => t !== hints[m.name])] : TESTS);
const noticedBy = {};

/**
 * What one test file says about a copy: 'passed', 'failed' or 'abnormal' (no verdict). The file is run directly,
 * not under `node --test`: there the runner would print a file that could not load, or whose process was killed,
 * as a failing test.
 */
const outcome = (dir, test) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['--max-old-space-size=256', '--test-force-exit', '--test-timeout=30000', '--test-reporter=tap', `test/${test}.test.js`], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  let stdout = '';
  child.stdout.on('data', (c) => (stdout += c));
  child.once('error', (error) => resolve(outcomeOfTest({ error })));
  child.once('close', (status, signal) => resolve(outcomeOfTest({ status, signal, stdout })));
});
const parses = (file) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['--check', file], { stdio: 'ignore' });
  child.once('error', () => resolve(false));
  child.once('close', (status) => resolve(status === 0));
});
const copy = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ompp-mutant-'));
  for (const d of ['src', 'test', 'spec', 'conformance', 'scripts', 'package.json']) cpSync(join(ROOT, d), join(dir, d), { recursive: true });
  return dir;
};

const list = MUTATIONS.map((m, i) => ({ id: 'M' + (i + 1), name: m[0], file: m[1], from: m[2], to: m[3] })).filter((m) => !only || only.includes(m.id));
if (process.argv.includes('--list')) {
  for (const m of list) console.log(`${m.id} ${m.name}`);
  process.exit(0);
}

// the unchanged copy has to pass every test file that will be used
{
  const dir = copy();
  const queue = [...TESTS];
  const dirty = [];
  await Promise.all([1, 2, 3].map(async () => {
    while (queue.length) {
      const t = queue.shift();
      const o = await outcome(dir, t);
      if (o !== 'passed') dirty.push(`${t} ${o === 'failed' ? 'has a failing test' : 'did not run normally'}`);
    }
  }));
  rmSync(dir, { recursive: true, force: true });
  if (dirty.length) {
    console.log(`NO CLEAN BASELINE: without any mutation, ${dirty.join('; ')}. Nothing was measured.`);
    process.exit(2);
  }
}

const unnoticed = [];
const unmeasured = [];
const worker = async () => {
  const dir = copy();
  while (list.length) {
    const m = list.shift();
    const source = readFileSync(join(ROOT, m.file), 'utf8');
    if (source.split(m.from).length !== 2) {
      unnoticed.push(m.id);
      console.log(`FAIL ${m.id} ${m.name}: its text is not in ${m.file} exactly once; update the list`);
      continue;
    }
    writeFileSync(join(dir, m.file), source.replace(m.from, () => m.to));
    let by = null;
    let abnormal = (await parses(join(dir, m.file))) ? null : 'the changed file does not parse';
    for (const t of abnormal ? [] : order(m)) {
      const o = await outcome(dir, t);
      if (o === 'abnormal') abnormal ??= `${t} did not run normally`;
      if (o !== 'failed') continue;
      by = t;
      break;
    }
    writeFileSync(join(dir, m.file), source);
    if (by) noticedBy[m.name] = by;
    if (by) console.log(`ok   ${m.id} ${m.name}: noticed by ${by}`);
    else if (abnormal) {
      unmeasured.push(m.id);
      console.log(`??   ${m.id} ${m.name}: NOT MEASURED (${abnormal}, and no test reported a failure)`);
    } else {
      unnoticed.push(m.id);
      console.log(`FAIL ${m.id} ${m.name}: NOBODY NOTICES`);
    }
  }
  rmSync(dir, { recursive: true, force: true });
};
await Promise.all([worker(), worker(), worker()]);
if (process.argv.includes('--write-hints')) {
  const all = { ...hints, ...noticedBy };
  writeFileSync(HINTS, JSON.stringify(Object.fromEntries(MUTATIONS.map((m) => m[0]).filter((name) => all[name]).map((name) => [name, all[name]])), null, 1) + '\n');
}
if (unmeasured.length) console.log(`\n${unmeasured.length} NOT MEASURED: ${unmeasured.join(', ')}`);
console.log(unnoticed.length ? `\n${unnoticed.length} RULE(S) WITHOUT A TEST: ${unnoticed.join(', ')}` : unmeasured.length ? '\nNO MUTATION WENT UNNOTICED, BUT NOT ALL WERE MEASURED' : '\nEVERY MUTATION IS NOTICED');
process.exit(unnoticed.length ? 1 : unmeasured.length ? 2 : 0);
