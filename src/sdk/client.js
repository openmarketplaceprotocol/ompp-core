// OMPP client SDK: an agent (or a person's wallet) that signs, sends and verifies.
//
// The key never leaves this object. A node only ever sees signed envelopes.
// Everything received is checked before it is trusted: receipts against the
// addressed node's key, listings against their owner's key, contracts against
// both parties' keys.

import { randomBytes } from 'node:crypto';
import { Key, b64u } from '../core/keys.js';
import { hashOf, sha256 } from '../core/canonical.js';
import { buildEnvelope, buildMandate, verifyObject, contentHash, termsHash, mandateId, parseTime, authorityProblems, sameAddress } from '../core/envelope.js';
import { summarise } from '../core/listing.js';
import { fetchRetry } from '../core/http.js';
import { allocate, convert } from '../core/money.js';
import { receiptProblems } from '../core/payout.js';

/** Named arguments of the client's methods; each method says what it takes. @typedef {Record<string, any>} Opts */

/** The content hash, or null for something that has none, such as a message with a fractional number in it. */
const hashOrNull = (env) => {
  try {
    return contentHash(env);
  } catch {
    return null;
  }
};

export class OmppClientError extends Error {
  /** @type {number | undefined} */ http; // set when a node answered
  /** @type {any} */ details;

  constructor(code, message, extra = {}) {
    super(`${code}: ${message}`);
    this.name = 'OmppClientError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/** Problems with a public listing item; empty means the owner and host signatures both hold. */
export function verifyListingRecord(record) {
  const problems = [];
  const env = record?.envelope;
  if (!env || !record.node) return ['record is incomplete'];
  if (!verifyObject(record, record.node)) problems.push('host signature does not verify');
  if (!verifyObject(env, env.from)) problems.push('owner signature does not verify');
  if (env.aud !== record.node) problems.push('listing was published to a different host');
  if (contentHash(env) !== record.listing_hash) problems.push('listing hash mismatch');
  const owner = env.mandate ? env.mandate.principal : env.from;
  if (env.mandate && (env.mandate.agent !== env.from || !verifyObject(env.mandate, env.mandate.principal))) problems.push('mandate does not verify');
  if (record.owner !== owner) problems.push('owner mismatch');
  if (env.mandate) for (const x of authorityProblems(env)) problems.push(x);
  if (env.type !== 'listing.publish') return [...problems, 'the embedded message is not a listing'];
  // The id is part of what is proved: a first revision gives it by its hash, a later one names it.
  const id = env.body.listing_id ?? 'lst_' + contentHash(env).slice(7, 31);
  if (id !== record.listing_id) problems.push('listing id does not belong to the signed listing');
  if (env.body.revision !== record.revision) problems.push('revision mismatch');
  return problems;
}

function verifyActorEnvelope(env, expectedPrincipal, label, problems) {
  if (!verifyObject(env, env.from)) problems.push(`${label}: signature does not verify`);
  const principal = env.mandate ? env.mandate.principal : env.from;
  if (env.mandate && (env.mandate.agent !== env.from || !verifyObject(env.mandate, env.mandate.principal))) problems.push(`${label}: mandate does not verify`);
  if (env.mandate) for (const x of authorityProblems(env)) problems.push(`${label}: ${x}`);
  if (expectedPrincipal && principal !== expectedPrincipal) problems.push(`${label}: signed for ${principal}, expected ${expectedPrincipal}`);
  return principal;
}

/**
 * Check a contract as returned by contract.get without trusting the node
 * (spec §9.2). Every message in the record is checked for what it is, whom it
 * binds and what it cites, not only for its signature: a host cannot pass off
 * a rejection as an acceptance, or a message about another contract as one
 * about this. What the host derives (status, states, totals) is recomputed.
 * What it alone can state (times of receipt, order, omissions) is not checkable.
 */
export function verifyContract(c) {
  try {
    return contractProblems(c);
  } catch (e) {
    return [`the record is malformed: ${e.message}`];
  }
}

function contractProblems(c) {
  const problems = [];
  const bad = (text) => void problems.push(text);
  const parties = [c.provider, c.customer];
  const partyOf = (side) => (side === 'provider' ? c.provider : c.customer);
  const otherOf = (side) => (side === 'provider' ? c.customer : c.provider);
  const same = (a, b) => hashOf(a ?? null) === hashOf(b ?? null);
  /** A message of this type, about this contract, addressed to this host, for this party. Returns its principal. */
  const message = (env, type, expected, label, { contract = true } = {}) => {
    if (!env) return void bad(`${label}: the message is missing`);
    const principal = verifyActorEnvelope(env, expected, label, problems);
    if (env.type !== type) bad(`${label}: is a ${env.type}, not a ${type}`);
    if (env.aud !== c.host) bad(`${label}: was addressed to a different host`);
    if (contract && env.body?.contract_id !== c.id) bad(`${label}: is about a different contract`);
    if (!parties.includes(principal)) bad(`${label}: signed for someone who is not a party`);
    if (env.mandate && parties.includes(env.from)) bad(`${label}: signed for one party by the other`);
    return principal;
  };

  // ── revisions: two signatures by the two parties over the same terms, in a chain ──
  const revisions = c.revisions;
  let previous = null;
  const signedUnder = new Map(); // mandate id -> what was agreed under it
  const specs = new Map(); // obligation id -> its terms in the latest revision that has it
  revisions.forEach((r, i) => {
    const label = `revision ${r.revision}`;
    if (r.revision !== i + 1) bad(`${label}: out of order`);
    const proposer = message(r.proposal, 'proposal.submit', null, `${label} proposal`, { contract: false });
    const acceptor = message(r.acceptance, 'proposal.accept', null, `${label} acceptance`, { contract: false });
    const terms = r.proposal?.body?.terms;
    if (!terms || !r.acceptance) return;
    if (contentHash(r.proposal) !== r.proposal_hash) bad(`${label}: proposal hash mismatch`);
    if (termsHash(terms) !== r.terms_hash) bad(`${label}: terms hash mismatch`);
    if (r.acceptance.body.proposal_hash !== r.proposal_hash) bad(`${label}: acceptance cites a different proposal`);
    if (r.acceptance.body.terms_hash !== r.terms_hash) bad(`${label}: acceptance cites different terms`);
    if (r.acceptance.body.thread_id !== c.thread_id) bad(`${label}: acceptance belongs to a different thread`);
    if (r.proposal.from === r.acceptance.from) bad(`${label}: one key signed for both sides`);
    if (proposer === acceptor || !parties.includes(proposer) || !parties.includes(acceptor)) bad(`${label}: signers are not the two parties`);
    if (terms.provider !== c.provider || terms.customer !== c.customer) bad(`${label}: terms name other parties`);
    if (previous === null ? terms.amends !== undefined : terms.amends?.contract_id !== c.id || terms.amends?.terms_hash !== previous) {
      bad(`${label}: does not continue the chain of revisions`);
    }
    for (const o of terms.obligations) specs.set(o.id, o);
    // What each agent signed for its principal, held against its own mandate. A lower bound of
    // what the host counts (spec §6.2), so it never fails for a contract an honest host formed.
    for (const env of [r.proposal, r.acceptance]) {
      const m = env.mandate;
      if (!m) continue;
      const who = env === r.proposal ? 'proposal' : 'acceptance';
      const side = m.principal === c.provider ? 'provider' : 'customer';
      const [mine, theirs] = side === 'provider' ? ['provider_owes_minor', 'customer_owes_minor'] : ['customer_owes_minor', 'provider_owes_minor'];
      const now = totalsOf(terms);
      const before = i ? totalsOf(revisions[i - 1].proposal.body.terms) : { [mine]: 0, [theirs]: 0 };
      const used = signedUnder.get(mandateId(m)) ?? { more: 0, waived: 0 };
      const fixed = fixedOf(terms);
      const was = i ? fixedOf(revisions[i - 1].proposal.body.terms) : { [mine]: 0, [theirs]: 0 };
      used.more += Math.max(0, now[mine] - before[mine], fixed[mine] - was[mine]);
      if (i) used.waived += Math.max(0, before[theirs] - now[theirs], was[theirs] - fixed[theirs]);
      signedUnder.set(mandateId(m), used);
      const counts = Math.min(used.more, now[mine]) + used.waived;
      if (counts > 0 && (m.limits?.currency !== terms.currency || counts > m.limits.max_per_contract_minor)) bad(`${label} ${who}: beyond the limits of the mandate it was signed under`);
      const creditorOf = (hash) => c.obligations.find((o) => o.deliveries.some((d) => d.hash === hash))?.debtor !== side;
      if (terms.amends?.accept_deliveries?.some(creditorOf) && !m.scopes.includes('delivery:review')) bad(`${label} ${who}: accepts a delivery without the scope delivery:review`);
    }
    previous = r.terms_hash;
  });
  const first = revisions[0];
  const last = revisions.at(-1);
  if (!last?.proposal?.body?.terms || !first?.acceptance) return [...problems, 'contract has no complete revision'];
  if (c.id !== 'ctr_' + contentHash(first.acceptance).slice(7, 31)) bad('contract id does not follow from the acceptance that formed it');
  if (!c.listing?.envelope || contentHash(c.listing.envelope) !== first.proposal.body.listing_hash || !verifyObject(c.listing.envelope, c.listing.envelope.from)) bad('the listing shown is not the one the first proposal refers to');
  else if (c.listing.private && hashOf(c.listing.private) !== c.listing.envelope.body.private_commitment) bad('the private section shown is not the one the listing commits to');
  if (first.proposal.body.listing_id !== c.listing_id) bad('contract names a different listing than its first proposal');
  if (last.terms_hash !== c.terms_hash || last.revision !== c.revision) bad('current revision is not the last revision on record');
  if (hashOf(c.terms) !== c.terms_hash) bad('contract terms differ from the terms both parties signed');
  if (c.proposal_hash !== last.proposal_hash || !same(c.proposal, last.proposal) || !same(c.acceptance, last.acceptance)) bad('the messages shown as current are not those of the last revision');
  const terms = last.proposal.body.terms;
  if (!same(c.totals, totalsOf(terms))) bad('totals differ from what the terms say');

  // ── cancellation: by a party the terms permit, citing the terms in force ──
  const cancelled = Boolean(c.cancellation);
  if (cancelled) {
    const who = message(c.cancellation.envelope, 'contract.cancel', null, 'cancellation');
    if (who !== c.cancellation.by) bad('cancellation: signed for a different party than shown');
    const by = terms.cancellation.by;
    if (by !== 'either' && who !== partyOf(by)) bad('cancellation: the terms give this party no right to cancel');
    if (terms.cancellation.until !== undefined && !(parseTime(c.cancellation.at) < parseTime(terms.cancellation.until))) bad('cancellation: the agreed time had passed');
    if (c.cancellation.envelope?.body?.terms_hash !== c.terms_hash) bad('cancellation: cites other terms than those in force');
  }

  // ── obligations: exactly those the revisions contain, each in the state the messages lead to ──
  const inForce = new Set(terms.obligations.map((o) => o.id));
  const shown = new Map(c.obligations.map((o) => [o.id, o]));
  if (shown.size !== c.obligations.length) bad('an obligation is listed twice');
  for (const id of specs.keys()) if (!shown.has(id)) bad(`obligation ${id} is missing from the record`);
  const performed = new Set();
  const facts = new Map(); // id -> state as far as its own messages decide it
  for (const o of shown.values()) {
    const spec = specs.get(o.id);
    if (!spec) {
      bad(`obligation ${o.id} is in no revision`);
      continue;
    }
    for (const k of new Set([...Object.keys(spec), 'amount_minor', 'up_to_minor', 'after', 'due', 'review_days', 'what'])) if (!same(o[k], spec[k])) bad(`obligation ${o.id}: "${k}" differs from the terms`);
    const debtor = partyOf(spec.debtor);
    const creditor = otherOf(spec.debtor);
    const deliveries = o.deliveries;
    let state = null;
    for (const [i, d] of deliveries.entries()) {
      const label = `delivery for ${o.id}`;
      message(d.envelope, 'delivery.submit', debtor, label);
      if (!d.envelope) continue;
      if (contentHash(d.envelope) !== d.hash || d.envelope.body.obligation !== o.id) bad(`${label}: hash or obligation mismatch`);
      if (!revisions[d.revision - 1]) bad(`${label}: made under a revision that does not exist`);
      const cites = (env, what) => env?.body?.delivery_hash === d.hash || bad(`${what} on ${o.id}: is about a different delivery`);
      const isLast = i === deliveries.length - 1;
      if (d.status === 'accepted') {
        if (d.accepted_by === 'creditor') {
          message(d.review, 'delivery.accept', creditor, `acceptance of a delivery for ${o.id}`);
          cites(d.review, 'acceptance');
        } else if (d.accepted_by === 'lapse') {
          message(d.lapse, 'delivery.lapse', debtor, `lapse on ${o.id}`);
          cites(d.lapse, 'lapse');
          if (spec.review_days === undefined) bad(`lapse on ${o.id}: the terms name no review period`);
        } else if (d.accepted_by !== 'amendment' || !revisions.some((r) => r.proposal_hash === d.amendment && r.proposal?.body?.terms?.amends?.accept_deliveries?.includes(d.hash))) {
          bad(`${label}: marked accepted without the message that accepts it`);
        }
        state = 'accepted';
      } else if (d.status === 'rejected') {
        message(d.review, 'delivery.reject', creditor, `rejection of a delivery for ${o.id}`);
        cites(d.review, 'rejection');
      } else {
        if (d.review || d.lapse) bad(`${label}: a review is on record but the delivery is shown as ${d.status}`);
        if (d.status !== (cancelled ? 'void' : 'submitted')) bad(`${label}: unexpected status ${d.status}`);
        if (state === null) state = 'delivered';
      }
      if (!isLast && d.status !== 'rejected') bad(`${label}: another delivery follows one that was not rejected`);
    }
    if (o.instruction) {
      message(o.instruction, 'settlement.instruct', debtor, `instruction for ${o.id}`);
      const b = o.instruction.body ?? {};
      if (b.obligation !== o.id || !same(b.amount, { currency: c.terms.currency, amount_minor: spec.amount_minor })) bad(`instruction for ${o.id}: names a different payment`);
      state = 'settling';
    }
    const record = (st, instruction, status) => {
      if (!verifyObject(st, c.host)) bad(`settlement record for ${o.id} is not signed by the host`);
      if (st.obligation !== o.id || st.contract_id !== c.id || st.status !== status || st.payer !== debtor || st.payee !== creditor || st.rail !== c.terms.rail
        || (st.rail === RAIL_SIMULATED_ID && st.simulated !== true) || !revisions.some((r) => r.terms_hash === st.terms_hash)
        || !same(st.amount, { currency: c.terms.currency, amount_minor: spec.amount_minor })) bad(`settlement record for ${o.id} does not match the obligation`);
      if (!instruction || st.instruction !== contentHash(instruction)) bad(`settlement record for ${o.id} does not belong to the instruction shown`);
      // Paid out elsewhere or in something else than the contract's currency: only the provider's own receipt says so (spec §9.6).
      const agreed = c.terms.payout?.[spec.debtor === 'provider' ? 'customer' : 'provider'];
      const r = st.provider_receipt;
      if (!agreed && r === undefined) return;
      for (const x of receiptProblems(r, { rail: st.rail, instruction: st.instruction, amount: st.amount, payee: creditor, payout: agreed })) bad(`provider receipt for ${o.id}: ${x}`);
      if (r && ((r.status === 'paid') !== (st.status === 'settled') || r.reference !== st.reference || r.simulated !== st.simulated)) bad(`settlement record for ${o.id} says something else than the receipt of the provider`);
    };
    if (o.settlement) {
      record(o.settlement, o.instruction, 'settled');
      state = 'settled';
    }
    if (o.last_failure) {
      message(o.last_failure.instruction, 'settlement.instruct', debtor, `failed instruction for ${o.id}`);
      record(o.last_failure.settlement, o.last_failure.instruction, 'failed');
    }
    if (cancelled && ['accepted', 'settling', 'settled'].includes(state)) bad(`cancellation: ${o.id} had already been ${state === 'accepted' ? 'accepted' : 'paid or instructed'}`);
    if (state === 'accepted' || state === 'settled') performed.add(o.id);
    facts.set(o.id, state);
  }
  for (const [id, state] of facts) {
    const o = shown.get(id);
    const expected = cancelled || !inForce.has(id) ? 'void' : state ?? ((specs.get(id).after ?? []).every((x) => performed.has(x)) ? 'open' : 'pending');
    if (o.state !== expected) bad(`obligation ${id} is shown as ${o.state}, but its messages say ${expected}`);
  }
  const acceptedBy = new Map([...shown.values()].flatMap((o) => o.deliveries).map((d) => [d.hash, d.amendment]));
  for (const r of revisions) for (const hash of r.proposal?.body?.terms?.amends?.accept_deliveries ?? []) if (acceptedBy.get(hash) !== r.proposal_hash) bad(`revision ${r.revision} accepts a delivery that is not shown as accepted by it`);
  const status = cancelled ? 'cancelled' : [...inForce].every((id) => performed.has(id)) ? 'complete' : 'active';
  if (c.status !== status) bad(`contract is shown as ${c.status}, but its record says ${status}`);

  // ── amendment proposals and notices ──
  const inRevision = new Set(revisions.map((r) => r.proposal_hash));
  for (const r of revisions.slice(1)) if (!c.amendments.some((p) => p.proposal_hash === r.proposal_hash)) bad(`revision ${r.revision}: its proposal is missing from the amendments`);
  for (const [i, p] of c.amendments.entries()) {
    const label = `amendment proposal ${p.seq}`;
    const who = message(p.envelope, 'proposal.submit', null, label, { contract: false });
    if (!p.envelope) continue;
    if (contentHash(p.envelope) !== p.proposal_hash) bad(`${label}: hash mismatch`);
    if (p.envelope.body?.terms?.amends?.contract_id !== c.id) bad(`${label}: is about a different contract`);
    else if (!revisions.some((r) => r.terms_hash === p.envelope.body.terms.amends.terms_hash)) bad(`${label}: changes terms this contract never had`);
    for (const x of derivedProblems(p, i)) bad(`${label}: ${x}`);
    if ((p.status === 'accepted') !== inRevision.has(p.proposal_hash)) bad(`${label}: shown as ${p.status}, but the revisions say otherwise`);
    if (p.status === 'live' && i !== c.amendments.length - 1) bad(`${label}: shown as live although a later one replaced it`);
    if (who !== p.author) bad(`${label}: signed for a different party than shown`);
  }
  for (const n of c.notices) {
    const who = message(n.envelope, 'contract.notice', null, 'notice');
    if (n.envelope && (contentHash(n.envelope) !== n.hash || who !== n.principal)) bad('notice: hash or sender mismatch');
  }
  return problems;
}

/** Like totalsOf, without ceilings: what each party can actually be made to pay. */
const fixedOf = (terms) => totalsOf({ ...terms, obligations: terms.obligations.filter((o) => o.up_to_minor === undefined) });

/** Members of a proposal's view that follow from its message and place, and must not say something else. */
function derivedProblems(p, index) {
  const out = [];
  const b = p.envelope.body;
  if (b.seq !== index + 1 || p.seq !== b.seq) out.push('sequence number does not match its place');
  if (p.terms_hash !== termsHash(b.terms)) out.push('terms hash mismatch');
  if (!p.totals || hashOf(p.totals) !== hashOf(totalsOf(b.terms))) out.push('totals differ from what the terms say');
  return out;
}

const RAIL_SIMULATED_ID = 'https://openmarketplaceprotocol.org/rails/simulated';

/**
 * Terms for the most common contract: one delivery, then one payment.
 * Everything else (instalments, prepayment, deposits, ceilings) is a different
 * `obligations` list; pass it and whatever else differs in `extra`.
 */
export function simpleTerms(/** @type {Opts} */ { provider, customer, title, amount_minor, currency = 'EUR', units = 1, what = title, due_by, review_days, cancellation = { by: 'none' }, rail = RAIL_SIMULATED_ID, extra = {} }) {
  const work = { id: 'work', kind: 'deliver', debtor: 'provider', what };
  if (due_by) work.due = { by: due_by };
  if (review_days !== undefined) work.review_days = review_days;
  return {
    provider, customer, title, units, currency, rail,
    obligations: [work, { id: 'payment', kind: 'pay', debtor: 'customer', amount_minor, after: ['work'] }],
    cancellation,
    ...extra,
  };
}

/**
 * Check a record from the query mechanism.result (spec §10.7): that the host signed it and that it
 * is about the listing asked for. Whether its outcome follows from what it lists is for whoever
 * knows the profile: its members are the profile's.
 * @returns {string[]} what is wrong with it
 */
export function mechanismResultProblems(record, /** @type {Opts} */ { host, listing_id } = {}) {
  if (record?.object !== 'mechanism-result' || !verifyObject(record, record.node)) return ['the record is not signed by the node it names'];
  const out = [];
  if ((host && record.node !== host) || (listing_id && record.listing_id !== listing_id)) out.push('the record is from another node or about another listing than asked for');
  return out;
}

/** What each party owes in money under these terms: fixed amounts and ceilings. */
export function totalsOf(terms) {
  const sum = (side) => terms.obligations.filter((o) => o.kind === 'pay' && o.debtor === side).reduce((n, o) => n + (o.amount_minor ?? o.up_to_minor), 0);
  return { currency: terms.currency, customer_owes_minor: sum('customer'), provider_owes_minor: sum('provider') };
}

/** When an obligation is due, from the contract record: its date, or the time it became open plus the agreed days. Null if no date applies yet. */
export function dueAt(obligation) {
  if (obligation.due?.by) return obligation.due.by;
  if (obligation.due?.within_days !== undefined && obligation.open_since) return new Date(Date.parse(obligation.open_since) + obligation.due.within_days * 86_400_000).toISOString();
  return null;
}

export class Agent {
  /**
   * @param {object} o
   * @param {Key} o.key                     this actor's own key
   * @param {any} [o.mandate]            present when the key belongs to an agent acting for a principal
   * @param {string} o.home                 base URL of the home node
   * @param {string} [o.name]
   * @param {typeof fetch} [o.fetchImpl]
   * @param {() => number} [o.clock]
   * @param {(t: object) => void} [o.onTrace] called with every request/response pair
   */
  constructor(/** @type {Opts} */ { key, mandate, home, name, fetchImpl, clock, onTrace, random }) {
    this.random = random ?? randomBytes; // (n) => Buffer; injectable so that simulations are reproducible
    this.key = key;
    this.mandate = mandate ?? null;
    this.home = home.replace(/\/+$/, '');
    this.name = name ?? key.did.slice(-8);
    this.fetch = fetchImpl ?? fetch;
    this.clock = clock ?? Date.now;
    this.onTrace = onTrace ?? null;
    this.nodes = new Map(); // url -> descriptor
    this.routes = new Map(); // DID of a host the home node may not know -> its URL
  }

  get did() {
    return this.key.did;
  }

  /** What an agent looks like when serialised: never its key. */
  toJSON() {
    return { name: this.name, did: this.did, principal: this.principal, home: this.home, under_mandate: Boolean(this.mandate) };
  }

  /** Wallet file content, including the secret seed. */
  exportWallet() {
    const w = { name: this.name, home: this.home, key: this.key.exportSecret() };
    if (this.mandate) w.mandate = this.mandate;
    return w;
  }

  /** The party this actor acts for: itself, or the principal of its mandate. */
  get principal() {
    return this.mandate ? this.mandate.principal : this.key.did;
  }

  static fromWallet(w, opts = {}) {
    return new Agent({ key: Key.fromJSON(w.key), mandate: w.mandate, home: w.home, name: w.name, ...opts });
  }

  /** Issue a mandate from this actor (as principal) to an agent key. */
  delegate(/** @type {Opts} */ { agent, scopes, limits, constraints, expiresInSeconds = 24 * 3600, note }) {
    return buildMandate({ principalKey: this.key, agent, scopes, limits, constraints, notBefore: this.clock() - 1000, expiresAt: this.clock() + expiresInSeconds * 1000, note });
  }

  async #http(method, url, body) {
    let res;
    try {
      res = await fetchRetry(this.fetch, url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw new OmppClientError('unreachable', `${url} is unreachable (${e.cause?.code ?? e.name})`);
    }
    const json = await res.json().catch(() => null);
    this.onTrace?.({ at: new Date(this.clock()).toISOString(), actor: this.name, method, url, request: body ?? null, http: res.status, response: json });
    return { http: res.status, json };
  }

  /** Fetch and verify a node descriptor. The DID in it is what messages are addressed to. */
  async describe(url = this.home) {
    url = url.replace(/\/+$/, '');
    let d = this.nodes.get(url);
    if (!d) {
      const { http, json } = await this.#http('GET', url + '/.well-known/ompp');
      if (http !== 200 || !json || !verifyObject(json, json.node)) throw new OmppClientError('bad_descriptor', `${url} did not present a valid signed node descriptor`);
      // A descriptor is public. A copy of it served elsewhere would have us hand this node's messages to whoever serves it.
      if (!sameAddress(json.url, url)) throw new OmppClientError('bad_descriptor', `${url} presents the descriptor of a node at ${json.url}`);
      d = json;
      this.nodes.set(url, d);
    }
    return d;
  }

  async #target(to, direct) {
    const home = await this.describe();
    const aud = to ?? home.node;
    if (direct) {
      const d = await this.describe(direct);
      if (d.node !== aud) throw new OmppClientError('wrong_node', `${direct} is ${d.node}, not ${aud}`);
      return { aud, url: direct.replace(/\/+$/, ''), home };
    }
    // A host added with addHost() is talked to directly; every other one through the home node as relay.
    return { aud, url: aud === home.node ? this.home : this.routes.get(aud) ?? this.home, home };
  }

  /**
   * Sign and send one message.
   * @param {string} type
   * @param {any} body
   * @param {object} [o]
   * @param {string} [o.to]        DID of the node that must process it (default: home)
   * @param {string} [o.direct]    URL to post to instead of the home node
   * @param {any} [o.sidecar]
   * @param {string} [o.id]        reuse an id to retry safely
   * @param {number} [o.ttlSeconds]
   * @returns {Promise<{ok:boolean, http:number, receipt:any, relay:any, envelope:any, duplicate:boolean, error:any}>}
   */
  async send(type, body, o = {}) {
    const { aud, url } = await this.#target(o.to, o.direct);
    const id = o.id ?? 'm-' + this.random(12).toString('hex');
    const envelope = buildEnvelope({ key: this.key, type, body, aud, mandate: this.mandate ?? undefined, id, ttlSeconds: o.ttlSeconds, now: this.clock() });
    return this.post(envelope, { url, sidecar: o.sidecar });
  }

  /** Send an already signed envelope (used for retries). */
  async post(envelope, /** @type {Opts} */ { url = this.home, sidecar } = {}) {
    const { http, json } = await this.#http('POST', url + '/ompp/v0/messages', sidecar === undefined ? { envelope } : { envelope, sidecar }).catch((e) => {
      // The host may have recorded it all the same. Only the same signed message can be sent again without doing it twice.
      throw Object.assign(e, { envelope });
    });
    const receipt = json?.receipt ?? null;
    if (receipt) {
      // A receipt is the addressed node's word about exactly this message. The home node, as relay,
      // can answer in its own name only that it did not pass the message on: never that it was recorded.
      const fromRelay = json.relay?.status === 'refused' && receipt.status === 'rejected' && url === this.home && receipt.node === (await this.describe()).node;
      if (!verifyObject(receipt, receipt.node) || (receipt.node !== envelope.aud && !fromRelay)) {
        throw new OmppClientError('bad_receipt', 'the receipt is not validly signed by the addressed node');
      }
      if (receipt.message_hash !== hashOrNull(envelope) && (hashOrNull(envelope) !== null || receipt.status === 'recorded')) throw new OmppClientError('bad_receipt', 'the receipt is for a different message');
    }
    return { ok: receipt?.status === 'recorded', http, receipt, relay: json?.relay ?? null, envelope, duplicate: Boolean(json?.duplicate), error: receipt?.error ?? json?.error ?? null };
  }

  /** send(), but throw unless the node recorded the message. A queued relay is returned as is. */
  async must(type, body, o) {
    const r = await this.send(type, body, o);
    if (r.ok) return r;
    if (r.relay?.status === 'queued') return r;
    const e = r.error ?? { code: 'unknown', message: `HTTP ${r.http}` };
    throw new OmppClientError(e.code, e.message, { details: e.details, http: r.http, receipt: r.receipt });
  }

  /** Authenticated read. */
  async query(q, params = {}, o = {}) {
    const { aud, url } = await this.#target(o.to, o.direct);
    const envelope = buildEnvelope({ key: this.key, type: 'query', body: { q, params }, aud, mandate: this.mandate ?? undefined, ttlSeconds: 120, now: this.clock(), id: 'q-' + this.random(12).toString('hex') });
    const { http, json } = await this.#http('POST', url + '/ompp/v0/query', { envelope });
    if (http !== 200 || !json || json.result === undefined) {
      const e = json?.error ?? { code: 'unknown', message: `HTTP ${http}` };
      throw new OmppClientError(e.code, e.message, { details: e.details, http });
    }
    return json.result;
  }

  // ───────────────────────────── discovery ─────────────────────────────

  /** Search the home node's view of the network. Every item is verified; items that fail are dropped. */
  async search(params = {}) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== '')).toString();
    const { http, json } = await this.#http('GET', `${this.home}/ompp/v0/listings${qs ? '?' + qs : ''}`);
    if (http !== 200) throw new OmppClientError('search_failed', `HTTP ${http}`);
    const items = [];
    const dropped = [];
    for (const item of json.items) {
      const problems = verifyListingRecord(item.record);
      if (item.record?.node !== item.host?.did) problems.push('host mismatch');
      if (problems.length) dropped.push({ listing_id: item.record?.listing_id, problems });
      else items.push({ ...item, summary: summarise(item.record, this.clock()) }); // the one sent along is signed by nobody
    }
    return { ...json, items, dropped };
  }

  /**
   * Learn how to reach a host directly, for marketplaces the home node does not know (spec
   * §14.3). `did` pins whom to expect there. The address may come from a stranger's message:
   * only call this when the user or the calling agent wants to go there.
   */
  async addHost(url, did) {
    const d = await this.describe(url);
    if (did && d.node !== did) throw new OmppClientError('wrong_node', `${url} is ${d.node}, not ${did}`);
    this.routes.set(d.node, url.replace(/\/+$/, ''));
    return { did: d.node, name: d.name, url: this.routes.get(d.node) };
  }

  // ───────────────────────────── inquiries: questions that bind nobody ─────────────────────────────

  /**
   * Ask or answer. `listing` can say where a listing waits: { host, listing_id, url? }. `about`
   * ({ scope?, artifact, revision, hash? }) makes it a request about one revision of something; the
   * party asked can state an `outcome`, "declined" or "resolved". `evidence` hands over documents.
   */
  inquire(/** @type {Opts} */ { to, direct, recipient, text, in_reply_to, listing, claim, about, outcome, evidence }) {
    const body = { recipient, text };
    for (const [k, v] of Object.entries({ in_reply_to, listing, claim, about, outcome, evidence })) if (v !== undefined) body[k] = v;
    return this.must('inquiry.send', body, { to, direct });
  }

  /** Conversations at one node, each message checked: signature, mandate, sender and recipient. */
  async inquiries(/** @type {Opts} */ { to, direct, with: other } = {}) {
    const { aud } = await this.#target(to, direct);
    const r = await this.query('inquiries.list', other ? { with: other } : {}, { to, direct });
    for (const c of r.items) {
      if (other && c.with !== other) throw new OmppClientError('bad_inquiry', 'the node answered with a conversation that was not asked for');
      for (const m of c.messages) {
        const problems = [];
        const who = verifyActorEnvelope(m.envelope, m.sender, 'inquiry', problems);
        const pair = [who, m.envelope.body.recipient].sort().join();
        if (problems.length || m.envelope.type !== 'inquiry.send' || m.envelope.aud !== aud || contentHash(m.envelope) !== m.hash || pair !== [this.principal, c.with].sort().join()) {
          throw new OmppClientError('bad_inquiry', 'the node showed an inquiry that does not verify');
        }
      }
    }
    return r.items;
  }

  // ───────────────────────────── participants and listings ─────────────────────────────

  register(profile = {}) {
    return this.must('participant.register', profile);
  }

  /**
   * Publish a listing on the home node. `priv` (optional) is the private
   * section; only its salted hash goes into the signed public listing.
   * `addressedTo` (optional) lists the only parties that may see and answer it.
   */
  async publish(listing, /** @type {Opts} */ { private: priv, addressedTo } = {}) {
    const body = { revision: 1, ...listing };
    if (addressedTo) body.visibility = 'addressed';
    let sidecar;
    if (priv) {
      const full = { salt: b64u(this.random(16)), ...priv };
      body.private_commitment = hashOf(full);
      sidecar = { private: full };
    }
    const r = await this.must('listing.publish', body, { sidecar });
    for (const grantee of addressedTo ?? []) await this.grantAccess({ listing_id: r.receipt.result.listing_id, grantee });
    return { ...r.receipt.result, receipt: r.receipt, envelope: r.envelope };
  }

  withdrawListing(listing_id, reason) {
    return this.must('listing.withdraw', reason ? { listing_id, reason } : { listing_id });
  }

  // ───────────────────────────── documents and access ─────────────────────────────

  async putDocument(/** @type {Opts} */ { to, direct, bytes, media_type, title }) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const body = { hash: sha256(buf), size: buf.length, media_type };
    if (title) body.title = title;
    await this.must('blob.put', body, { to, direct, sidecar: { content_b64: buf.toString('base64') } });
    return { hash: body.hash, size: body.size, media_type, title: title ?? 'document' };
  }

  /** Fetch a document and check it against the hash that was asked for. */
  async getDocument(/** @type {Opts} */ { to, direct, hash }) {
    const r = await this.query('blob.get', { hash }, { to, direct });
    const bytes = Buffer.from(r.content_b64, 'base64');
    if (sha256(bytes) !== hash) throw new OmppClientError('blob_mismatch', 'the node returned content that does not match the requested hash');
    return { ...r, bytes };
  }

  requestAccess(/** @type {Opts} */ { to, direct, listing_id, note }) {
    return this.must('access.request', note ? { listing_id, note } : { listing_id }, { to, direct });
  }
  grantAccess(/** @type {Opts} */ { listing_id, grantee }) {
    return this.must('access.grant', { listing_id, grantee });
  }
  revokeAccess(/** @type {Opts} */ { listing_id, grantee }) {
    return this.must('access.revoke', { listing_id, grantee });
  }

  /**
   * Read a listing's private section and check it against the commitment in the listing its
   * owner signed (spec §7.3). `owner`, when the caller knows it, pins whose signature that is.
   */
  async privateSection(/** @type {Opts} */ { to, direct, listing_id, owner }) {
    const { aud } = await this.#target(to, direct);
    const r = await this.query('listing.private', { listing_id }, { to, direct });
    const problems = verifyListingRecord(r.record);
    if (problems.length || r.record.node !== aud || r.record.listing_id !== listing_id || (owner && r.record.owner !== owner)) {
      throw new OmppClientError('commitment_mismatch', 'the private section came without a verifiable listing by its owner');
    }
    const signed = r.record.envelope.body.private_commitment;
    if (hashOf(r.private) !== signed || r.private_commitment !== signed) throw new OmppClientError('commitment_mismatch', 'private section does not match the commitment its owner signed');
    return r;
  }

  /**
   * Listings addressed to this principal (spec §7.7). They appear in no search and no feed, so
   * every host has to be asked: the home node and, through it, the peers it knows.
   */
  async addressedListings() {
    // Hosts added with addHost() are asked too, directly.
    const home = await this.describe();
    const peers = await this.query('peers.list').then((r) => r.items, () => []); // told to registered participants only
    const items = [];
    const unreachable = [];
    for (const did of new Set([home.node, ...peers.map((p) => p.did), ...this.routes.keys()])) {
      try {
        for (const i of (await this.query('listings.addressed', {}, { to: did })).items) if (!verifyListingRecord(i.record).length && i.record.node === did) items.push({ ...i, summary: summarise(i.record, this.clock()) });
      } catch (e) {
        unreachable.push({ host: did, code: e.code });
      }
    }
    return { items, unreachable };
  }

  // ───────────────────────────── negotiation ─────────────────────────────

  async thread(/** @type {Opts} */ { to, direct, thread_id }) {
    const { aud } = await this.#target(to, direct);
    const t = await this.query('thread.get', { thread_id }, { to, direct });
    if (t.thread_id !== thread_id || thread_id !== 'thr_' + sha256(`${t.listing_id}|${t.counterparty}`).slice(7, 31)) throw new OmppClientError('bad_proposal', 'the node answered with a different thread');
    for (const [i, p] of t.proposals.entries()) {
      // Signature, mandate and party: terms signed under a mandate nobody gave must not look like the other side's.
      const problems = [];
      const who = verifyActorEnvelope(p.envelope, p.author, 'proposal', problems);
      if (problems.length || contentHash(p.envelope) !== p.proposal_hash || p.envelope.type !== 'proposal.submit' || p.envelope.aud !== aud
        || p.envelope.body.listing_id !== t.listing_id || (who !== t.owner && who !== t.counterparty) || derivedProblems(p, i).length) {
        throw new OmppClientError('bad_proposal', `proposal ${p.seq} in thread ${thread_id} does not verify`);
      }
    }
    return t;
  }

  /**
   * Submit a proposal: a first bid, a revision of one's own, or a counter.
   * Sequence number and the hash being superseded are read from the thread,
   * so a concurrent change by the other side makes the node refuse it.
   */
  async propose(/** @type {Opts} */ { to, direct, listing_id, listing_hash, thread_id, terms, validSeconds = 3 * 24 * 3600 }) {
    let prior = null;
    if (thread_id) prior = await this.thread({ to, direct, thread_id });
    else {
      const mine = (await this.query('threads.list', { listing_id }, { to, direct })).items.find((t) => t.counterparty === this.principal);
      if (mine) prior = await this.thread({ to, direct, thread_id: mine.thread_id });
    }
    const last = prior?.proposals.at(-1) ?? null;
    const body = {
      listing_id, listing_hash, seq: (prior?.proposals.length ?? 0) + 1, supersedes: last?.proposal_hash ?? null, terms,
      valid_until: new Date(this.clock() + validSeconds * 1000).toISOString(),
    };
    if (prior) body.thread_id = prior.thread_id;
    const r = await this.must('proposal.submit', body, { to, direct });
    return { ...(r.receipt?.result ?? {}), receipt: r.receipt, relay: r.relay, envelope: r.envelope };
  }

  /**
   * Accept exactly the proposal with this hash. The proposal is fetched,
   * its signature and hash are checked locally, and the acceptance cites both
   * the proposal hash and the hash of its terms.
   */
  async accept(/** @type {Opts} */ { to, direct, thread_id, proposal_hash }) {
    const t = await this.thread({ to, direct, thread_id });
    const p = t.proposals.find((x) => x.proposal_hash === proposal_hash);
    if (!p) throw new OmppClientError('proposal_mismatch', 'the thread contains no proposal with that hash');
    const r = await this.must('proposal.accept', { thread_id, proposal_hash, terms_hash: termsHash(p.envelope.body.terms) }, { to, direct });
    return { ...(r.receipt?.result ?? {}), receipt: r.receipt, relay: r.relay, envelope: r.envelope };
  }

  // ───────────────────────────── mechanisms (spec §10.7) ─────────────────────────────

  /** What the mechanism of a listing has come to, as its host states it: checked for the host's signature and the listing. */
  async mechanismResult(/** @type {Opts} */ { to, direct, listing_id }) {
    const { aud } = await this.#target(to, direct);
    const { record } = await this.query('mechanism.result', { listing_id }, { to, direct });
    const problems = mechanismResultProblems(record, { host: aud, listing_id });
    if (problems.length) throw new OmppClientError('bad_result', problems.join('; '));
    return record;
  }

  declineProposal(/** @type {Opts} */ { to, direct, thread_id, proposal_hash, reason }) {
    return this.must('proposal.decline', reason ? { thread_id, proposal_hash, reason } : { thread_id, proposal_hash }, { to, direct });
  }
  withdrawProposal(/** @type {Opts} */ { to, direct, thread_id, proposal_hash }) {
    return this.must('proposal.withdraw', { thread_id, proposal_hash }, { to, direct });
  }

  // ───────────────────────────── contracts ─────────────────────────────

  /** Fetch a contract and verify it. Throws if any signature or hash does not hold. */
  async contract(/** @type {Opts} */ { to, direct, contract_id }) {
    const c = await this.query('contract.get', { contract_id }, { to, direct });
    const { aud } = await this.#target(to, direct);
    const problems = verifyContract(c);
    if (c?.id !== contract_id || c?.host !== aud) problems.push('the node answered with a different contract than the one asked for');
    // Which key is the provider of a rail is said by the host's descriptor, if this client has seen it: at home, or after addHost().
    const rails = [...this.nodes.values()].find((d) => d.node === aud)?.rail_capabilities ?? [];
    const receipts = problems.length ? [] : c.obligations.flatMap((o) => [o.settlement, o.last_failure?.settlement]).filter((st) => st?.provider_receipt);
    if (receipts.some((st) => rails.some((x) => x.rail === st.rail && x.provider !== st.provider_receipt.provider))) problems.push('a provider receipt is signed by another key than the one the host names for the rail');
    if (problems.length) throw new OmppClientError('bad_contract', problems.join('; '));
    return c;
  }

  /** The one obligation of mine that fits, when the caller did not name one. */
  #only(c, pick, what) {
    const side = c.provider === this.principal ? 'provider' : 'customer';
    const found = c.obligations.filter((o) => o.debtor === side && pick(o));
    if (found.length === 1) return found[0];
    throw new OmppClientError(found.length ? 'ambiguous_obligation' : 'no_open_obligation', found.length
      ? `several obligations are ${what}: ${found.map((o) => o.id).join(', ')}; name one`
      : `no obligation of yours is ${what}`);
  }

  /** Deliver an obligation. Without `obligation`, the only open delivery this party owes. */
  async deliver(/** @type {Opts} */ { to, direct, contract_id, obligation, evidence, statement, profiles }) {
    const id = obligation ?? this.#only(await this.contract({ to, direct, contract_id }), (o) => o.kind === 'deliver' && o.state === 'open', 'an open delivery').id;
    const body = { contract_id, obligation: id, evidence };
    if (statement) body.statement = statement;
    if (profiles) body.profiles = profiles;
    const r = await this.must('delivery.submit', body, { to, direct });
    return { ...(r.receipt?.result ?? {}), receipt: r.receipt, relay: r.relay, envelope: r.envelope };
  }

  acceptDelivery(/** @type {Opts} */ { to, direct, contract_id, delivery_hash, note }) {
    return this.must('delivery.accept', note ? { contract_id, delivery_hash, note } : { contract_id, delivery_hash }, { to, direct });
  }
  rejectDelivery(/** @type {Opts} */ { to, direct, contract_id, delivery_hash, reason }) {
    return this.must('delivery.reject', { contract_id, delivery_hash, reason }, { to, direct });
  }
  /** Invoke the agreed review period on a delivery of mine that the creditor has neither accepted nor rejected. */
  lapse(/** @type {Opts} */ { to, direct, contract_id, delivery_hash }) {
    return this.must('delivery.lapse', { contract_id, delivery_hash }, { to, direct });
  }

  /** Instruct one payment in full. Without `obligation`, the only open payment this party owes. */
  async settle(/** @type {Opts} */ { to, direct, contract_id, obligation }) {
    const c = await this.contract({ to, direct, contract_id });
    const o = obligation ? c.obligations.find((x) => x.id === obligation) : this.#only(c, (x) => x.kind === 'pay' && x.state === 'open' && x.amount_minor !== undefined, 'an open payment');
    if (!o || o.amount_minor === undefined) throw new OmppClientError('no_open_obligation', `"${obligation}" is not a payment with an agreed amount`);
    return this.must('settlement.instruct', { contract_id, obligation: o.id, amount: { currency: c.terms.currency, amount_minor: o.amount_minor } }, { to, direct });
  }

  /** Cancel, where the terms give this party that right. Cites the current terms, so it cannot act on a later revision. */
  async cancel(/** @type {Opts} */ { to, direct, contract_id, reason }) {
    const c = await this.contract({ to, direct, contract_id });
    return this.must('contract.cancel', { contract_id, terms_hash: c.terms_hash, reason }, { to, direct });
  }

  /** Put a statement on the record of a contract. It changes nothing. */
  notify(/** @type {Opts} */ { to, direct, contract_id, text, obligation, delivery_hash, evidence }) {
    const body = { contract_id, text };
    if (obligation) body.obligation = obligation;
    if (delivery_hash) body.delivery_hash = delivery_hash;
    if (evidence) body.evidence = evidence;
    return this.must('contract.notice', body, { to, direct });
  }

  /**
   * Propose an amendment. `change` receives a copy of the current terms and
   * returns (or mutates into) the terms wanted; `acceptDeliveries` names
   * deliveries the amendment accepts in the same step.
   */
  async amend(/** @type {Opts} */ { to, direct, contract_id, change, acceptDeliveries, validSeconds = 3 * 24 * 3600 }) {
    const c = await this.contract({ to, direct, contract_id });
    const base = structuredClone(c.terms);
    delete base.amends;
    const terms = change(base) ?? base;
    terms.amends = { contract_id, terms_hash: c.terms_hash };
    if (acceptDeliveries?.length) terms.amends.accept_deliveries = acceptDeliveries;
    const last = c.amendments.at(-1) ?? null;
    const body = { seq: c.amendments.length + 1, supersedes: last?.proposal_hash ?? null, terms, valid_until: new Date(this.clock() + validSeconds * 1000).toISOString() };
    const r = await this.must('proposal.submit', body, { to, direct });
    return { ...(r.receipt?.result ?? {}), receipt: r.receipt, relay: r.relay, envelope: r.envelope };
  }

  /** Accept exactly the amendment proposal with this hash. contract() has checked it: signature, mandate, party, hash. */
  async acceptAmendment(/** @type {Opts} */ { to, direct, contract_id, proposal_hash }) {
    const c = await this.contract({ to, direct, contract_id });
    const p = c.amendments.find((x) => x.proposal_hash === proposal_hash);
    if (!p) throw new OmppClientError('proposal_mismatch', 'the contract has no amendment proposal with that hash');
    const r = await this.must('proposal.accept', { thread_id: c.thread_id, proposal_hash, terms_hash: termsHash(p.envelope.body.terms) }, { to, direct });
    return { ...(r.receipt?.result ?? {}), receipt: r.receipt, relay: r.relay, envelope: r.envelope };
  }

  revokeMandate(/** @type {Opts} */ { to, direct, mandate }) {
    return this.must('mandate.revoke', { mandate_id: mandateId(mandate) }, { to, direct });
  }

  relayStatus(message_id) {
    return this.query('relay.status', { message_id });
  }
}

/**
 * The requests in one conversation from inquiries(), each with where it stands, read from the signed
 * messages alone. "resolved" is what the party asked says; it changes no contract and accepts nothing.
 */
export function requestsIn(conversation) {
  const said = conversation.messages;
  return said.filter((m) => m.envelope.body.about).map((m) => {
    const replies = said.filter((r) => r.envelope.body.in_reply_to === m.hash);
    const outcome = replies.filter((r) => r.envelope.body.outcome && r.sender === m.envelope.body.recipient).at(-1);
    return { inquiry_hash: m.hash, asked_by: m.sender, asked: m.envelope.body.recipient, about: m.envelope.body.about, status: outcome?.envelope.body.outcome ?? 'open', outcome: outcome?.hash ?? null, replies: replies.map((r) => r.hash) };
  });
}

export { Key, mandateId, termsHash, contentHash, hashOf, sha256, allocate, convert, receiptProblems };
