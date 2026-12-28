#!/usr/bin/env node
// Generates spec/test-vectors/vectors.json and schema-corpus.json.
//
// Everything is deterministic (fixed seeds, fixed timestamps), so the files
// can be regenerated and compared byte for byte. `node scripts/make-vectors.js
// --check` exits non-zero if the files in spec/test-vectors differ from what
// the code produces.
//
// The signed vectors tell one story, so that every hash can be followed from
// one object to the next; test/schemas.test.js sends them to a node in that
// order. The corpus says, per schema, which documents it must accept and
// which it must refuse. Every refused document is an accepted one with exactly
// one thing changed, and is named for that thing. The one exception, kept on
// purpose, is the terms as they were before obligations.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, hashOf, unsigned } from '../src/core/canonical.js';
import { Key, publicKeyFromDid } from '../src/core/keys.js';
import { signObject, contentHash, termsHash } from '../src/core/envelope.js';
import { loadAll, ruleSet, EXAMPLE_PROFILES } from '../src/profiles/index.js';
import { omppRules } from '../spec/example-profiles/rules.js';
import { schemaId, bodyRef, RAIL_SIMULATED, RAIL_MOCK_PSP } from '../src/core/ids.js';
import { allocate, convert } from '../src/core/money.js';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'spec', 'test-vectors');
const seed = (name) => createHash('sha256').update('ompp-0.1-test-vector:' + name).digest();
const key = (name) => new Key(seed(name));
// The example profiles of this repository stand in wherever the vectors need a profile: the core knows no other.
const EXAMPLE = (name) => `https://openmarketplaceprotocol.org/example-profiles/${name}/0.1`;
const [STATED, LABELLED, FIRST] = [EXAMPLE('stated'), EXAMPLE('labelled'), EXAMPLE('first-recorded')];
const T0 = '2027-01-15T09:00:00.000Z';
const LATER = '2027-03-01T00:00:00.000Z';
const tenMinutesAfter = (iso) => new Date(Date.parse(iso) + 600_000).toISOString();

/** A copy of a document with one thing changed. */
const but = (doc, edit) => {
  const copy = structuredClone(doc);
  edit(copy);
  return copy;
};
const ob = (terms, id) => terms.obligations.find((o) => o.id === id);

function buildVectors() {
  const node = key('node');
  const hanna = key('customer');
  const agent = key('customer-agent');
  const emre = key('provider');

  // Every message goes to the one host and lives ten minutes.
  let sent = 0;
  const message = (signer, type, body, created_at, mandate) => signObject({
    ompp: '0.1', object: 'message', id: 'm-vector-' + String(++sent).padStart(4, '0'), type, from: signer.did,
    ...(mandate && { on_behalf_of: mandate.principal, mandate }),
    aud: node.did, created_at, expires_at: tenMinutesAfter(created_at), body,
  }, signer);

  // ── terms whose hash an implementation must reproduce (spec §8.4, §8.5, §9.1) ──
  const parties = { provider: emre.did, customer: hanna.did };
  const plain = {
    ...parties, title: 'Structural concept for a wall opening', units: 1, currency: 'EUR', rail: RAIL_SIMULATED,
    obligations: [
      { id: 'work', kind: 'deliver', debtor: 'provider', what: 'Structural concept' },
      { id: 'payment', kind: 'pay', debtor: 'customer', amount_minor: 157500, after: ['work'] },
    ],
    cancellation: { by: 'none' },
  };
  const staged = {
    ...parties, title: 'Wall opening with a steel beam', units: 1, currency: 'EUR', rail: RAIL_SIMULATED,
    obligations: [
      { id: 'advance', kind: 'pay', debtor: 'customer', amount_minor: 100000, what: 'advance payment' },
      { id: 'shell', kind: 'deliver', debtor: 'provider', what: 'Opening and beam', after: ['advance'], due: { by: LATER }, review_days: 7 },
      { id: 'progress', kind: 'pay', debtor: 'customer', amount_minor: 300000, after: ['shell'], due: { within_days: 30 } },
      { id: 'finish', kind: 'deliver', debtor: 'provider', what: 'Making good', after: ['shell'], review_days: 7 },
      { id: 'final', kind: 'pay', debtor: 'customer', amount_minor: 550000, after: ['finish'], due: { within_days: 30 } },
      { id: 'retention', kind: 'pay', debtor: 'customer', amount_minor: 50000, what: 'retention', after: ['finish'], due: { within_days: 180 } },
      { id: 'extras-cap', kind: 'pay', debtor: 'customer', up_to_minor: 80000, what: 'additional work by the hour, at most', after: ['shell'] },
    ],
    cancellation: { by: 'either', until: '2027-01-29T00:00:00.000Z' },
  };
  // An amendment is the complete new terms plus `amends`. Because `amends` is inside the
  // hashed value, the same terms without it have another hash.
  const moved = but(plain, (t) => {
    ob(t, 'work').due = { by: LATER };
    t.amends = { contract_id: 'ctr_0123456789abcdef01234567', terms_hash: termsHash(plain) };
  });
  const movedAsNew = but(moved, (t) => delete t.amends);
  // What a listing keeps out of the public record travels next to the message; the listing commits to its hash (spec §7.3).
  const privateSection = { salt: 'c2FsdC1mb3ItdGVzdC12ZWN0b3I', details: 'private' };

  const canonical = [
    ['empty object', {}],
    ['key order', { b: 1, a: 2, A: 3, aa: 4 }],
    ['nesting and literals', { list: [true, false, null, 0, -1, 9007199254740991], obj: { z: 'z', y: ['y'] } }],
    ['string escaping', { s: 'quote " backslash \\ newline \n tab \t control \u0001 del \u007f' }],
    ['non-ASCII is not escaped', { 'größe': 'Straße 12, 86150 Augsburg', currency: '€' }],
    ['keys sort by UTF-16 code unit', { '\uff5e': 1, '\u{1f600}': 2, z: 3 }],
    ['money', { currency: 'EUR', amount_minor: 125000 }],
    ['terms: one delivery, then one payment', plain],
    ['terms: instalments, a retention and a ceiling', staged],
    ['terms of an amendment: a new date for the delivery, and "amends"', moved],
    ['the same terms without "amends": a different hash', movedAsNew],
    ['private section of the listing below: its hash is the listing\'s "private_commitment"', privateSection],
  ].map(([name, value]) => ({ name, value, canonical: canonicalize(value), hash: hashOf(value) }));

  const keys = [['node', node], ['customer', hanna], ['customer-agent', agent], ['provider', emre], ['payment-provider', key('payment-provider')]].map(([name, k]) => ({
    name, seed_hex: k.seed.toString('hex'), public_hex: publicKeyFromDid(k.did).toString('hex'), did: k.did,
  }));

  // ── the story: a request, an offer, a contract, its performance and an agreed refund ──
  const mandate = signObject({
    ompp: '0.1', object: 'mandate', principal: hanna.did, agent: agent.did,
    scopes: ['read', 'listing:write', 'proposal:write', 'proposal:accept', 'contract:amend', 'contract:notice', 'delivery:review'],
    limits: { currency: 'EUR', max_per_contract_minor: 150000, max_total_minor: 300000, max_unsecured_minor: 30000 },
    constraints: { categories: ['service'] }, not_before: T0, expires_at: LATER, note: 'Renovation project, planning and review only',
  }, hanna);

  const listingBody = {
    revision: 1, side: 'request', category: 'service.review', title: 'Independent review of a structural concept',
    summary: 'Synthetic example.', price: { currency: 'EUR', amount_minor: 150000, kind: 'ceiling' }, units_total: 1,
    region: { country: 'DE', area: 'Augsburg' }, valid_until: LATER,
    profiles: { [LABELLED]: { colour: 'green' } },
    private_commitment: hashOf(privateSection),
  };
  const publish = message(hanna, 'listing.publish', listingBody, T0);
  const listingHash = contentHash(publish);
  const listingId = 'lst_' + listingHash.slice(7, 31);

  const docHash = 'sha256:' + createHash('sha256').update('SYNTHETIC structural concept rev A').digest('hex');
  const terms = {
    ...parties, title: 'Independent structural review, revision A', units: 1, currency: 'EUR', rail: RAIL_SIMULATED,
    obligations: [
      { id: 'statement', kind: 'deliver', debtor: 'provider', what: 'Signed review statement on the structural concept, revision A', due: { by: LATER }, review_days: 14 },
      { id: 'fee', kind: 'pay', debtor: 'customer', amount_minor: 120000, after: ['statement'], due: { within_days: 30 } },
    ],
    cancellation: { by: 'customer', until: '2027-01-22T09:00:00.000Z' },
    profiles: { [STATED]: { statement_obligation: 'statement', documents: [{ hash: docHash, title: 'Structural concept rev A' }] } },
    critical: [STATED],
  };
  const proposal = message(emre, 'proposal.submit', { listing_id: listingId, listing_hash: listingHash, seq: 1, supersedes: null, terms, valid_until: LATER }, T0);
  const proposalHash = contentHash(proposal);
  const threadId = 'thr_' + createHash('sha256').update(`${listingId}|${emre.did}`).digest('hex').slice(0, 24);

  const accept = message(agent, 'proposal.accept', { thread_id: threadId, proposal_hash: proposalHash, terms_hash: termsHash(terms) }, T0, mandate);
  const contractId = 'ctr_' + contentHash(accept).slice(7, 31);

  // seq and prev are the host's own bookkeeping and opaque to clients (spec §11); these are placeholders.
  const receipt = signObject({
    ompp: '0.1', object: 'receipt', node: node.did, message_id: accept.id, message_hash: contentHash(accept), message_type: 'proposal.accept', from: agent.did,
    principal: hanna.did, status: 'recorded',
    result: { contract_id: contractId, thread_id: threadId, terms_hash: termsHash(terms), revision: 1, status: 'active', listing_status: 'closed' },
    seq: 7, prev: 'sha256:' + '0'.repeat(64), received_at: T0,
  }, node);

  // The delivery that carries what the profile of the terms asks for.
  const delivery = message(emre, 'delivery.submit', {
    contract_id: contractId, obligation: 'statement', evidence: [{ kind: 'attestation', title: 'Review statement' }],
    profiles: { [STATED]: { statement: { documents: [docHash], finding: 'as-described', note: 'Synthetic statement for the test vectors.' } } },
  }, '2027-02-01T10:00:00.000Z');
  const deliveryHash = contentHash(delivery);

  // The customer neither accepts nor rejects. After the 14 review days of the terms the provider says so.
  const lapse = message(emre, 'delivery.lapse', { contract_id: contractId, delivery_hash: deliveryHash }, '2027-02-16T09:00:00.000Z');

  const fee = { currency: 'EUR', amount_minor: 120000 };
  const instruct = message(hanna, 'settlement.instruct', { contract_id: contractId, obligation: 'fee', amount: fee }, '2027-02-16T15:00:00.000Z');
  const instructionHash = contentHash(instruct);
  // What the host signs when the rail reports. The only rail of v0.1 moves no money, and the record says so.
  const settlement = signObject({
    ompp: '0.1', object: 'settlement', node: node.did, contract_id: contractId, obligation: 'fee', instruction: instructionHash, terms_hash: termsHash(terms),
    amount: fee, payer: hanna.did, payee: emre.did, rail: RAIL_SIMULATED, simulated: true, reference: 'sim_' + instructionHash.slice(7, 27),
    status: 'settled', at: instruct.created_at,
  }, node);

  const notice = message(agent, 'contract.notice', {
    contract_id: contractId, obligation: 'statement', delivery_hash: deliveryHash,
    text: 'The statement does not cover the bearing of the beam on the party wall. We ask for a supplement or a reduction of the fee.',
  }, '2027-02-20T11:00:00.000Z', mandate);

  // The parties agree a refund: the provider proposes the complete terms again, with one payment it owes itself.
  const refund = but(terms, (t) => {
    t.obligations.push({ id: 'refund', kind: 'pay', debtor: 'provider', amount_minor: 20000, what: 'Refund agreed after the notice of 20 February 2027' });
    t.amends = { contract_id: contractId, terms_hash: termsHash(terms) };
  });
  const amendment = message(emre, 'proposal.submit', { seq: 1, supersedes: null, terms: refund, valid_until: '2027-02-26T09:00:00.000Z' }, '2027-02-22T09:00:00.000Z');
  const amendmentHash = contentHash(amendment);
  const amendmentAccept = message(agent, 'proposal.accept', { thread_id: threadId, proposal_hash: amendmentHash, terms_hash: termsHash(refund) }, '2027-02-23T14:00:00.000Z', mandate);

  // The other ending: sent the day after the contract was formed, this would have ended it before any work.
  const cancel = message(hanna, 'contract.cancel', { contract_id: contractId, terms_hash: termsHash(terms), reason: 'The renovation is postponed.' }, '2027-01-16T08:00:00.000Z');

  // ── apart from the story: what a provider behind a rail signs, and what a host states about a mechanism ──
  // The same payment as it would be reported by a provider that pays out in another currency (spec §9.6):
  // 1,200.00 EUR charged, converted at 11/10, less a fee, paid out in USD. A made-up provider and made-up numbers.
  const psp = key('payment-provider');
  const paidOut = { num: 11, den: 10, fee: 1320 };
  const providerReceipt = signObject({
    ompp: '0.1', object: 'provider-receipt', provider: psp.did, rail: RAIL_MOCK_PSP, reference: 'mock_' + instructionHash.slice(7, 27), instruction: instructionHash, status: 'paid', simulated: true,
    charged: fee, payee: emre.did, payout: { country: 'US', asset: 'iso4217:USD', amount_minor: convert(fee.amount_minor, paidOut.num, paidOut.den) - paidOut.fee },
    fx: { num: paidOut.num, den: paidOut.den, source: 'made up for the test vectors', quoted_at: '2027-02-16T15:00:00.000Z' }, fees: [{ kind: 'transfer', amount_minor: paidOut.fee }], at: '2027-02-16T15:00:01.000Z',
  }, psp);
  // What a host states about a mechanism of a listing (spec §10.7): here the example mechanism, after its close. The
  // members a profile defines are that profile's; every result has the ones before them, and the host's signature.
  const otherBid = 'sha256:' + createHash('sha256').update('SYNTHETIC second proposal').digest('hex');
  const mechanismResult = signObject({
    ompp: '0.1', object: 'mechanism-result', node: node.did, profile: FIRST, listing_id: listingId, listing_hash: listingHash,
    closes_at: '2027-01-15T12:00:00.000Z', proposals: [{ proposal_hash: proposalHash, recorded_seq: 2 }, { proposal_hash: otherBid, recorded_seq: 3 }],
    first: proposalHash, as_of: '2027-01-15T12:30:00.000Z',
  }, node);

  // ── exact arithmetic (spec §9.6, and wherever a profile splits an amount): nothing is signed here, the numbers have to come out ──
  const allocation = [
    [10000, [1, 1, 1]], [100000, [9, 1]], [10, [3, 3, 3]], [101, [50, 30, 20]], [5, [1, 2, 4]], [1, [1, 1]], [0, [2, 5]], [7, [1]], [999999, [3, 7, 11, 13]],
    [9007199254740991, [1000000, 999999, 1]], [9007199254740991, [1, 1, 1, 1, 1, 1, 1]],
  ].map(([total, weights]) => ({ total, weights, parts: allocate(total, weights) }));
  const conversion = [[120000, 11, 10], [999, 17, 20], [1, 1, 3], [0, 5, 1], [100000, 90, 1], [33333, 8, 5], [9007199254740991, 1, 3], [4503599627370495, 2, 1]]
    .map(([amount_minor, num, den]) => ({ amount_minor, num, den, result: convert(amount_minor, num, den) }));

  const signed = [
    ['provider receipt for a payout in another currency, signed by the provider behind the rail', psp, providerReceipt, 'payee', hanna.did],
    ['mechanism result, signed by the node', node, mechanismResult, 'first', otherBid],
    ['mandate', hanna, mandate, 'scopes', ['read', 'settlement:instruct']],
    ['message listing.publish, signed by the principal', hanna, publish, 'aud', emre.did],
    ['message proposal.submit, signed by the provider', emre, proposal, 'id', 'm-vector-9999'],
    ['message proposal.accept, signed by an agent under mandate', agent, accept, 'on_behalf_of', emre.did],
    ['receipt, signed by the node', node, receipt, 'status', 'rejected'],
    ['message delivery.submit naming its obligation, signed by the provider', emre, delivery, 'from', agent.did],
    ['message delivery.lapse, signed by the provider', emre, lapse, 'created_at', T0],
    ['message settlement.instruct naming its obligation, signed by the customer', hanna, instruct, 'body', { ...instruct.body, amount: { currency: 'EUR', amount_minor: 1 } }],
    ['settlement record for one pay obligation, signed by the node', node, settlement, 'simulated', false],
    ['message contract.notice, signed by an agent under mandate', agent, notice, 'type', 'contract.cancel'],
    ['message proposal.submit for an amendment, signed by the provider', emre, amendment, 'object', 'receipt'],
    ['message proposal.accept of the amendment, signed by an agent under mandate', agent, amendmentAccept, 'ompp', '0.2'],
    ['message contract.cancel citing the terms hash, signed by the customer', hanna, cancel, 'expires_at', LATER],
  ].map(([name, k, object, tamper_member, tamper_value]) => ({
    name, seed_hex: k.seed.toString('hex'), signer: k.did, object, signing_input: canonicalize(unsigned(object)), content_hash: contentHash(object), tamper_member, tamper_value,
  }));

  const derived = {
    note: 'Identifiers and hashes that follow from the signed objects (spec Appendix A, §9.6).',
    listing_id: listingId, listing_hash: listingHash, thread_id: threadId, proposal_hash: proposalHash, terms_hash: termsHash(terms),
    mandate_id: contentHash(mandate), contract_id: contractId,
    delivery_hash: deliveryHash, instruction_hash: instructionHash, amendment_proposal_hash: amendmentHash, amendment_terms_hash: termsHash(refund),
  };

  const vectors = {
    note: 'OMPP 0.1 test vectors. Deterministic: seed = SHA-256("ompp-0.1-test-vector:" + name). All persons and documents are synthetic, and no money moves: every rail in them is simulated. '
      + 'The signed objects tell one story, in the order in which it happens: the customer\'s mandate for an agent, a request, an offer, its acceptance by the agent and the host\'s receipt for it, '
      + 'the review statement, its acceptance by lapse, the payment and the host\'s settlement record, a notice by the agent, and a refund agreed by amendment. The last one, contract.cancel, is the other ending: '
      + 'recorded the day after the acceptance, it ends the contract before any of the rest. The first two signed objects stand apart from the story: what a made-up payment provider would sign about that payment, and what the host would state about a listing awarded by the example mechanism `first-recorded`. Generated by scripts/make-vectors.js; do not edit by hand.',
    canonical, keys, signed, derived,
    allocation: { note: 'An amount split by weights: whole units by weight, the rest one unit each to the largest remainders, the earlier part first among equals.', cases: allocation },
    conversion: { note: 'An amount converted at a rate of two integers and rounded down: floor(amount_minor × num / den) (spec §9.6).', cases: conversion },
  };
  return {
    vectors, node, hanna, emre, plain, staged, moved, mandate, listingBody, publish, listingId, docHash, terms, proposal, proposalHash, threadId, accept, receipt,
    contractId, delivery, deliveryHash, lapse, instruct, settlement, notice, amendment, cancel, providerReceipt, mechanismResult, psp,
  };
}

// ── schema corpus ──
function buildCorpus({ node, hanna, emre, plain, staged, moved, mandate, listingBody, publish, listingId, docHash, terms, proposal, proposalHash, threadId, accept, receipt,
  contractId, delivery, deliveryHash, lapse, instruct, settlement, notice, amendment, cancel, providerReceipt, mechanismResult, psp }) {
  const S = schemaId;
  const B = bodyRef;
  const hash = docHash;
  const otherContract = moved.amends.contract_id; // the contract of the terms called `plain`
  const stored = (text) => ({ hash: 'sha256:' + createHash('sha256').update(text).digest('hex'), media_type: 'text/plain', size: Buffer.byteLength(text), stored: true });

  const cases = [];
  const add = (valid) => (name, schema, doc) => {
    if (cases.some((c) => c.name === name)) throw new Error(`schema corpus: two cases are called "${name}"`);
    cases.push({ name, schema, valid, doc });
  };
  const good = add(true);
  const refused = add(false);
  // What a schema must refuse is a document it accepts, with one edit. Starting from a valid case of the
  // same schema keeps every refusal down to one cause, so that no rule hides behind another.
  const bad = (name, schema, was, edit) => {
    if (!cases.some((c) => c.valid && c.schema === schema && c.doc === was)) throw new Error(`schema corpus: "${name}" does not start from a valid case of its schema`);
    refused(name, schema, but(was, edit));
  };

  const origin = 'https://node.example';
  const descriptor = signObject({
    ompp: '0.1', object: 'node', node: node.did, name: 'Example marketplace', description: 'Synthetic node descriptor.', url: origin, versions: ['0.1'],
    endpoints: { messages: origin + '/ompp/v0/messages', query: origin + '/ompp/v0/query', listings: origin + '/ompp/v0/listings', feed: origin + '/ompp/v0/feed', schemas: origin + '/ompp/v0/schemas' },
    profiles: [LABELLED, STATED], rails: [RAIL_SIMULATED],
    policies: { registration: 'open', relay: 'registered', max_ttl_seconds: 604800, max_blob_bytes: 1000000, max_proposal_validity_seconds: 7776000, max_notices_per_contract: 50, max_proposals_per_chain: 100 },
    software: { name: 'ompp-reference-node', version: '0.1.0' }, issued_at: T0,
  }, node);
  const accepted = { contract_id: contractId, delivery_hash: deliveryHash };
  const rejected = { ...accepted, reason: 'page 2 is missing' };
  const query = { q: 'contract.get', params: { contract_id: contractId } };
  const manifest = { id: STATED, name: 'stated', version: '0.1', title: 'Example manifest', kind: 'domain', status: 'example', parts: ['terms', 'delivery'], rules: [{ id: 'R2', on: 'delivery.submit', error: 'schema_invalid', summary: 'The delivery for the statement obligation carries the statement.' }] };
  const claim = { title: 'Engineer (synthetic persona)', jurisdiction: 'XX', register: 'SYNTHETIC register', registration_id: 'SYN-0', verification: 'self-asserted' };
  const statedTerms = terms.profiles[STATED];
  const statedDelivery = { statement: { documents: [hash], finding: 'not-as-described', note: 'Synthetic.' } };
  const label = { colour: 'green', weight_g: 250 };
  const wrapped = { gift_wrapped: true };
  const blob = { hash, size: 34, media_type: 'text/plain', title: 'Plan' };

  const E = S('envelope');
  const M = S('mandate');
  const R = S('settlement');
  const N = S('node');
  const T = S('terms');
  const CLAIM = `${S('common')}#/$defs/credential_claim`;
  const part = (profile, name) => `${profile}#/$defs/${name}`;

  // One valid example per schema. From each, the loop below derives what the schema must
  // refuse by its own `required` and `additionalProperties`.
  const examples = [
    ['envelope', E, publish],
    ['envelope with mandate', E, accept],
    ['mandate', M, mandate],
    ['receipt', S('receipt'), receipt],
    ['settlement record', R, settlement],
    ['node descriptor', N, descriptor],
    ['terms', T, terms],
    ['participant.register', B('participant.register'), { display_name: 'Hanna (synthetic)', kind: 'person' }],
    ['listing.publish', B('listing.publish'), listingBody],
    ['listing.private', B('listing.private'), { salt: 'c2FsdC1mb3ItdGVzdC12ZWN0b3I', details: 'private', documents: [{ hash, title: 'Plan', media_type: 'application/pdf', size: 1024 }] }],
    ['listing.withdraw', B('listing.withdraw'), { listing_id: listingId }],
    ['blob.put', B('blob.put'), blob],
    ['access.request', B('access.request'), { listing_id: listingId, note: 'to prepare an offer' }],
    ['access.grant', B('access.grant'), { listing_id: listingId, grantee: emre.did }],
    ['access.revoke', B('access.revoke'), { listing_id: listingId, grantee: emre.did }],
    ['proposal.submit', B('proposal.submit'), proposal.body],
    ['proposal.withdraw', B('proposal.withdraw'), { thread_id: threadId, proposal_hash: proposalHash }],
    ['proposal.decline', B('proposal.decline'), { thread_id: threadId, proposal_hash: proposalHash, reason: 'too late' }],
    ['proposal.accept', B('proposal.accept'), accept.body],
    ['contract.cancel', B('contract.cancel'), cancel.body],
    ['contract.notice', B('contract.notice'), notice.body],
    ['inquiry.send', B('inquiry.send'), { recipient: emre.did, text: 'Would you have time for this in March?', listing: { host: node.did, listing_id: listingId, url: 'https://market.example.org' }, about: { scope: 'Shared job 7', artifact: 'Floor plan', revision: 'C', hash: contentHash(mandate) } }],
    ['delivery.submit', B('delivery.submit'), delivery.body],
    ['delivery.accept', B('delivery.accept'), accepted],
    ['delivery.reject', B('delivery.reject'), rejected],
    ['delivery.lapse', B('delivery.lapse'), lapse.body],
    ['settlement.instruct', B('settlement.instruct'), instruct.body],
    ['mandate.revoke', B('mandate.revoke'), { mandate_id: contentHash(mandate) }],
    ['query', B('query'), query],
    ['profile manifest', S('profile-manifest'), manifest],
    ['credential claim', CLAIM, claim],
    ['example profile stated: terms', part(STATED, 'terms'), statedTerms],
    ['example profile stated: delivery', part(STATED, 'delivery'), statedDelivery],
    ['example profile labelled: listing', part(LABELLED, 'listing'), label],
    ['example profile labelled: terms', part(LABELLED, 'terms'), wrapped],
  ];
  const reg = loadAll([EXAMPLE_PROFILES], ruleSet([omppRules])).registry;
  const resolveTop = (ref) => {
    const [id, ptr] = ref.split('#');
    let s = reg.byId.get(id);
    for (const step of (ptr ?? '').split('/').slice(1)) s = s[step];
    return s;
  };
  for (const [name, schema, doc] of examples) {
    good(`${name}: valid example`, schema, doc);
    const top = resolveTop(schema);
    for (const member of top.required ?? []) bad(`${name}: without required "${member}"`, schema, doc, (d) => delete d[member]);
    if (top.additionalProperties === false) bad(`${name}: with an unknown member`, schema, doc, (d) => { d.unknown_member = 1; });
    refused(`${name}: an array instead of an object`, schema, [doc]);
  }

  bad('envelope: wrong version', E, publish, (e) => { e.ompp = '0.2'; });
  bad('envelope: wrong object kind', E, publish, (e) => { e.object = 'mandate'; });
  bad('envelope: from is not a did:key', E, publish, (e) => { e.from = 'did:web:example.com'; });
  bad('envelope: time without Z', E, publish, (e) => { e.created_at = '2027-01-15T09:00:00+01:00'; });
  bad('envelope: signature too short', E, publish, (e) => { e.sig.value = 'abc'; });
  bad('envelope: signature algorithm none', E, publish, (e) => { e.sig.alg = 'none'; });

  // ── mandate: the scopes of spec §5.4 and the limits of §6.1 ──
  const resign = (object, edit, k) => signObject(but(unsigned(object), edit), k);
  good('mandate: valid, every scope', M, resign(mandate, (m) => {
    m.scopes = ['read', 'inquiry:write', 'listing:write', 'access:request', 'access:grant', 'proposal:write', 'proposal:accept', 'contract:amend', 'contract:cancel', 'contract:notice', 'delivery:submit', 'delivery:review', 'settlement:instruct'];
  }, hanna));
  good('mandate: valid, limits without "max_unsecured_minor"', M, resign(mandate, (m) => delete m.limits.max_unsecured_minor, hanna));
  good('mandate: valid, scopes only: an agent that commits no money', M, resign(mandate, (m) => {
    delete m.limits;
    delete m.constraints;
  }, hanna));
  bad('mandate: unknown scope', M, mandate, (m) => { m.scopes.push('everything'); });
  bad('mandate: empty scopes', M, mandate, (m) => { m.scopes = []; });
  bad('mandate: duplicate scope', M, mandate, (m) => { m.scopes.push('read'); });
  bad('mandate: negative limit', M, mandate, (m) => { m.limits.max_total_minor = -1; });
  bad('mandate: negative "max_unsecured_minor"', M, mandate, (m) => { m.limits.max_unsecured_minor = -1; });
  bad('mandate: fractional "max_unsecured_minor"', M, mandate, (m) => { m.limits.max_unsecured_minor = 300.5; });
  for (const member of ['currency', 'max_per_contract_minor', 'max_total_minor']) bad(`mandate: limits without "${member}"`, M, mandate, (m) => delete m.limits[member]);
  bad('mandate: limits with an unknown member', M, mandate, (m) => { m.limits.max_prepaid_minor = 30000; });

  // ── settlement record: one per pay obligation, naming the instruction it executes (spec §9.6) ──
  good('settlement record: valid, the rail reported a failure', R, resign(settlement, (s) => { s.status = 'failed'; }, node));
  bad('settlement record: an obligation id that breaks the pattern', R, settlement, (s) => { s.obligation = 'Fee'; });
  bad('settlement record: instruction is a message id, not a hash', R, settlement, (s) => { s.instruction = instruct.id; });
  bad('settlement record: a status other than settled or failed', R, settlement, (s) => { s.status = 'pending'; });
  bad('settlement record: "simulated" as a word', R, settlement, (s) => { s.simulated = 'yes'; });
  bad('settlement record: amount as a bare number', R, settlement, (s) => { s.amount = 120000; });
  bad('settlement record: wrong object kind', R, settlement, (s) => { s.object = 'receipt'; });

  // ── node descriptor: the limits a host states about itself (spec §14.1) ──
  bad('node descriptor: negative "max_notices_per_contract"', N, descriptor, (d) => { d.policies.max_notices_per_contract = -1; });
  bad('node descriptor: fractional "max_notices_per_contract"', N, descriptor, (d) => { d.policies.max_notices_per_contract = 20.5; });
  bad('node descriptor: "max_notices_per_contract" as a string', N, descriptor, (d) => { d.policies.max_notices_per_contract = '50'; });
  bad('node descriptor: negative "max_proposals_per_chain"', N, descriptor, (d) => { d.policies.max_proposals_per_chain = -1; });
  bad('node descriptor: negative "max_proposal_validity_seconds"', N, descriptor, (d) => { d.policies.max_proposal_validity_seconds = -1; });
  for (const member of ['registration', 'relay', 'max_ttl_seconds', 'max_blob_bytes']) bad(`node descriptor: policies without "${member}"`, N, descriptor, (d) => delete d.policies[member]);
  bad('node descriptor: unknown registration policy', N, descriptor, (d) => { d.policies.registration = 'invite'; });
  bad('node descriptor: no version', N, descriptor, (d) => { d.versions = []; });
  bad('node descriptor: wrong object kind', N, descriptor, (d) => { d.object = 'receipt'; });

  // ── terms (spec §8.4, §8.5, §9.7, §9.8) ──
  good('terms: valid, one delivery and one payment after it', T, plain);
  good('terms: valid, instalments, a retention and a ceiling', T, staged);
  good('terms: valid, prepayment: the payment first, the delivery after it', T, but(plain, (t) => {
    t.obligations = [{ id: 'payment', kind: 'pay', debtor: 'customer', amount_minor: 157500 }, { id: 'work', kind: 'deliver', debtor: 'provider', what: 'Structural concept', after: ['payment'] }];
  }));
  const capped = but(plain, (t) => {
    t.title = 'Site supervision by the hour';
    t.obligations = [{ id: 'hours', kind: 'deliver', debtor: 'provider', what: 'Site supervision, by the hour' }, { id: 'fee-cap', kind: 'pay', debtor: 'customer', up_to_minor: 240000, what: 'fee, at most' }];
  });
  good('terms: valid, a ceiling ("up_to_minor") in place of an amount', T, capped);
  good('terms: valid, a deposit that comes back: the customer owes a delivery, the provider a payment', T, but(plain, (t) => {
    t.title = 'Scaffold for four weeks';
    t.obligations = [
      { id: 'deposit', kind: 'pay', debtor: 'customer', amount_minor: 50000, what: 'deposit' },
      { id: 'scaffold', kind: 'deliver', debtor: 'provider', what: 'Scaffold, standing for four weeks', after: ['deposit'] },
      { id: 'return', kind: 'deliver', debtor: 'customer', what: 'Scaffold handed back complete', after: ['scaffold'] },
      { id: 'deposit-back', kind: 'pay', debtor: 'provider', amount_minor: 50000, what: 'deposit returned', after: ['return'] },
    ];
  }));
  good('terms: valid, obligation ids at the limits of the pattern', T, but(plain, (t) => {
    t.obligations = [
      { id: '0', kind: 'deliver', debtor: 'provider', what: 'Structural concept' },
      { id: 'part_2-b', kind: 'pay', debtor: 'customer', amount_minor: 57500, after: ['0'] },
      { id: 'a'.repeat(32), kind: 'pay', debtor: 'customer', amount_minor: 100000, after: ['0'] },
    ];
  }));
  const smallest = but(plain, (t) => {
    Object.assign(ob(t, 'work'), { due: { within_days: 0 }, review_days: 0 });
    ob(t, 'payment').amount_minor = 1;
  });
  const largest = but(plain, (t) => {
    Object.assign(ob(t, 'work'), { due: { within_days: 36500 }, review_days: 3650 });
    ob(t, 'payment').amount_minor = 9007199254740991;
  });
  good('terms: valid, the smallest amount and the shortest periods the schema allows', T, smallest);
  good('terms: valid, the largest amount and the longest periods the schema allows', T, largest);
  const lots = but(plain, (t) => {
    t.title = 'Supply in lots';
    t.obligations = Array.from({ length: 200 }, (_, i) => ({ id: `lot-${i + 1}`, kind: 'deliver', debtor: 'provider', what: `Lot ${i + 1}` }));
  });
  good('terms: valid, 200 obligations', T, lots);
  bad('terms: more than 200 obligations', T, lots, (t) => { t.obligations.push({ id: 'lot-201', kind: 'deliver', debtor: 'provider', what: 'Lot 201' }); });

  // The one case that is not a single edit: terms as they were before obligations. Kept on purpose, the schema must refuse them.
  refused('terms: the shape before obligations ("price", "payment", "delivery")', T, {
    provider: emre.did, customer: hanna.did, title: plain.title, units: 1, price: { currency: 'EUR', amount_minor: 157500 },
    payment: { rail: RAIL_SIMULATED, trigger: 'on-delivery-acceptance' }, delivery: { due_by: LATER, method: 'digital' },
  });
  bad('terms: a "price" next to the obligations', T, plain, (t) => { t.price = { currency: 'EUR', amount_minor: 157500 }; });
  bad('terms: lower-case currency', T, plain, (t) => { t.currency = 'eur'; });
  bad('terms: rail without a scheme', T, plain, (t) => { t.rail = 'simulated'; });
  bad('terms: empty title', T, plain, (t) => { t.title = ''; });
  bad('terms: fractional units', T, plain, (t) => { t.units = 1.5; });
  bad('terms: obligations as an object keyed by id', T, plain, (t) => { t.obligations = Object.fromEntries(t.obligations.map(({ id, ...rest }) => [id, rest])); });
  bad('terms: profile key is not a URI', T, terms, (t) => { t.profiles.stated = {}; });

  const either = but(plain, (t) => { t.cancellation = { by: 'either', until: '2027-01-29T00:00:00.000Z' }; });
  good('terms: valid, either party may cancel until a date', T, either);
  good('terms: valid, only the provider may cancel', T, but(plain, (t) => { t.cancellation = { by: 'provider' }; }));
  bad('terms: cancellation by someone who is not a party', T, plain, (t) => { t.cancellation.by = 'host'; });
  bad('terms: cancellation without "by"', T, plain, (t) => delete t.cancellation.by);
  bad('terms: cancellation as a word instead of an object', T, plain, (t) => { t.cancellation = 'none'; });
  bad('terms: cancellation "until" a date without a time', T, either, (t) => { t.cancellation.until = '2027-01-29'; });
  bad('terms: cancellation with an unknown member', T, plain, (t) => { t.cancellation.notice_days = 7; });

  for (const [what, was, id] of [['deliver obligation', plain, 'work'], ['pay obligation', plain, 'payment'], ['ceiling', capped, 'fee-cap']]) {
    for (const member of ['id', 'kind', 'debtor']) bad(`terms: a ${what} without "${member}"`, T, was, (t) => delete ob(t, id)[member]);
  }
  bad('terms: an obligation id with an upper-case letter', T, plain, (t) => { ob(t, 'payment').id = 'Payment'; });
  bad('terms: an obligation id that starts with a hyphen', T, plain, (t) => { ob(t, 'payment').id = '-payment'; });
  bad('terms: an obligation id with a space', T, plain, (t) => { ob(t, 'payment').id = 'final payment'; });
  bad('terms: an obligation id of 33 characters', T, plain, (t) => { ob(t, 'payment').id = 'a'.repeat(33); });
  bad('terms: an empty obligation id', T, plain, (t) => { ob(t, 'payment').id = ''; });
  bad('terms: a number as obligation id', T, plain, (t) => { ob(t, 'payment').id = 2; });
  bad('terms: an obligation of an unknown kind', T, plain, (t) => { ob(t, 'payment').kind = 'refund'; });
  bad('terms: an obligation whose debtor is not a party', T, plain, (t) => { ob(t, 'payment').debtor = 'host'; });
  bad('terms: a DID as debtor instead of "provider" or "customer"', T, plain, (t) => { ob(t, 'payment').debtor = t.customer; });
  bad('terms: an obligation with a member the schema does not know', T, plain, (t) => { ob(t, 'work').method = 'digital'; });
  bad('terms: an obligation given as its id', T, plain, (t) => { t.obligations[1] = 'payment'; });

  bad('terms: a deliver obligation without "what"', T, plain, (t) => delete ob(t, 'work').what);
  bad('terms: a deliver obligation with empty "what"', T, plain, (t) => { ob(t, 'work').what = ''; });
  bad('terms: "what" longer than 1000 characters', T, plain, (t) => { ob(t, 'work').what = 'x'.repeat(1001); });
  bad('terms: a deliver obligation with an amount', T, plain, (t) => { ob(t, 'work').amount_minor = 157500; });
  bad('terms: a pay obligation with neither "amount_minor" nor "up_to_minor"', T, plain, (t) => delete ob(t, 'payment').amount_minor);
  bad('terms: a pay obligation with both "amount_minor" and "up_to_minor"', T, plain, (t) => { ob(t, 'payment').up_to_minor = 200000; });
  bad('terms: an amount of 0', T, smallest, (t) => { ob(t, 'payment').amount_minor = 0; });
  bad('terms: a ceiling of 0', T, capped, (t) => { ob(t, 'fee-cap').up_to_minor = 0; });
  bad('terms: a negative amount', T, plain, (t) => { ob(t, 'payment').amount_minor = -157500; });
  bad('terms: a fractional amount', T, plain, (t) => { ob(t, 'payment').amount_minor = 1575.5; });
  bad('terms: an amount as a string', T, plain, (t) => { ob(t, 'payment').amount_minor = '157500'; });
  bad('terms: an amount above 2^53 - 1', T, largest, (t) => { ob(t, 'payment').amount_minor = 9007199254740992; });
  bad('terms: a payment with its own currency', T, plain, (t) => { ob(t, 'payment').currency = 'EUR'; });
  bad('terms: "review_days" on a payment', T, plain, (t) => { ob(t, 'payment').review_days = 14; });
  bad('terms: negative "review_days"', T, smallest, (t) => { ob(t, 'work').review_days = -1; });
  bad('terms: fractional "review_days"', T, smallest, (t) => { ob(t, 'work').review_days = 0.5; });
  bad('terms: "review_days" above 3650', T, largest, (t) => { ob(t, 'work').review_days = 3651; });

  bad('terms: "after" empty', T, plain, (t) => { ob(t, 'payment').after = []; });
  bad('terms: "after" names an obligation twice', T, plain, (t) => { ob(t, 'payment').after.push('work'); });
  bad('terms: "after" as one id instead of a list', T, plain, (t) => { ob(t, 'payment').after = 'work'; });
  bad('terms: "after" holds an id that breaks the pattern', T, plain, (t) => { ob(t, 'payment').after = ['Work']; });

  bad('terms: "due" with both "by" and "within_days"', T, staged, (t) => { ob(t, 'progress').due.by = LATER; });
  bad('terms: "due" with neither "by" nor "within_days"', T, staged, (t) => delete ob(t, 'progress').due.within_days);
  bad('terms: "due" as a time instead of an object', T, staged, (t) => { ob(t, 'shell').due = LATER; });
  bad('terms: "due.by" a date without a time', T, staged, (t) => { ob(t, 'shell').due.by = '2027-03-01'; });
  bad('terms: "due" with an unknown member', T, staged, (t) => { ob(t, 'progress').due.counted_from = 'acceptance'; });
  bad('terms: negative "due.within_days"', T, smallest, (t) => { ob(t, 'work').due.within_days = -1; });
  bad('terms: fractional "due.within_days"', T, smallest, (t) => { ob(t, 'work').due.within_days = 0.5; });
  bad('terms: "due.within_days" above 36500', T, largest, (t) => { ob(t, 'work').due.within_days = 36501; });

  // Amendments: `amends` names the contract and the terms it replaces. A new contract needs a unit and
  // an obligation, an amendment needs neither: that is how an agreed ending frees the listing.
  const ending = but(plain, (t) => {
    t.units = 0;
    t.obligations = [];
    t.amends = moved.amends;
  });
  const accepting = but(moved, (t) => { t.amends.accept_deliveries = [deliveryHash]; });
  good('terms: valid, an amendment: a new date, and "amends"', T, moved);
  good('terms: valid, an amendment that leaves no obligation and holds no unit', T, ending);
  good('terms: valid, an amendment that accepts a delivery', T, accepting);
  bad('terms: negative units', T, ending, (t) => { t.units = -1; });
  bad('terms: "amends" without "contract_id"', T, moved, (t) => delete t.amends.contract_id);
  bad('terms: "amends" without "terms_hash"', T, moved, (t) => delete t.amends.terms_hash);
  bad('terms: "amends" as a contract id instead of an object', T, moved, (t) => { t.amends = t.amends.contract_id; });
  bad('terms: "amends" with an unknown member', T, moved, (t) => { t.amends.revision = 1; });
  bad('terms: "amends.terms_hash" is not a hash', T, moved, (t) => { t.amends.terms_hash = 'current'; });
  bad('terms: "accept_deliveries" empty', T, accepting, (t) => { t.amends.accept_deliveries = []; });
  bad('terms: "accept_deliveries" names a delivery twice', T, accepting, (t) => { t.amends.accept_deliveries.push(deliveryHash); });
  bad('terms: "accept_deliveries" holds something that is not a hash', T, accepting, (t) => { t.amends.accept_deliveries = ['latest']; });

  // ── message bodies ──
  bad('listing.publish: side', B('listing.publish'), listingBody, (b) => { b.side = 'swap'; });
  bad('listing.publish: visibility other than public or addressed', B('listing.publish'), listingBody, (b) => { b.visibility = 'secret'; });
  good('listing.publish: valid, addressed to named parties', B('listing.publish'), { ...listingBody, visibility: 'addressed' });
  bad('listing.publish: category with spaces', B('listing.publish'), listingBody, (b) => { b.category = 'Professional Review'; });
  bad('listing.publish: revision 0', B('listing.publish'), listingBody, (b) => { b.revision = 0; });
  // Inside the brackets of the media type pattern "$" is a dollar sign, one of the signs a media type may hold, and no anchor.
  good('blob.put: valid, a media type with every sign the pattern allows', B('blob.put'), { ...blob, media_type: 'application/vnd.example!#$&^_.+-v1' });
  bad('blob.put: a media type without a subtype', B('blob.put'), blob, (b) => { b.media_type = 'text'; });

  // A proposal for a new contract names its listing; an amendment names its contract inside the terms.
  // That the two are not mixed is a rule of the host (spec §8.2), which this schema does not express.
  const P = B('proposal.submit');
  good('proposal.submit: valid, an amendment: the contract is named in "terms.amends", no listing and no thread', P, amendment.body);
  good('proposal.submit: valid, the listing owner counters in the thread', P, but(proposal.body, (b) => {
    Object.assign(b, { thread_id: threadId, seq: 2, supersedes: proposalHash });
    ob(b.terms, 'fee').amount_minor = 110000;
  }));
  bad('proposal.submit: supersedes is not a hash', P, proposal.body, (b) => { b.supersedes = 'latest'; });
  bad('proposal.submit: seq 0', P, proposal.body, (b) => { b.seq = 0; });
  bad('proposal.submit: valid_until a date without a time', P, proposal.body, (b) => { b.valid_until = '2027-03-01'; });
  bad('proposal.submit: terms without "obligations"', P, proposal.body, (b) => delete b.terms.obligations);
  bad('proposal.submit: terms without "cancellation"', P, proposal.body, (b) => delete b.terms.cancellation);
  bad('proposal.submit: terms with a "price"', P, proposal.body, (b) => { b.terms.price = { currency: 'EUR', amount_minor: 120000 }; });
  bad('proposal.submit: an amendment whose "amends" lacks the terms hash', P, amendment.body, (b) => delete b.terms.amends.terms_hash);
  bad('proposal.accept: hash in upper case', B('proposal.accept'), accept.body, (b) => { b.terms_hash = b.terms_hash.toUpperCase(); });

  bad('contract.cancel: terms_hash is not a hash', B('contract.cancel'), cancel.body, (b) => { b.terms_hash = 'current'; });
  bad('contract.cancel: empty reason', B('contract.cancel'), cancel.body, (b) => { b.reason = ''; });

  const K = B('contract.notice');
  const bare = { contract_id: otherContract, text: 'The survey of the wall is a week late; the concept will follow a week later than agreed.' };
  const documented = { ...notice.body, evidence: [{ kind: 'photo', title: 'Bearing at the party wall', ...stored('SYNTHETIC photo of the bearing') }] };
  const longest = { ...bare, text: 'x'.repeat(2000) };
  good('contract.notice: valid, only the contract and the text', K, bare);
  good('contract.notice: valid, with every optional member', K, documented);
  good('contract.notice: valid, a text of 2000 characters', K, longest);
  bad('contract.notice: a text of 2001 characters', K, longest, (b) => { b.text += 'x'; });
  bad('contract.notice: empty text', K, bare, (b) => { b.text = ''; });
  bad('contract.notice: with a "kind": a notice is a statement and has none', K, bare, (b) => { b.kind = 'dispute'; });
  bad('contract.notice: an obligation id that breaks the pattern', K, notice.body, (b) => { b.obligation = 'Statement'; });
  bad('contract.notice: delivery_hash is not a hash', K, notice.body, (b) => { b.delivery_hash = 'latest'; });
  bad('contract.notice: evidence empty', K, documented, (b) => { b.evidence = []; });
  bad('contract.notice: unknown evidence kind', K, documented, (b) => { b.evidence[0].kind = 'stamp'; });

  const D = B('delivery.submit');
  good('delivery.submit: valid, an ordinary delivery with a stored document and a statement', D, {
    contract_id: otherContract, obligation: 'work', evidence: [{ kind: 'document', title: 'Structural concept rev A', ...stored('SYNTHETIC structural concept rev A') }], statement: 'Delivered as agreed.',
  });
  bad('delivery.submit: an obligation id that breaks the pattern', D, delivery.body, (b) => { b.obligation = 'Statement'; });
  bad('delivery.submit: a list of obligations', D, delivery.body, (b) => { b.obligation = [b.obligation]; });
  bad('delivery.submit: no evidence', D, delivery.body, (b) => { b.evidence = []; });
  bad('delivery.submit: unknown evidence kind', D, delivery.body, (b) => { b.evidence[0].kind = 'stamp'; });

  const A = B('delivery.accept');
  const noted = { ...accepted, note: 'Accepted; the page numbers are to be corrected.' };
  good('delivery.accept: valid, with a note', A, noted);
  bad('delivery.accept: empty note', A, noted, (b) => { b.note = ''; });
  bad('delivery.accept: a note of 2001 characters', A, noted, (b) => { b.note = 'x'.repeat(2001); });
  bad('delivery.reject: empty reason', B('delivery.reject'), rejected, (b) => { b.reason = ''; });
  bad('delivery.lapse: delivery_hash is not a hash', B('delivery.lapse'), lapse.body, (b) => { b.delivery_hash = 'latest'; });

  const I = B('settlement.instruct');
  bad('settlement.instruct: an obligation id that breaks the pattern', I, instruct.body, (b) => { b.obligation = 'Fee'; });
  bad('settlement.instruct: amount without currency', I, instruct.body, (b) => delete b.amount.currency);
  bad('settlement.instruct: fractional amount', I, instruct.body, (b) => { b.amount.amount_minor = 1200.5; });
  bad('settlement.instruct: amount as a bare number', I, instruct.body, (b) => { b.amount = 120000; });
  bad('query: unknown query', B('query'), query, (b) => { b.q = 'everything.dump'; });

  // ── profiles ──
  bad('example profile stated: no document', part(STATED, 'terms'), statedTerms, (p) => { p.documents = []; });
  bad('example profile stated: statement_obligation is not an obligation id', part(STATED, 'terms'), statedTerms, (p) => { p.statement_obligation = 'Statement'; });
  bad('example profile stated: unknown finding', part(STATED, 'delivery'), statedDelivery, (p) => { p.statement.finding = 'approved-and-stamped'; });
  bad('example profile labelled: a member the vocabulary does not define', part(LABELLED, 'terms'), wrapped, (p) => { p.ribbon = 'red'; });
  bad('profile manifest: unknown kind', S('profile-manifest'), manifest, (m) => { m.kind = 'national'; });
  bad('profile manifest: rule on a message profiles cannot govern', S('profile-manifest'), manifest, (m) => { m.rules[0].on = 'contract.cancel'; });
  bad('credential claim: verification other than self-asserted', CLAIM, claim, (c) => { c.verification = 'verified'; });
  bad('example profile labelled: a fractional weight', part(LABELLED, 'listing'), label, (g) => { g.weight_g = 1.5; });

  // ── payout: where and in what a party is paid out, what a rail can do, what a provider reports (spec §9.6) ──
  const US = { country: 'US', asset: 'iso4217:USD' };
  const paidAbroad = { ...plain, rail: RAIL_MOCK_PSP, payout: { provider: US } };
  good('terms: valid, the provider is paid out in another country and currency', T, paidAbroad);
  good('terms: valid, a payout for each party, one in an asset named by CAIP-19', T, { ...paidAbroad, payout: { provider: { country: 'CH', asset: 'eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' }, customer: { country: 'DE', asset: 'iso4217:EUR' } } });
  bad('terms: payout in a bare currency code', T, paidAbroad, (t) => { t.payout.provider.asset = 'USD'; });
  bad('terms: payout in an asset that has no name', T, paidAbroad, (t) => { t.payout.provider.asset = 'platform-token'; });
  bad('terms: payout country of three letters', T, paidAbroad, (t) => { t.payout.provider.country = 'USA'; });
  bad('terms: payout without a country', T, paidAbroad, (t) => delete t.payout.provider.country);
  bad('terms: payout for somebody who is not a party', T, paidAbroad, (t) => { t.payout.reviewer = US; });
  bad('terms: a line feed after the asset of a payout', T, paidAbroad, (t) => { t.payout.provider.asset += '\n'; });
  const able = resign(descriptor, (d) => {
    d.rails.push(RAIL_MOCK_PSP);
    d.rail_capabilities = [{ rail: RAIL_MOCK_PSP, simulated: true, operator_country: 'DE', provider: psp.did, denominations: ['EUR', 'USD'], corridors: [{ country: 'DE', assets: ['iso4217:EUR'] }, { country: 'US', assets: ['iso4217:USD'] }] }];
  }, node);
  good('node descriptor: valid, with what a rail can charge and pay out', S('node'), able);
  bad('node descriptor: a rail capability without the provider key', S('node'), able, (d) => delete d.rail_capabilities[0].provider);
  bad('node descriptor: a corridor without assets', S('node'), able, (d) => { d.rail_capabilities[0].corridors[0].assets = []; });
  bad('node descriptor: a denomination that is no currency code', S('node'), able, (d) => { d.rail_capabilities[0].denominations = ['euro']; });
  const PR = S('provider-receipt');
  good('provider receipt: valid, paid out in another currency', PR, providerReceipt);
  good('provider receipt: valid, a payment the provider says failed', PR, resign(providerReceipt, (r) => { r.status = 'failed'; delete r.payout; delete r.fx; r.fees = []; r.reason = 'no rate'; }, psp));
  bad('provider receipt: a rate as a decimal number', PR, providerReceipt, (r) => { r.fx = { ...r.fx, num: 1.1, den: 1 }; });
  bad('provider receipt: a rate of zero', PR, providerReceipt, (r) => { r.fx.den = 0; });
  bad('provider receipt: no word on whether it is simulated', PR, providerReceipt, (r) => delete r.simulated);
  bad('provider receipt: a status other than paid or failed', PR, providerReceipt, (r) => { r.status = 'pending'; });
  bad('provider receipt: a negative fee', PR, providerReceipt, (r) => { r.fees[0].amount_minor = -1; });
  bad('provider receipt: a fractional payout', PR, providerReceipt, (r) => { r.payout.amount_minor += 0.5; });
  const paidRecord = resign(settlement, (s) => { s.rail = RAIL_MOCK_PSP; s.reference = providerReceipt.reference; s.provider_receipt = providerReceipt; }, node);
  good('settlement record: valid, carrying the receipt of the provider', R, paidRecord);
  bad('settlement record: a provider receipt that is something else', R, paidRecord, (s) => { s.provider_receipt = { paid: true }; });

  // ── mechanisms: the scope for an award a rule decides, the result a host states, a mechanism's manifest and data (spec §10.7) ──
  good('mandate: valid, an agent that can only award what a mechanism decides', M, resign(mandate, (m) => { m.scopes = ['read', 'mechanism:award']; }, hanna));
  good('query: valid, mechanism.result', B('query'), { q: 'mechanism.result', params: { listing_id: listingId } });
  const MR = S('mechanism-result');
  good('mechanism result: valid, with the members its profile defines', MR, mechanismResult);
  bad('mechanism result: without the listing hash', MR, mechanismResult, (r) => delete r.listing_hash);
  bad('mechanism result: called a receipt', MR, mechanismResult, (r) => { r.object = 'receipt'; });
  good('profile manifest: valid, a mechanism with a rule on proposal.accept and one on read', S('profile-manifest'), {
    id: FIRST, name: 'first-recorded', version: '0.1', title: 'Example manifest of a mechanism', kind: 'mechanism', status: 'example', parts: ['listing'],
    rules: [{ id: 'R6', on: 'proposal.accept', error: 'forbidden', summary: 'Only the proposal recorded first can be accepted.' }, { id: 'R5', on: 'read', error: 'forbidden', summary: 'Sealed until the close.' }],
  });
  const closing = { closes_at: T0 };
  good('example profile first-recorded: valid listing data', part(FIRST, 'listing'), closing);
  bad('example profile first-recorded: no close', part(FIRST, 'listing'), closing, (a) => delete a.closes_at);
  bad('example profile first-recorded: a member the profile does not know', part(FIRST, 'listing'), closing, (a) => { a.second_price = true; });

  // ── anchors are absolute (spec §12) ──
  // A pattern's `$` matches only at the very end of the string. In Python's `re` and in Perl-compatible
  // engines it also matches before a line feed that ends the string; a validator built on one of them and
  // not adapted accepts every document below. Each is a valid one with a line feed after one value: the
  // values an implementation compares, looks up or computes with.
  const lf = '\n';
  bad('envelope: a line feed after the message id', E, publish, (e) => { e.id += lf; });
  bad('envelope: a line feed after the DID in "from"', E, publish, (e) => { e.from += lf; });
  bad('envelope: a line feed after the time in "created_at"', E, publish, (e) => { e.created_at += lf; });
  bad('proposal.accept: a line feed after the proposal hash', B('proposal.accept'), accept.body, (b) => { b.proposal_hash += lf; });
  bad('terms: a line feed after the currency code', T, plain, (t) => { t.currency += lf; });
  bad('terms: a line feed after the rail', T, plain, (t) => { t.rail += lf; });
  bad('terms: a line feed after an obligation id', T, plain, (t) => { ob(t, 'payment').id += lf; });
  bad('terms: a line feed after an obligation id in "after"', T, plain, (t) => { ob(t, 'payment').after[0] += lf; });
  bad('terms: a line feed after the identifier of a profile', T, terms, (t) => { t.profiles = { [STATED + lf]: t.profiles[STATED] }; });
  bad('delivery.submit: a line feed after the obligation id', D, delivery.body, (b) => { b.obligation += lf; });
  bad('settlement.instruct: a line feed after the currency code of the amount', I, instruct.body, (b) => { b.amount.currency += lf; });
  bad('listing.publish: a line feed after the currency code of the price', B('listing.publish'), listingBody, (b) => { b.price.currency += lf; });
  bad('mandate: a line feed after the currency code of the limits', M, mandate, (m) => { m.limits.currency += lf; });
  bad('example profile stated: a line feed after "statement_obligation"', part(STATED, 'terms'), statedTerms, (p) => { p.statement_obligation += lf; });
  bad('example profile stated: a line feed after the hash of a document', part(STATED, 'terms'), statedTerms, (p) => { p.documents[0].hash += lf; });
  bad('example profile stated: a line feed after a document hash in the statement', part(STATED, 'delivery'), statedDelivery, (p) => { p.statement.documents[0] += lf; });

  return {
    note: 'Schema corpus for OMPP 0.1. Each entry names a schema, a document and the verdict the schema must give. An invalid document is a valid one of this file with one thing changed, and is named for that thing; '
      + 'the one exception is the terms in the shape before obligations. The documents named "a line feed after ..." end one value in a line feed: the "$" of a pattern matches only at the very end of a string (spec §12), '
      + 'so they are invalid, and an implementation whose regular expression engine lets "$" match before a final line feed must not accept them. '
      + 'What the schemas do not express and a host decides (unique obligation ids, "after" naming existing obligations, no cycles, that a proposal names either a listing or a contract, the state of a contract) is not in this file. '
      + 'Generated by scripts/make-vectors.js.',
    cases,
  };
}

export function build() {
  const { vectors, ...parts } = buildVectors();
  return { vectors, corpus: buildCorpus(parts) };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { vectors, corpus } = build();
  const files = { 'vectors.json': JSON.stringify(vectors, null, 2) + '\n', 'schema-corpus.json': JSON.stringify(corpus, null, 2) + '\n' };
  if (process.argv.includes('--check')) {
    for (const [f, text] of Object.entries(files)) {
      if (readFileSync(join(OUT, f), 'utf8') !== text) {
        console.error(`${f} is out of date; run "npm run vectors"`);
        process.exit(1);
      }
    }
    console.log('test vectors are up to date');
  } else {
    mkdirSync(OUT, { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(OUT, f), text);
    console.log(`wrote ${vectors.canonical.length} canonical, ${vectors.keys.length} key, ${vectors.signed.length} signed vectors and ${corpus.cases.length} schema cases to ${OUT}`);
  }
}
