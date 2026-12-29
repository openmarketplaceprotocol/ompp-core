// The OMPP engine: a deterministic state machine over signed messages.
//
// Three layers, in the order a message meets them:
//   1. messaging      authenticate(): shape, version, audience, signature, time
//   2. authorisation  authorise():    who may act for whom, scope, mandate validity
//   3. business       handlers:       listings, proposals, contracts, delivery, settlement
//
// The engine does no I/O and reads no clock. Every handler is split into a
// planning part (reads and checks; may throw OmppError; changes nothing) and a
// commit closure (only mutates). The node journals the message between the
// two, so state is always a pure replay of the journal.

import { OmppError, fail } from '../core/errors.js';
import { OMPP_VERSION, MESSAGE_TYPES, REQUIRED_SCOPE, verifyObject, contentHash, mandateId, termsHash, parseTime, findImpossibleTime } from '../core/envelope.js';
import { hashOf, sha256, canonicalize } from '../core/canonical.js';
import { schemaId, bodyRef } from '../core/ids.js';

export const DEFAULT_POLICIES = {
  registration: 'open', // who may register as a local participant: open | closed
  relay: 'registered', // who may use this node as relay: registered | off
  max_ttl_seconds: 7 * 24 * 3600,
  max_skew_seconds: 300,
  max_blob_bytes: 1_000_000,
  max_proposal_validity_seconds: 90 * 24 * 3600,
  max_notices_per_contract: 50,
  max_unanswered_inquiries: 3, // to one recipient, until that recipient writes back
  max_proposals_per_chain: 100, // per author, in one thread or in the amendment chain of one contract
};

const SCHEMA = schemaId;
const BODY = bodyRef;
const ms = (iso) => parseTime(iso); // every time inside an authenticated envelope has been checked to be a real instant
const short = (hash) => hash.slice(7, 31);

export function emptyState() {
  return {
    seq: 0,
    inquiries: new Map(), // the two DIDs, sorted -> { id, parties, messages }
    participants: new Map(), // did -> { did, display_name, kind, registered_at }
    listings: new Map(), // listing_id -> listing record
    threads: new Map(), // thread_id -> thread
    proposals: new Map(), // proposal hash -> { thread_id, index }
    contracts: new Map(), // contract_id -> contract
    blobs: new Map(), // hash -> { hash, size, media_type, title, owners[] }
    revoked: new Map(), // `${principal}|${mandate_id}` -> revoked_at
    messages: new Map(), // `${from}|${id}` -> { hash, receipt }
    events: [],
  };
}

export class Engine {
  /**
   * @param {object} o
   * @param {string} o.node                     this node's DID
   * @param {import('../core/schema.js').SchemaRegistry} o.schemas
   * @param {Map<string, any>} o.profiles    supported domain profiles
   * @param {string[]} o.rails                  supported settlement rails
   * @param {Record<string, any>} [o.capabilities]  rail id -> what that rail can charge and pay out (spec §9.6)
   * @param {any} [o.policies]
   * @param {{putBlob: Function}} [o.io]
   */
  constructor({ node, schemas, profiles, rails, capabilities = {}, policies, io }) {
    this.node = node;
    this.schemas = schemas;
    this.profiles = profiles;
    this.rails = rails;
    this.capabilities = capabilities;
    this.policies = { ...DEFAULT_POLICIES, ...policies };
    this.io = io;
    this.state = emptyState();
  }

  // ───────────────────────────── layer 1: messaging ─────────────────────────────

  /**
   * Checks that do not depend on node state: shape, version, type, signature.
   * Returns the message context. Used for local processing and before relaying.
   */
  authenticate(env) {
    if (env === null || typeof env !== 'object' || Array.isArray(env)) fail('schema_invalid', 'envelope must be a JSON object');
    if (typeof env.ompp === 'string' && env.ompp !== OMPP_VERSION) {
      fail('unsupported_version', `this node speaks OMPP ${OMPP_VERSION}, message says ${env.ompp}`, { supported: [OMPP_VERSION] });
    }
    const errors = this.schemas.validate(SCHEMA('envelope'), env);
    if (errors.length) fail('schema_invalid', 'envelope does not match the schema', { errors: errors.slice(0, 10) });
    const impossible = findImpossibleTime(env);
    if (impossible) fail('schema_invalid', 'a time in the message does not name a real point in time', { path: impossible });
    if (!MESSAGE_TYPES.includes(env.type)) fail('unsupported_type', `unknown message type ${env.type}`);
    if (!verifyObject(env, env.from)) fail('bad_signature', 'envelope signature does not verify against "from"');

    const viaMandate = env.mandate !== undefined;
    if (!viaMandate && env.on_behalf_of !== undefined && env.on_behalf_of !== env.from) {
      fail('mandate_required', 'acting on behalf of another principal requires a mandate');
    }
    let mid = null;
    if (viaMandate) {
      const m = env.mandate;
      if (m.agent !== env.from) fail('mandate_invalid', 'mandate names a different agent than the signer');
      if (env.on_behalf_of !== m.principal) fail('mandate_invalid', '"on_behalf_of" must equal the mandate principal');
      if (m.principal === m.agent) fail('mandate_invalid', 'a principal does not need a mandate for itself');
      if (!verifyObject(m, m.principal)) fail('mandate_invalid', 'mandate signature does not verify against its principal');
      mid = mandateId(m);
    }
    return {
      env,
      hash: contentHash(env),
      type: env.type,
      body: env.body,
      signer: env.from,
      principal: viaMandate ? env.mandate.principal : env.from,
      viaMandate,
      mandate: env.mandate ?? null,
      mandateId: mid,
    };
  }

  /** Time window of the envelope against this node's clock and policy. */
  checkTime(env, now) {
    const created = ms(env.created_at);
    const expires = ms(env.expires_at);
    if (created > now + this.policies.max_skew_seconds * 1000) fail('clock_skew', 'created_at is in the future');
    if (expires <= now) fail('message_expired', 'envelope has expired');
    if (expires - created > this.policies.max_ttl_seconds * 1000) fail('ttl_too_long', 'envelope lifetime exceeds this node\'s maximum');
    if (expires <= created) fail('schema_invalid', 'expires_at must be after created_at');
  }

  // ─────────────────────────── layer 2: authorisation ───────────────────────────

  authorise(ctx, now) {
    const scope = REQUIRED_SCOPE[ctx.type];
    if (!ctx.viaMandate) return;
    if (scope === null) fail('principal_required', `${ctx.type} must be signed by the principal's own key`);
    const m = ctx.mandate;
    if (now < ms(m.not_before) || now >= ms(m.expires_at)) fail('mandate_expired', 'mandate is outside its validity window');
    if (this.state.revoked.has(`${m.principal}|${ctx.mandateId}`)) fail('mandate_revoked', 'mandate was revoked at this node');
    const any = Array.isArray(scope) ? scope : [scope]; // some types accept one of several scopes
    if (!any.some((x) => m.scopes.includes(x))) fail('scope_missing', `mandate lacks scope "${any.join('" or "')}"`, { required: any.join(' or ') });
    if (m.constraints?.nodes && !m.constraints.nodes.includes(this.node)) {
      fail('constraint_violation', 'mandate is not valid at this node');
    }
  }

  /**
   * An agent whose own key is the other party acts on both sides of the table. That plain case is
   * refused for every act in the thread or contract, whatever its mandate says (spec §6.3 rule 9).
   * It can hide behind a second key; no host can see that.
   */
  _checkOneSide(ctx, ...parties) {
    if (ctx.viaMandate && parties.includes(ctx.signer)) fail('conflict_of_interest', 'this agent is itself the other party; it cannot act for both sides');
  }

  /** What needs two sides cannot be signed by one key for both, also with a mandate from each. */
  _checkTwoKeys(ctx, signer) {
    if (ctx.signer === signer) fail('conflict_of_interest', 'the same key signed for the other side; agreeing needs two');
  }

  _checkCategory(ctx, category) {
    const allowed = ctx.mandate?.constraints?.categories;
    if (!allowed) return;
    if (!allowed.some((c) => category === c || category.startsWith(c + '.'))) {
      fail('constraint_violation', `mandate does not cover category "${category}"`);
    }
  }

  // ── spending (spec §6.2) ──

  /**
   * What a contract counts against mandate `mid` on `side`: the larger of what that side
   * agreed to owe under the mandate and what it had instructed under it, plus what it
   * waived under it. (A cancelled contract counts nothing; who calls this has left those out.) The optional arguments ask "what if": other terms, a further
   * increase, a further waiver, a further instruction.
   */
  _contribution(c, side, mid, { terms = c.terms, commitDelta = 0, waivedDelta = 0, extraInstructed = 0 } = {}) {
    const agreed = Math.min((c.commit[side][mid] ?? 0) + commitDelta, owes(terms, side));
    let instructed = extraInstructed;
    for (const o of c.obligations) {
      if (o.kind === 'pay' && o.debtor === side && o.instructed_by === mid && (o.state === 'settling' || o.state === 'settled')) instructed += o.spec.amount_minor;
    }
    return Math.max(agreed, instructed) + (c.waived[side][mid] ?? 0) + waivedDelta;
  }

  /** How much accepting amendment proposal `p` would add to the contract's contribution under its mandate. */
  _reservation(c, p) {
    const terms = p.envelope.body.terms;
    const d = deltas(c.terms, terms, p.side);
    const after = this._contribution(c, p.side, p.mandate_id, { terms, commitDelta: d.inc, waivedDelta: d.giveup });
    return Math.max(0, after - this._contribution(c, p.side, p.mandate_id));
  }

  /** The live amendment proposal under mandate `mid` that could still be accepted, if there is one. */
  _reservingAmendment(c, mid, now, excludeProposalHash = null) {
    const p = c.amendments.at(-1);
    if (!p || p.status !== 'live' || p.mandate_id !== mid || p.hash === excludeProposalHash || ms(p.envelope.body.valid_until) <= now) return null;
    return this.state.revoked.has(`${p.author}|${mid}`) || this._isStale(c, p) ? null : p;
  }

  /**
   * Whether the latest amendment proposal has gone stale for good (spec §9.8, A2 and A3). A1 cannot
   * apply to it: terms change only when the latest proposal is accepted, and then it is not live.
   */
  _isStale(c, p) {
    const { terms } = p.envelope.body;
    const kept = new Set(terms.obligations.map((o) => o.id));
    if (c.terms.obligations.some(({ id }) => !kept.has(id) && c.obligations.find((o) => o.id === id).touched_seq > p.recorded_seq)) return true;
    return (terms.amends.accept_deliveries ?? []).some((hash) => {
      const f = findDelivery(c, hash);
      return !f || f.o.state !== 'delivered' || f.o.deliveries.at(-1) !== f.d;
    });
  }

  /** Everything mandate `mid` has at stake at this node: contributions of contracts plus reservations of live proposals. */
  committed(mid, now, excludeProposalHash = null) {
    let total = 0;
    for (const c of this.state.contracts.values()) {
      if (c.status === 'cancelled') continue;
      for (const side of SIDES) total += this._contribution(c, side, mid);
      const p = this._reservingAmendment(c, mid, now, excludeProposalHash);
      if (p) total += this._reservation(c, p);
    }
    for (const t of this.state.threads.values()) {
      const p = t.proposals.at(-1);
      if (!p || p.status !== 'live' || p.mandate_id !== mid || p.hash === excludeProposalHash) continue;
      if (ms(p.envelope.body.valid_until) <= now) continue;
      if (this.state.revoked.has(`${p.author}|${mid}`)) continue;
      // A closed or expired listing can open again, and then the proposal can be accepted: it
      // must not stop counting meanwhile. Only a withdrawn listing is final.
      if (this.state.listings.get(t.listing_id).status === 'withdrawn') continue;
      total += owes(p.envelope.body.terms, p.side);
    }
    return total;
  }

  _limits(ctx, currency) {
    const lim = ctx.mandate.limits;
    if (!lim) fail('budget_exceeded', 'mandate carries no spending limits, so this agent cannot commit or waive money');
    if (lim.currency !== currency) fail('budget_exceeded', `mandate limits are in ${lim.currency}, the terms are in ${currency}`);
    return lim;
  }

  /** The two limits every commitment is held against. `before` is what this contract counts now, `after` what it would count. */
  _checkLimits(ctx, lim, before, after, now, excludeProposalHash) {
    if (after > lim.max_per_contract_minor) {
      fail('budget_exceeded', 'this would exceed the per-contract limit of the mandate', { limit: 'per_contract', max_minor: lim.max_per_contract_minor, amount_minor: after });
    }
    const committed = this.committed(ctx.mandateId, now, excludeProposalHash) - before;
    if (!Number.isSafeInteger(committed + after) || committed + after > lim.max_total_minor) {
      fail('budget_exceeded', 'this would exceed what is left of the mandate\'s total limit', { limit: 'total', max_minor: lim.max_total_minor, committed_minor: committed, amount_minor: after });
    }
  }

  _checkUnsecured(lim, unsecured) {
    const max = lim.max_unsecured_minor ?? 0;
    if (unsecured > max) {
      fail('budget_exceeded', 'the terms make this principal pay before the other side has delivered, beyond what the mandate allows', { limit: 'unsecured', max_minor: max, amount_minor: unsecured });
    }
  }

  /** A proposal for, or the acceptance of, a new contract. */
  _checkNewCommitment(ctx, terms, side, now, excludeProposalHash) {
    if (!ctx.viaMandate) return;
    const a = owes(terms, side);
    if (a === 0) return; // owes nothing: commits no money, needs no limits
    const lim = this._limits(ctx, terms.currency);
    this._checkLimits(ctx, lim, 0, a, now, excludeProposalHash);
    this._checkUnsecured(lim, unsecured(terms, side));
  }

  /** A proposal for, or the acceptance of, an amendment. */
  _checkAmendmentCommitment(ctx, c, terms, side, now, excludeProposalHash) {
    if (!ctx.viaMandate) return;
    const d = deltas(c.terms, terms, side);
    const before = this._contribution(c, side, ctx.mandateId);
    const after = this._contribution(c, side, ctx.mandateId, { terms, commitDelta: d.inc, waivedDelta: d.giveup });
    // An amendment that adds an unsecured payment is held against everything unsecured in the
    // contract, so that prepayments cannot be stacked one amendment at a time.
    const used = new Set(c.obligations.map((o) => o.id));
    const addsUnsecured = unsecured(terms, side, (o) => !used.has(o.id)) > 0;
    if (after <= before && !addsUnsecured) return;
    const lim = this._limits(ctx, terms.currency);
    if (after > before) this._checkLimits(ctx, lim, before, after, now, excludeProposalHash);
    if (addsUnsecured) this._checkUnsecured(lim, unsecured(terms, side));
  }

  /** An instruction to pay one obligation. */
  _checkInstruction(ctx, c, side, o, now) {
    if (!ctx.viaMandate) return;
    const extraInstructed = o.spec.amount_minor;
    let before = this._contribution(c, side, ctx.mandateId);
    let after = this._contribution(c, side, ctx.mandateId, { extraInstructed });
    // The same agent's live amendment may be accepted a moment later: both together have to fit.
    const p = this._reservingAmendment(c, ctx.mandateId, now);
    if (p) {
      const { terms } = p.envelope.body;
      const d = deltas(c.terms, terms, side);
      before += this._reservation(c, p);
      after = Math.max(after, this._contribution(c, side, ctx.mandateId, { terms, commitDelta: d.inc, waivedDelta: d.giveup, extraInstructed }));
    }
    if (after <= before) return; // already counted under this mandate
    this._checkLimits(ctx, this._limits(ctx, c.terms.currency), before, after, now, null);
  }

  // ───────────────────────────── processing pipeline ─────────────────────────────

  /**
   * Plan the processing of a state-changing message.
   * Returns { duplicate: receipt } for an idempotent replay, or
   * { ctx, result, commit, journalSidecar }. Throws OmppError on rejection.
   */
  plan(env, sidecar, now, { replay = false, recorded = null } = {}) {
    const ctx = this.authenticate(env);
    ctx.recorded = recorded; // on replay: the result in the receipt, which carries the checks profile rules made then
    if (ctx.type === 'query') fail('unsupported_type', 'queries go to the query endpoint');
    if (env.aud !== this.node) fail('wrong_audience', 'message is addressed to a different node', { aud: env.aud, node: this.node });

    const known = this.state.messages.get(`${env.from}|${env.id}`);
    if (known) {
      if (known.hash !== ctx.hash) fail('id_reuse_conflict', 'this message id was already used for different content');
      return { duplicate: known.receipt, ctx };
    }
    if (!replay) this.checkTime(env, now);
    this.authorise(ctx, now);

    const errors = this.schemas.validate(BODY(ctx.type), ctx.body);
    if (errors.length) fail('schema_invalid', `body does not match the schema for ${ctx.type}`, { errors: errors.slice(0, 10) });

    const handler = HANDLERS[ctx.type];
    const planned = handler.call(this, ctx, sidecar ?? {}, now, replay);
    return { ctx, result: planned.result, commit: planned.commit, before: planned.before, effects: planned.effects ?? [], journalSidecar: planned.journalSidecar };
  }

  /** Apply a planned message. `receipt` is the signed receipt that was journaled. */
  commit(planned, receipt, seq, at) {
    const { ctx } = planned;
    this.state.seq = seq;
    planned.commit(seq, at);
    this.state.messages.set(`${ctx.env.from}|${ctx.env.id}`, { hash: ctx.hash, receipt });
  }

  /** Node-originated facts (results of side effects), journaled like messages. */
  applyInternal(internal, seq, at) {
    this.state.seq = seq;
    if (internal.op !== 'settlement.result') throw new Error(`journal: unknown internal op ${internal.op}`);
    const c = this.state.contracts.get(internal.contract_id);
    const o = c?.obligations.find((x) => x.id === internal.obligation);
    if (!o || o.state !== 'settling') throw new Error(`journal: settlement.result for an obligation that is not settling: ${internal.contract_id}/${internal.obligation}`);
    const settled = internal.settlement.status === 'settled';
    if (settled) {
      o.state = 'settled';
      o.settlement = internal.settlement;
    } else {
      o.state = 'open'; // a new instruction, with a new message id, may follow
      o.settlement_failures += 1;
      o.instructed_by = null;
      o.last_failure = { instruction: o.settling.envelope, settlement: internal.settlement };
      o.settling = null;
    }
    o.touched_seq = seq;
    refresh(c, at);
    this.state.events.push({
      seq, at, type: settled ? 'settlement.settled' : 'settlement.failed', actor: this.node, signer: this.node,
      via_mandate: false, message_id: null, listing_id: c.listing_id, thread_id: c.thread_id, contract_id: c.id, audience: [c.provider, c.customer],
    });
  }

  /** Whether a payment on this rail is on record as settled under this reference: one transfer settles one obligation. */
  referenceSettled(rail, reference) {
    for (const c of this.state.contracts.values()) for (const o of c.obligations) if (o.settlement?.rail === rail && o.settlement.reference === reference) return true;
    return false;
  }

  /** All units contracted. Told to the other bidders too, so it names the host as actor: who won is not theirs to know. */
  _closed(rec, exceptThread, seq, at) {
    const others = [...this.state.threads.values()].filter((x) => x.listing_id === rec.id && x.id !== exceptThread && this.canSeeListing(rec, x.counterparty)).map((x) => x.counterparty);
    this.state.events.push({ seq, at, type: 'listing.closed', actor: this.node, signer: this.node, via_mandate: false, message_id: null, listing_id: rec.id, audience: [...new Set([rec.owner, ...others])] });
  }

  _emit(ctx, seq, at, type, refs, audience) {
    this.state.events.push({
      seq, at, type, actor: ctx.principal, signer: ctx.signer, via_mandate: ctx.viaMandate, message_id: ctx.env.id,
      ...refs, audience: [...new Set(audience)],
    });
  }

  // ───────────────────────────── shared business helpers ─────────────────────────────

  listingStatus(rec, now) {
    if (rec.status === 'open' && ms(rec.body.valid_until) <= now) return 'expired';
    return rec.status;
  }

  /** Whether `principal` may know that this listing exists: everybody, unless it is addressed (spec §7.7). */
  canSeeListing(rec, principal) {
    return rec.body.visibility !== 'addressed' || rec.owner === principal || rec.grants.has(principal);
  }

  /** The listing, or one and the same answer for "does not exist" and "is addressed to others". */
  _listing(id, principal) {
    const rec = this.state.listings.get(id);
    return rec && this.canSeeListing(rec, principal) ? rec : fail('not_found', `no listing ${id} on this node`);
  }

  _contractFor(id, principal) {
    const c = this.state.contracts.get(id);
    // Same answer for "does not exist" and "not yours", so ids cannot be probed.
    if (!c || (c.provider !== principal && c.customer !== principal)) fail('forbidden', 'no such contract, or you are not a party to it');
    return c;
  }

  _threadFor(id, principal) {
    const t = this.state.threads.get(id);
    if (!t || (t.owner !== principal && t.counterparty !== principal)) fail('forbidden', 'no such thread, or you are not a party to it');
    return t;
  }

  _checkProfiles(holder, part, where) {
    const profiles = holder.profiles ?? {};
    for (const id of holder.critical ?? []) {
      if (!Object.hasOwn(profiles, id)) fail('schema_invalid', `${where}: critical names a profile that is not present: ${id}`);
      if (!this.profiles.has(id)) fail('unsupported_critical_profile', `${where}: this node does not support critical profile ${id}`, { profile: id });
    }
    for (const [id, data] of Object.entries(profiles)) {
      const p = this.profiles.get(id);
      if (!p) continue; // unknown: carried, not interpreted
      // A restricting profile brings no data of its own. Its schema is applied to the
      // data of the profile it restricts, on top of that profile's own schema, so it
      // can only narrow what is accepted.
      let subject = data;
      if (p.restricts) {
        if (!Object.hasOwn(profiles, p.restricts)) fail('schema_invalid', `${where}: profile ${id} restricts ${p.restricts}, which is not present`, { profile: id });
        if (Object.keys(data).length) fail('schema_invalid', `${where}: a restricting profile carries no data of its own`, { profile: id });
        subject = profiles[p.restricts];
      }
      if (!p.parts.includes(part)) continue; // nothing to check in this place
      const errors = this.schemas.validate(`${id}#/$defs/${part}`, subject);
      if (errors.length) fail('schema_invalid', `${where}: data does not satisfy profile ${id}`, { profile: id, errors: errors.slice(0, 10) });
    }
  }

  /** The profiles of a listing that this node offers and that bring code for `hook`, each with the data that code reads (spec §10.7). */
  _rules(body, hook) {
    const out = [];
    for (const [id, own] of Object.entries(body.profiles ?? {})) {
      const p = this.profiles.get(id);
      if (p?.[hook]) out.push([p, p.restricts ? body.profiles[p.restricts] : own]);
    }
    return out;
  }

  /** What a listing owes the mechanism it follows, and the listing rules of its profiles (spec §10.7). */
  _checkListingRules(b, rec, ctx, now) {
    const mechanisms = (body) => Object.keys(body.profiles ?? {}).filter((id) => this.profiles.get(id)?.kind === 'mechanism');
    const named = mechanisms(b);
    if (named.length > 1) fail('schema_invalid', 'a listing follows at most one mechanism', { mechanisms: named });
    if (named.length && !(b.critical ?? []).includes(named[0])) fail('schema_invalid', `a mechanism decides what can be accepted, so the listing has to name it in "critical": ${named[0]}`);
    if (rec && mechanisms(rec.body).join() !== named.join()) fail('invalid_state', 'a listing follows one mechanism, or none, for its whole life; publish a new one instead');
    for (const [p, data] of this._rules(b, 'onListing')) p.onListing({ engine: this, body: b, data, existing: rec, ctx, now });
  }

  /** A rule of the listing can keep a proposal from being withdrawn or declined for a time. Amendment proposals belong to a contract, not to a listing. */
  _checkRetract(t, p, ctx, now, kind) {
    if (!p.cited) return;
    const listing = this.state.listings.get(t.listing_id);
    for (const [x, data] of this._rules(p.cited.envelope.body, 'onRetract')) x.onRetract({ engine: this, listing, data, thread: t, proposal: p, ctx, now, kind });
  }

  /** Until when a rule of the listing keeps the proposals of this thread from `reader`; null if it does not. */
  _sealedUntil(t, l, reader, now) {
    let until = null;
    for (const [x, data] of this._rules(l.body, 'sealedUntil')) until ??= x.sealedUntil({ engine: this, listing: l, data, thread: t, reader, now });
    return until;
  }

  /**
   * While a thread is sealed from somebody, every message of theirs about it gets this one answer, before
   * anything about its proposals is looked at: no error may depend on what a sealed proposal says.
   */
  _checkSealed(t, reader, now) {
    const sealed = this._sealedUntil(t, this.state.listings.get(t.listing_id), reader, now);
    if (sealed) fail('forbidden', `the proposals of this thread are sealed until ${sealed}`, { sealed_until: sealed });
  }

  /** The critical profile of a listing that this node does not offer (any more), if there is one: its rules would silently not apply. */
  _notOffered(body) {
    return (body.critical ?? []).find((id) => !this.profiles.has(id));
  }

  _checkOffered(body) {
    const gone = this._notOffered(body);
    if (gone) fail('unsupported_critical_profile', `this listing depends on profile ${gone}, which this node does not offer: nothing can be proposed or accepted under it here`, { profile: gone });
  }

  /**
   * The rail has to be one of this node's, and able to do what the terms ask of it (spec §9.6).
   * `open`: a party the terms do not name yet, whose payout nobody can know (the template of an auction).
   */
  _checkRail(terms, open = null) {
    if (!this.rails.includes(terms.rail)) fail('unsupported_rail', `this node cannot settle on rail ${terms.rail}`, { supported: this.rails });
    const can = this.capabilities[terms.rail];
    if (!can) {
      if (terms.payout) fail('unsupported_payout', `rail ${terms.rail} pays out only in the currency of the contract: these terms must not carry "payout"`);
      return;
    }
    if (!can.denominations.includes(terms.currency)) fail('unsupported_payout', `rail ${terms.rail} of this node does not charge in ${terms.currency}`, { denominations: can.denominations });
    for (const side of SIDES) {
      const want = terms.payout?.[side];
      if (!want) {
        if (side !== open && terms.obligations.some((o) => o.kind === 'pay' && o.debtor !== side)) fail('unsupported_payout', `terms.payout.${side} has to say in which country and in what the ${side} is paid out`, { side });
        continue;
      }
      const assets = can.corridors.find((x) => x.country === want.country)?.assets ?? [];
      if (!assets.includes(want.asset)) fail('unsupported_payout', `rail ${terms.rail} of this node does not pay out ${want.asset} in ${want.country}`, { side, country: want.country, asset: want.asset, assets_there: assets });
    }
  }

  /**
   * Whether these could be the terms of a proposal at all, for a rule that has to judge terms nobody
   * has sent yet (spec §10.7). `open` is the party that is still to be filled in.
   */
  checkTerms(terms, open) {
    const errors = this.schemas.validate(SCHEMA('terms'), terms);
    if (errors.length) fail('schema_invalid', 'these are not valid terms', { errors: errors.slice(0, 10) });
    checkObligations(terms);
    this._checkRail(terms, open);
  }

  /** A link to a contract on this node is only accepted from a party to that contract. */
  _checkLinks(links, principal) {
    const checked = [];
    for (const link of links ?? []) {
      const t = link.target;
      if (t.host !== this.node) {
        checked.push({ rel: link.rel, target_id: t.id, result: 'unverified-remote' });
        continue;
      }
      if (t.kind === 'contract') {
        const c = this.state.contracts.get(t.id);
        if (!c || (c.provider !== principal && c.customer !== principal)) {
          fail('forbidden', 'a link may only point to a contract you are a party to', { rel: link.rel, target: t.id });
        }
        if (t.hash && t.hash !== c.terms_hash) fail('terms_invalid', 'link hash does not match the contract terms hash', { target: t.id });
      } else {
        const l = this.state.listings.get(t.id);
        if (!l || !this.canSeeListing(l, principal)) fail('not_found', `linked listing ${t.id} does not exist on this node`);
        if (t.hash && t.hash !== l.hash) fail('terms_invalid', 'link hash does not match the current listing revision', { target: t.id });
      }
      checked.push({ rel: link.rel, target_id: t.id, result: 'verified' });
    }
    return checked;
  }

  /** Title and media type of a stored document as this reader may see them. */
  _describedFor(principal, b) {
    if (b.described[principal]) return b.described[principal];
    // Two parties can store the same bytes under different titles. The reader gets the title
    // of the party through whom it may read them, never that of an unrelated one.
    for (const c of this.state.contracts.values()) {
      if (c.provider !== principal && c.customer !== principal) continue;
      const envs = [...c.obligations.flatMap((o) => o.deliveries), ...c.notices].map((x) => x.envelope);
      for (const env of envs) if (env.body.evidence?.some((e) => e.stored && e.hash === b.hash) && b.described[principalOf(env)]) return b.described[principalOf(env)];
    }
    const proposals = [...this.state.threads.values()].filter((t) => t.owner === principal || t.counterparty === principal).flatMap((t) => t.proposals)
      .concat([...this.state.contracts.values()].filter((c) => c.provider === principal || c.customer === principal).flatMap((c) => c.amendments));
    for (const p of proposals) if (p.envelope.body.terms.documents?.some((d) => d.hash === b.hash) && b.described[p.author]) return b.described[p.author];
    for (const c of this.state.contracts.values()) {
      const owner = principalOf(c.listing.envelope);
      if ((c.provider === principal || c.customer === principal) && c.listing.private?.documents?.some((d) => d.hash === b.hash) && b.described[owner]) return b.described[owner];
    }
    for (const l of this.state.listings.values()) {
      if (l.grants.has(principal) && l.private?.documents?.some((d) => d.hash === b.hash) && b.described[l.owner]) return b.described[l.owner];
    }
    for (const m of this._handedOver(principal, b.hash)) if (b.described[m.sender]) return b.described[m.sender];
    return { media_type: 'application/octet-stream', title: null };
  }

  /**
   * Who may read a stored document (spec §7.5). Naming a hash never gives access:
   * a listing passes on only what its owner is entitled to independently of the listing.
   */
  canReadBlob(principal, hash) {
    if (this._entitled(principal, hash)) return true;
    for (const l of this.state.listings.values()) {
      if ((l.owner === principal || l.grants.has(principal)) && l.private?.documents?.some((d) => d.hash === hash) && this._entitled(l.owner, hash)) return true;
    }
    return this._handedOver(principal, hash).length > 0;
  }

  /** Inquiries to or from `principal` that hand over this document. */
  _handedOver(principal, hash) {
    return [...this.state.inquiries.values()].filter((t) => t.parties.includes(principal)).flatMap((t) => t.messages).filter((m) => m.envelope.body.evidence?.some((e) => e.stored && e.hash === hash));
  }

  /**
   * What an inquiry hands over (spec §7.8). It can go to anybody, so it is stricter than evidence in a
   * contract: only what the sender may read without the help of a listing or of another inquiry, so
   * that a grant that was revoked stays revoked; and from an agent only with the scope for giving access.
   */
  _checkHandedOver(ctx, evidence) {
    for (const e of evidence ?? []) {
      if (e.kind === 'attestation') fail('schema_invalid', 'a professional statement belongs into a delivery; an inquiry cannot carry one');
      if (!e.stored) continue;
      if (ctx.viaMandate && !ctx.mandate.scopes.includes('access:grant')) fail('scope_missing', 'handing over a stored document needs the scope "access:grant"', { required: 'access:grant' });
      if (!e.hash || !this._entitled(ctx.principal, e.hash)) fail('not_found', `evidence "${e.title}" is marked stored, but no such document is yours to hand over at this node`);
    }
  }

  /** Entitled without the help of a listing: only such a principal can pass a document on through one. */
  _entitled(p, hash) {
    const b = this.state.blobs.get(hash);
    if (!b) return false;
    const cites = (evidence) => (evidence ?? []).some((e) => e.stored && e.hash === hash);
    const names = (terms) => (terms.documents ?? []).some((x) => x.hash === hash);
    if (b.owners.includes(p)) return true;
    for (const c of this.state.contracts.values()) {
      if (c.provider !== p && c.customer !== p) continue;
      if (c.obligations.some((o) => o.deliveries.some((d) => cites(d.envelope.body.evidence)))) return true;
      if (c.notices.some((n) => cites(n.envelope.body.evidence))) return true;
      if ([...c.revisions.map((r) => r.proposal), ...c.amendments.map((x) => x.envelope)].some((x) => names(x.body.terms))) return true;
      // Kept with the contract, see _cited(): what its owner stored, or could pass on when the proposal was made.
      if (c.listing.private?.documents?.some((x) => x.hash === hash) && (c.listing.passes_on.includes(hash) || b.owners.includes(principalOf(c.listing.envelope)))) return true;
    }
    for (const t of this.state.threads.values()) if ((t.owner === p || t.counterparty === p) && t.proposals.some((x) => names(x.envelope.body.terms))) return true;
    return false;
  }

  /** Evidence marked as stored must cite a document the sender may already read; the answer does not reveal whether it exists. */
  _checkStoredEvidence(evidence, principal) {
    for (const e of evidence ?? []) {
      if (e.stored && (!e.hash || !this.canReadBlob(principal, e.hash))) fail('not_found', `evidence "${e.title}" is marked stored, but no such document is available to you at this node`);
    }
  }

  /**
   * Sort the obligations of amending terms into kept, added and removed, and check the
   * rules of spec §9.8. `stale` is the error for conditions that depend on the present
   * state: invalid_state when proposing, proposal_stale when accepting.
   */
  _planAmendment(c, terms, stale) {
    const cur = c.terms;
    for (const k of ['provider', 'customer', 'title', 'currency', 'rail']) {
      if (terms[k] !== cur[k]) fail('terms_invalid', `"${k}" cannot be changed by an amendment`);
    }
    for (const k of ['profiles', 'critical', 'links']) {
      if (canonicalize(terms[k] ?? null) !== canonicalize(cur[k] ?? null)) fail('terms_invalid', `"${k}" cannot be changed by an amendment`);
    }
    for (const side of SIDES) {
      const agreed = cur.payout?.[side];
      if (agreed && canonicalize(terms.payout?.[side] ?? null) !== canonicalize(agreed)) fail('terms_invalid', `where and in what the ${side} is paid out cannot be changed by an amendment`);
    }
    if (terms.units > cur.units) fail('terms_invalid', 'an amendment can lower the units a contract holds, not raise them', { units: cur.units });
    const records = new Map(c.obligations.map((o) => [o.id, o]));
    const current = new Map(cur.obligations.map((o) => [o.id, o]));
    const sameButDue = (a, b) => canonicalize({ ...a, due: null }) === canonicalize({ ...b, due: null });
    const kept = [];
    const added = [];
    for (const spec of terms.obligations) {
      if (current.has(spec.id)) {
        if (!sameButDue(spec, current.get(spec.id))) {
          fail('terms_invalid', `obligation "${spec.id}" is changed. An id means one thing for the life of a contract: remove it and add another under a new id (only "due" can change in place)`, { obligation: spec.id });
        }
        kept.push([records.get(spec.id), spec]);
      } else if (records.has(spec.id)) {
        fail('terms_invalid', `obligation id "${spec.id}" was used by an earlier revision of this contract and cannot be used again`, { obligation: spec.id });
      } else added.push(spec);
    }
    if (c.obligations.length + added.length > MAX_OBLIGATIONS) {
      fail('terms_invalid', `a contract has at most ${MAX_OBLIGATIONS} obligations over its whole life, void ones included`, { used: c.obligations.length, added: added.length });
    }
    const keptIds = new Set(kept.map(([o]) => o.id));
    const removed = [];
    for (const spec of cur.obligations) {
      if (keptIds.has(spec.id)) continue;
      const o = records.get(spec.id);
      if (o.state !== 'pending' && o.state !== 'open') fail(stale, `obligation "${o.id}" is ${o.state} and can no longer be removed`, { obligation: o.id, state: o.state });
      removed.push(o);
    }
    const accepted = [];
    for (const hash of terms.amends.accept_deliveries ?? []) {
      const f = findDelivery(c, hash);
      if (!f || !keptIds.has(f.o.id) || f.o.state !== 'delivered' || f.o.deliveries.at(-1) !== f.d) {
        fail(stale, 'accept_deliveries names a delivery that is not awaiting review on a kept obligation', { delivery_hash: hash });
      }
      accepted.push(f);
    }
    return { kept, added, removed, accepted };
  }

  /** An amendment that accepts deliveries is, for those, also the act of their creditor. */
  _checkAcceptedDeliveriesScope(ctx, plan, side) {
    if (!ctx.viaMandate || !plan.accepted.some(({ o }) => o.debtor !== side)) return;
    if (!ctx.mandate.scopes.includes('delivery:review')) fail('scope_missing', 'this amendment accepts a delivery owed to your principal; that needs the scope "delivery:review"', { required: 'delivery:review' });
  }

  /** Whether this node has anything on record that `principal` did, or revoked, under mandate `mid`. */
  _isMandateOf(principal, mid) {
    // Not: "revoked it". A revocation of any id is recorded for anyone, so it proves nothing.
    for (const t of this.state.threads.values()) if (t.proposals.some((p) => p.mandate_id === mid && p.author === principal)) return true;
    for (const c of this.state.contracts.values()) {
      if (c.amendments.some((p) => p.mandate_id === mid && p.author === principal)) return true;
      for (const side of SIDES) {
        if (c[side] !== principal) continue;
        if (mid in c.commit[side] || mid in c.waived[side]) return true;
        if (c.obligations.some((o) => o.debtor === side && o.instructed_by === mid)) return true;
      }
    }
    return false;
  }

  /**
   * The listing as a proposal refers to it: the signed revision and, if the counterparty may read
   * it, the private section. It goes into the contract, so that a later revision or a withdrawn
   * grant cannot take away what the parties agreed about (spec §9.2).
   */
  _cited(rec, counterparty) {
    const seen = rec.grants.has(counterparty) ? rec.private : null;
    // Naming a hash in a private section gives nobody access. Which documents the owner can pass on is settled now.
    return { hash: rec.hash, envelope: rec.envelope, private: seen, passes_on: (seen?.documents ?? []).map((d) => d.hash).filter((h) => this._entitled(rec.owner, h)) };
  }

  _isKnownParty(principal) {
    if (this.state.participants.has(principal)) return true;
    for (const t of this.state.threads.values()) if (t.owner === principal || t.counterparty === principal) return true;
    return false;
  }

  // ───────────────────────────── public (unauthenticated) views ─────────────────────────────

  /** The unsigned listing status record the node signs and serves publicly. Contains no private data by construction. */
  listingStatusRecord(rec, now) {
    const r = {
      ompp: OMPP_VERSION,
      object: 'listing-status',
      node: this.node,
      listing_id: rec.id,
      listing_hash: rec.hash,
      revision: rec.revision,
      owner: rec.owner,
      status: this.listingStatus(rec, now),
      units_available: rec.units_total - rec.units_contracted,
      updated_seq: rec.updated_seq,
      as_of: new Date(now).toISOString(),
      envelope: rec.envelope,
    };
    if (rec.links_checked.length) r.links_checked = rec.links_checked;
    return r;
  }

  // ───────────────────────────── queries (authenticated reads) ─────────────────────────────

  /** Authenticate and authorise a query envelope, then answer it. No state change, nothing journaled. */
  query(env, now) {
    const ctx = this.authenticate(env);
    if (ctx.type !== 'query') fail('unsupported_type', 'only "query" messages go to the query endpoint');
    if (env.aud !== this.node) fail('wrong_audience', 'query is addressed to a different node', { aud: env.aud, node: this.node });
    this.checkTime(env, now);
    this.authorise(ctx, now);
    const errors = this.schemas.validate(BODY('query'), ctx.body);
    if (errors.length) fail('schema_invalid', 'query body is invalid', { errors });
    const q = QUERIES[ctx.body.q];
    return { ctx, result: q.call(this, ctx, ctx.body.params ?? {}, now) };
  }

  /** What a thread says about its listing: nothing, to a party whose invitation was withdrawn (spec §7.7). */
  _listingFor(l, principal, now) {
    const seen = this.canSeeListing(l, principal);
    return { listing_title: seen ? l.body.title : null, listing_status: seen ? this.listingStatus(l, now) : null };
  }

  _threadSummary(t, principal, now) {
    const p = t.proposals.at(-1);
    const l = this.state.listings.get(t.listing_id);
    const sealed = this._sealedUntil(t, l, principal, now);
    // Without the rules of a profile the listing depends on, nobody can say what its proposals may be shown to whom.
    const unreadable = sealed || (principal !== t.counterparty && this._notOffered(l.body));
    return {
      thread_id: t.id, listing_id: t.listing_id, ...this._listingFor(l, principal, now), owner: t.owner, counterparty: t.counterparty,
      proposals: t.proposals.length, contracts: t.contracts, updated_at: t.updated_at,
      latest: unreadable ? null : p && {
        proposal_hash: p.hash, seq: p.seq, author: p.author, status: p.status, terms_hash: p.terms_hash,
        totals: totals(p.envelope.body.terms), valid_until: p.envelope.body.valid_until,
      },
      ...(sealed ? { sealed_until: sealed } : {}),
    };
  }

  _proposalView(p) {
    return {
      proposal_hash: p.hash, seq: p.seq, author: p.author, signer: p.signer, via_mandate: p.mandate_id !== null,
      status: p.status, terms_hash: p.terms_hash, received_at: p.at, checks: p.checks, contract_id: p.contract_id ?? null,
      totals: totals(p.envelope.body.terms), envelope: p.envelope,
    };
  }

  /** The contract record a party sees (spec §9.2). Internal budget bookkeeping is left out. */
  _contractView(c) {
    return {
      id: c.id, host: c.host, listing_id: c.listing_id, thread_id: c.thread_id, provider: c.provider, customer: c.customer,
      status: c.status, revision: c.revision, terms: c.terms, terms_hash: c.terms_hash, proposal_hash: c.proposal_hash,
      proposal: c.proposal, acceptance: c.acceptance, checks: c.checks, revisions: c.revisions, totals: totals(c.terms),
      obligations: c.obligations.map((o) => ({
        ...o.spec, state: o.state, revision_added: o.revision_added, revision_voided: o.revision_voided, open_since: o.open_since,
        deliveries: o.deliveries, attempts: o.attempts, settling: o.state === 'settling' ? o.settling : null,
        instruction: o.settling?.envelope ?? null, settlement: o.settlement, settlement_failures: o.settlement_failures, last_failure: o.last_failure,
      })),
      amendments: c.amendments.map((p) => this._proposalView(p)),
      listing: { listing_hash: c.listing.hash, envelope: c.listing.envelope, private: c.listing.private },
      notices: c.notices, cancellation: c.cancellation, created_at: c.created_at, updated_at: c.updated_at,
    };
  }

  /** Canonical snapshot of all state, for digests and debugging. */
  snapshot() {
    const s = this.state;
    const sorted = (map, f) => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => f(v, k));
    return {
      seq: s.seq,
      participants: sorted(s.participants, (v) => v),
      inquiries: sorted(s.inquiries, (v) => v),
      listings: sorted(s.listings, (v) => ({ ...v, grants: sorted(v.grants, (g, k) => ({ grantee: k, ...g })) })),
      threads: sorted(s.threads, (v) => v),
      contracts: sorted(s.contracts, (v) => v),
      blobs: sorted(s.blobs, (v) => v),
      revoked: sorted(s.revoked, (v, k) => ({ key: k, at: v })),
      messages: sorted(s.messages, (v, k) => ({ key: k, hash: v.hash, receipt_sig: v.receipt.sig.value })),
      events: s.events,
    };
  }

  digest() {
    return hashOf(this.snapshot());
  }
}

// ═════════════════════════════ obligations (spec §8.5, §9.3) ═════════════════════════════

export const SIDES = ['provider', 'customer'];
const OPEN_STATES = ['pending', 'open', 'delivered', 'settling'];
const MAX_OBLIGATIONS = 200; // per contract, over all its revisions (spec §9.8); also the schema's limit for one list
const DAY = 86_400_000;
const other = (side) => (side === 'provider' ? 'customer' : 'provider');
const sideOf = (c, principal) => (c.provider === principal ? 'provider' : 'customer');

/** What `side` owes in money under these terms: fixed amounts and ceilings. */
export function owes(terms, side) {
  let sum = 0;
  for (const o of terms.obligations) if (o.kind === 'pay' && o.debtor === side) sum += o.amount_minor ?? o.up_to_minor;
  return sum;
}

/** The part of what `side` owes that it would have to pay before the other side has delivered anything for it. */
export function unsecured(terms, side, only = (_o) => true) {
  const byId = new Map(terms.obligations.map((o) => [o.id, o]));
  let sum = 0;
  for (const o of terms.obligations) {
    if (o.kind !== 'pay' || o.debtor !== side || !only(o)) continue;
    const secured = (o.after ?? []).some((id) => byId.get(id)?.kind === 'deliver' && byId.get(id).debtor !== side);
    if (!secured) sum += o.amount_minor ?? o.up_to_minor;
  }
  return sum;
}

/** The part of what `side` owes that has an amount, and can therefore be paid. */
const fixed = (terms, side) => owes({ obligations: terms.obligations.filter((o) => o.up_to_minor === undefined) }, side);

/**
 * For an amendment: by how much `side` owes more, and by how much it is owed less. The larger of
 * the change in all and the change in fixed amounts: turning a ceiling into an amount makes it
 * payable, and turning an amount into a ceiling makes it unpayable, though the sum stays.
 */
function deltas(current, next, side) {
  const rise = (s, a, b) => Math.max(0, owes(b, s) - owes(a, s), fixed(b, s) - fixed(a, s));
  return { inc: rise(side, current, next), giveup: rise(other(side), next, current) };
}

export function totals(terms) {
  return { currency: terms.currency, customer_owes_minor: owes(terms, 'customer'), provider_owes_minor: owes(terms, 'provider') };
}

/** Rules on the obligation list that a schema cannot express (spec §8.5). */
function checkObligations(terms) {
  const byId = new Map();
  for (const o of terms.obligations) {
    if (byId.has(o.id)) fail('terms_invalid', `obligation id "${o.id}" is used twice`);
    byId.set(o.id, o);
  }
  for (const o of terms.obligations) {
    for (const id of o.after ?? []) {
      if (id === o.id || !byId.has(id)) fail('terms_invalid', `obligation "${o.id}" comes after "${id}", which is not another obligation of these terms`);
    }
  }
  // no cycle in the after-relation: repeatedly take away what depends on nothing that is left
  const left = new Set(byId.keys());
  for (let progress = true; progress;) {
    progress = false;
    for (const id of [...left]) {
      if (!(byId.get(id).after ?? []).some((a) => left.has(a))) {
        left.delete(id);
        progress = true;
      }
    }
  }
  if (left.size) fail('terms_invalid', 'the order of obligations is circular', { obligations: [...left].sort() });
  for (const side of SIDES) if (!Number.isSafeInteger(owes(terms, side))) fail('terms_invalid', `what the ${side} owes does not fit in an exact integer`);
}

const newObligation = (spec, revision) => ({
  id: spec.id, kind: spec.kind, debtor: spec.debtor, spec, state: 'pending', revision_added: revision, revision_voided: null, open_since: null, touched_seq: 0,
  deliveries: [], attempts: 0, settling: null, settlement: null, settlement_failures: 0, last_failure: null, instructed_by: null,
});

/** Open what can be opened and derive the contract status. Every call belongs to one journal entry, whose time is `at`. */
function refresh(c, at) {
  const state = new Map(c.obligations.map((o) => [o.id, o.state]));
  for (const o of c.obligations) {
    if (o.state !== 'pending') continue;
    if ((o.spec.after ?? []).every((id) => state.get(id) === 'accepted' || state.get(id) === 'settled')) {
      o.state = 'open';
      o.open_since ??= at;
    }
  }
  c.status = c.cancellation ? 'cancelled' : c.obligations.some((o) => OPEN_STATES.includes(o.state)) ? 'active' : 'complete';
  c.updated_at = at;
}

/** The delivery with this hash and the obligation it belongs to. */
function findDelivery(c, hash) {
  for (const o of c.obligations) {
    const d = o.deliveries.find((x) => x.hash === hash);
    if (d) return { o, d };
  }
  return null;
}

const principalOf = (env) => (env.mandate ? env.mandate.principal : env.from);

// ═════════════════════════════ layer 3: business handlers ═════════════════════════════
// Each returns { result, commit(seq, at), effects?, journalSidecar? }.
// Everything before `return` only reads and checks.

const pairOf = (a, b) => [a, b].sort().join('|');

const HANDLERS = {
  'participant.register'(ctx, _sidecar, now, replay) {
    if (!replay && this.policies.registration !== 'open') fail('forbidden', 'registration at this node is closed');
    const existing = this.state.participants.get(ctx.principal);
    return {
      result: { participant: ctx.principal, registered: true },
      commit: (seq, at) => {
        this.state.participants.set(ctx.principal, {
          did: ctx.principal,
          display_name: ctx.body.display_name ?? existing?.display_name ?? null,
          kind: ctx.body.kind ?? existing?.kind ?? null,
          accepts_inquiries: ctx.body.accepts_inquiries ?? existing?.accepts_inquiries ?? true,
          registered_at: existing?.registered_at ?? at,
        });
      },
    };
  },

  /** A question or an answer between two parties. It binds nobody and nothing depends on it (spec §7.8). */
  'inquiry.send'(ctx, _sidecar, _now, replay) {
    const b = ctx.body;
    const P = ctx.principal;
    if (b.recipient === P) fail('invalid_state', 'an inquiry goes to somebody else');
    const key = pairOf(P, b.recipient);
    const talk = this.state.inquiries.get(key);
    const said = talk?.messages ?? [];
    const theirs = said.some((m) => m.sender === b.recipient);
    const p = this.state.participants.get(b.recipient);
    // One answer for "not registered here" and "takes no inquiries". Whoever wrote first can always be answered.
    if (!theirs && !p?.accepts_inquiries) fail('not_found', 'no participant with that key takes inquiries at this node');
    const cited = said.find((m) => m.hash === b.in_reply_to);
    if (b.in_reply_to !== undefined && !cited) fail('not_found', 'no inquiry with that hash exists between the two of you');
    if (b.outcome !== undefined) {
      if (b.about) fail('schema_invalid', 'a message makes a request ("about") or states the outcome of one, not both');
      if (!cited?.envelope.body.about || cited.sender === P) fail('invalid_state', 'an outcome is stated in reply to a request ("about") that the other party made');
    }
    this._checkHandedOver(ctx, b.evidence);
    // The first outcome of each request was asked for, so it does not count as writing on without an answer.
    const first = new Map();
    for (const m of said) if (m.envelope.body.outcome && !first.has(m.envelope.body.in_reply_to)) first.set(m.envelope.body.in_reply_to, m);
    let unanswered = 0;
    for (const m of [...said].reverse()) {
      if (m.sender !== P) break;
      if (first.get(m.envelope.body.in_reply_to) !== m) unanswered++;
    }
    const askedFor = b.outcome !== undefined && !first.has(b.in_reply_to);
    if (!replay && !askedFor && unanswered >= this.policies.max_unanswered_inquiries) fail('limit_exceeded', 'wait for an answer before you write again', { max: this.policies.max_unanswered_inquiries });
    return {
      result: { inquiry_hash: ctx.hash, conversation: 'inq_' + short(sha256(key)) },
      commit: (seq, at) => {
        const t = talk ?? { id: 'inq_' + short(sha256(key)), parties: [P, b.recipient].sort(), messages: [] };
        t.messages.push({ hash: ctx.hash, at, sender: P, signer: ctx.signer, via_mandate: ctx.viaMandate, envelope: ctx.env });
        this.state.inquiries.set(key, t);
        this._emit(ctx, seq, at, 'inquiry.sent', {}, [P, b.recipient]);
      },
    };
  },

  'listing.publish'(ctx, sidecar, now, replay) {
    const b = ctx.body;
    if (!this.state.participants.has(ctx.principal)) fail('registration_required', 'register at this node before publishing here');
    this._checkCategory(ctx, b.category);
    let rec = null;
    if (b.listing_id !== undefined) {
      rec = this._listing(b.listing_id, ctx.principal);
      if (rec.owner !== ctx.principal) fail('forbidden', 'only the owner can revise a listing');
      this._checkCategory(ctx, rec.body.category); // no agent moves a listing into its own field
      if (rec.status === 'withdrawn') fail('invalid_state', 'a withdrawn listing cannot be revised');
      if (b.revision !== rec.revision + 1) fail('revision_conflict', 'revision must be the current revision plus one', { current: rec.revision });
      if (b.side !== rec.body.side) fail('invalid_state', 'the side of a listing cannot change');
      if ((b.visibility ?? 'public') !== (rec.body.visibility ?? 'public')) fail('invalid_state', 'a listing is public or addressed for its whole life; publish a new one instead');
      if (b.units_total < rec.units_contracted) fail('invalid_state', 'units_total cannot go below units already contracted');
    } else if (b.revision !== 1) {
      fail('revision_conflict', 'a new listing starts at revision 1; revisions need listing_id');
    }
    if (ms(b.valid_until) <= now) fail('listing_expired', 'valid_until is in the past');
    if (!replay) this._checkProfiles(b, 'listing', 'listing'); // what a node offers may change; what it recorded may not
    if (!replay) this._checkListingRules(b, rec, ctx, now);
    const linksChecked = this._checkLinks(b.links, ctx.principal);

    let priv = null;
    if (b.private_commitment !== undefined) {
      if (sidecar.private === undefined) fail('commitment_mismatch', 'listing has private_commitment but no private section was sent alongside');
      const errors = this.schemas.validate(BODY('listing.private'), sidecar.private);
      if (errors.length) fail('schema_invalid', 'private section is invalid', { errors: errors.slice(0, 10) });
      let h;
      try {
        h = hashOf(sidecar.private);
      } catch (e) {
        fail('schema_invalid', `private section is not canonicalisable: ${e.message}`);
      }
      if (h !== b.private_commitment) fail('commitment_mismatch', 'private section does not hash to private_commitment');
      priv = sidecar.private;
    } else if (sidecar.private !== undefined) {
      fail('commitment_mismatch', 'a private section was sent but the listing has no private_commitment');
    }

    const id = rec ? rec.id : 'lst_' + short(ctx.hash);
    if (!rec && this.state.listings.has(id)) fail('id_reuse_conflict', 'derived listing id is already in use; send the message again with a new id');
    return {
      result: { listing_id: id, revision: b.revision, listing_hash: ctx.hash },
      journalSidecar: priv ? { private: priv } : undefined,
      commit: (seq, at) => {
        const next = rec ?? {
          id, host: this.node, owner: ctx.principal, status: 'open', closed_reason: null, units_contracted: 0,
          grants: new Map(), access_requests: [], created_at: at,
        };
        Object.assign(next, {
          revision: b.revision, body: b, envelope: ctx.env, hash: ctx.hash, units_total: b.units_total,
          private: priv, links_checked: linksChecked, updated_at: at, updated_seq: seq,
          published_at: at, // of this revision, by this node's clock: the envelope has its signer's, and updated_at moves with every contract
        });
        if (next.status === 'closed' && next.units_total > next.units_contracted) {
          next.status = 'open';
          next.closed_reason = null;
        }
        this.state.listings.set(id, next);
        this._emit(ctx, seq, at, 'listing.published', { listing_id: id }, [next.owner]);
        if (next.status === 'open' && next.units_total === next.units_contracted) {
          next.status = 'closed';
          next.closed_reason = 'exhausted';
          this._closed(next, null, seq, at);
        }
      },
    };
  },

  'listing.withdraw'(ctx) {
    const rec = this._listing(ctx.body.listing_id, ctx.principal);
    if (rec.owner !== ctx.principal) fail('forbidden', 'only the owner can withdraw a listing');
    if (rec.status === 'withdrawn') fail('invalid_state', 'listing is already withdrawn');
    return {
      result: { listing_id: rec.id, status: 'withdrawn' },
      commit: (seq, at) => {
        rec.status = 'withdrawn';
        rec.closed_reason = 'withdrawn';
        rec.updated_at = at;
        rec.updated_seq = seq;
        const others = [...this.state.threads.values()].filter((t) => t.listing_id === rec.id && this.canSeeListing(rec, t.counterparty)).map((t) => t.counterparty);
        this._emit(ctx, seq, at, 'listing.withdrawn', { listing_id: rec.id }, [rec.owner, ...others]);
      },
    };
  },

  'blob.put'(ctx, sidecar, now, replay) {
    const b = ctx.body;
    if (!this._isKnownParty(ctx.principal)) fail('forbidden', 'only registered participants or parties to a negotiation may store documents here');
    let bytes = null;
    if (!replay) {
      if (typeof sidecar.content_b64 !== 'string') fail('blob_mismatch', 'blob.put needs sidecar.content_b64');
      bytes = Buffer.from(sidecar.content_b64, 'base64');
      if (bytes.length > this.policies.max_blob_bytes) fail('too_large', `document exceeds ${this.policies.max_blob_bytes} bytes`);
      if (bytes.length !== b.size) fail('blob_mismatch', 'content length differs from body.size');
      if (sha256(bytes) !== b.hash) fail('blob_mismatch', 'content does not hash to body.hash');
    }
    const existing = this.state.blobs.get(b.hash);
    const described = { media_type: b.media_type, title: b.title ?? null };
    return {
      result: { hash: b.hash, size: b.size, stored: true },
      journalSidecar: undefined, // content lives in the blob store, never in the journal
      before: () => bytes && this.io.putBlob(b.hash, bytes), // on disk before it is on record
      commit: () => {
        if (existing) {
          if (!existing.owners.includes(ctx.principal)) existing.owners.push(ctx.principal);
          existing.described[ctx.principal] = described;
        } else {
          this.state.blobs.set(b.hash, { hash: b.hash, size: b.size, owners: [ctx.principal], described: { [ctx.principal]: described } });
        }
      },
    };
  },

  'access.request'(ctx) {
    const rec = this._listing(ctx.body.listing_id, ctx.principal);
    if (rec.status === 'withdrawn') fail('listing_closed', 'listing is withdrawn');
    if (rec.owner === ctx.principal) fail('invalid_state', 'the owner already has access');
    return {
      result: { listing_id: rec.id, requested: true },
      commit: (seq, at) => {
        rec.access_requests = rec.access_requests.filter((r) => r.from !== ctx.principal);
        rec.access_requests.push({ from: ctx.principal, note: ctx.body.note ?? null, at });
        this._emit(ctx, seq, at, 'access.requested', { listing_id: rec.id }, [rec.owner, ctx.principal]);
      },
    };
  },

  'access.grant'(ctx) {
    const rec = this._listing(ctx.body.listing_id, ctx.principal);
    if (rec.owner !== ctx.principal) fail('forbidden', 'only the owner can grant access');
    if (ctx.body.grantee === rec.owner) fail('invalid_state', 'the owner already has access');
    return {
      result: { listing_id: rec.id, grantee: ctx.body.grantee, granted: true },
      commit: (seq, at) => {
        rec.grants.set(ctx.body.grantee, { at, message_id: ctx.env.id });
        rec.access_requests = rec.access_requests.filter((r) => r.from !== ctx.body.grantee);
        this._emit(ctx, seq, at, 'access.granted', { listing_id: rec.id }, [rec.owner, ctx.body.grantee]);
      },
    };
  },

  'access.revoke'(ctx) {
    const rec = this._listing(ctx.body.listing_id, ctx.principal);
    if (rec.owner !== ctx.principal) fail('forbidden', 'only the owner can revoke access');
    if (!rec.grants.has(ctx.body.grantee)) fail('not_found', 'no such grant');
    return {
      result: { listing_id: rec.id, grantee: ctx.body.grantee, granted: false },
      commit: (seq, at) => {
        rec.grants.delete(ctx.body.grantee);
        this._emit(ctx, seq, at, 'access.revoked', { listing_id: rec.id }, [rec.owner, ctx.body.grantee]);
      },
    };
  },

  'proposal.submit'(ctx, _sidecar, now, replay) {
    const b = ctx.body;
    const terms = b.terms;
    const P = ctx.principal;
    const isAmendment = terms.amends !== undefined;
    const hasListing = b.listing_id !== undefined || b.listing_hash !== undefined || b.thread_id !== undefined;
    if (isAmendment && hasListing) fail('schema_invalid', 'an amendment proposal names its contract in terms.amends and carries no listing_id, listing_hash or thread_id');
    if (!isAmendment && (b.listing_id === undefined || b.listing_hash === undefined)) fail('schema_invalid', 'a proposal needs listing_id and listing_hash, or terms.amends');

    // What every proposal must satisfy, whichever chain it belongs to.
    if (!replay) this._checkRail(terms);
    if (ms(b.valid_until) <= now) fail('proposal_expired', 'valid_until is in the past');
    if (!replay && ms(b.valid_until) > now + this.policies.max_proposal_validity_seconds * 1000) fail('terms_invalid', 'valid_until is too far in the future for this node');
    if (ctx.viaMandate && ms(b.valid_until) > ms(ctx.mandate.expires_at)) fail('constraint_violation', 'a proposal cannot stay valid beyond the mandate that authorises it');
    checkObligations(terms);
    for (const d of terms.documents ?? []) if (!this.canReadBlob(P, d.hash)) fail('not_found', `the terms name the document "${d.title}", but no such document is available to you at this node`);
    if (!replay) this._checkProfiles(terms, 'terms', 'terms');

    let rec = null; // listing
    let thread = null;
    let threadId;
    let contract = null;
    let chain;
    if (isAmendment) {
      contract = this._contractFor(terms.amends.contract_id, P);
      this._checkOneSide(ctx, contract.provider, contract.customer);
      if (ctx.viaMandate && !ctx.mandate.scopes.includes('contract:amend')) fail('scope_missing', 'amending a contract needs the scope "contract:amend"', { required: 'contract:amend' });
      if (contract.status === 'cancelled') fail('invalid_state', 'a cancelled contract cannot be amended', { status: 'cancelled' });
      if (terms.amends.terms_hash !== contract.terms_hash) fail('proposal_stale', 'the amendment refers to terms that are no longer the current ones', { current: contract.terms_hash, revision: contract.revision });
      rec = this.state.listings.get(contract.listing_id);
      thread = this.state.threads.get(contract.thread_id);
      threadId = thread.id;
      chain = contract.amendments;
    } else {
      rec = this._listing(b.listing_id, P);
      const status = this.listingStatus(rec, now);
      if (status === 'expired') fail('listing_expired', 'listing has expired');
      if (status !== 'open') fail('listing_closed', `listing is ${status}`, { status });
      if (b.listing_hash !== rec.hash) fail('listing_revision_mismatch', 'proposal refers to an outdated revision of the listing', { current: rec.hash, revision: rec.revision });
      // Which thread? One per (listing, counterparty). The owner can only write into an existing one.
      if (P === rec.owner) {
        if (!b.thread_id) fail('schema_invalid', 'the listing owner must name the thread_id it is answering');
        thread = this.state.threads.get(b.thread_id);
        if (!thread || thread.listing_id !== rec.id) fail('not_found', 'no such thread on this listing');
        threadId = thread.id;
      } else {
        threadId = 'thr_' + short(sha256(`${rec.id}|${P}`));
        if (b.thread_id && b.thread_id !== threadId) fail('forbidden', 'that thread belongs to another party');
        thread = this.state.threads.get(threadId) ?? null;
      }
      if (thread && !replay) this._checkSealed(thread, P, now);
      chain = thread?.proposals ?? [];
    }
    if (!replay) this._checkOffered(contract ? contract.listing.envelope.body : rec.body);
    // Of what is agreed about, not of what the listing has become since.
    this._checkCategory(ctx, contract ? contract.listing.envelope.body.category : rec.body.category);

    // Proposals need nobody's consent to be recorded, so one party could fill a record alone.
    const mine = chain.filter((p) => p.author === P).length;
    if (!replay && mine >= this.policies.max_proposals_per_chain) {
      fail('limit_exceeded', 'this node records no more proposals from you in this chain', { max: this.policies.max_proposals_per_chain });
    }
    const last = chain.at(-1) ?? null;
    if (b.seq !== chain.length + 1 || b.supersedes !== (last?.hash ?? null)) {
      fail('sequence_conflict', 'proposal does not follow the current latest proposal of its chain', { expected_seq: chain.length + 1, latest: last?.hash ?? null });
    }
    const replacing = last && last.status === 'live' && last.mandate_id === ctx.mandateId ? last.hash : null;

    let side;
    if (isAmendment) {
      side = sideOf(contract, P);
      const plan = this._planAmendment(contract, terms, 'invalid_state');
      this._checkAcceptedDeliveriesScope(ctx, plan, side);
      this._checkAmendmentCommitment(ctx, contract, terms, side, now, replacing);
    } else {
      // Terms must name exactly the two parties, in the roles the listing side implies.
      const counterparty = thread ? thread.counterparty : P;
      const provider = rec.body.side === 'offer' ? rec.owner : counterparty;
      const customer = rec.body.side === 'offer' ? counterparty : rec.owner;
      this._checkOneSide(ctx, provider, customer);
      if (terms.provider !== provider || terms.customer !== customer) {
        fail('terms_invalid', 'terms.provider and terms.customer must be the listing owner and the counterparty in the roles the listing side implies', { provider, customer });
      }
      if (terms.units < 1) fail('terms_invalid', 'a new contract holds at least one unit');
      if (terms.obligations.length === 0) fail('terms_invalid', 'a new contract needs at least one obligation');
      if (terms.units > rec.units_total - rec.units_contracted) fail('insufficient_units', 'not enough units available', { available: rec.units_total - rec.units_contracted });
      if (rec.body.price && terms.currency !== rec.body.price.currency) fail('terms_invalid', `terms must be in ${rec.body.price.currency}, the currency of the listing`);
      this._checkLinks(terms.links, P);
      side = P === terms.provider ? 'provider' : 'customer';
      this._checkNewCommitment(ctx, terms, side, now, replacing);
    }

    const cited = contract ? null : this._cited(rec, thread ? thread.counterparty : P);
    const checks = [...(ctx.recorded?.checks ?? [])];
    for (const [id, own] of replay ? [] : Object.entries(terms.profiles ?? {})) {
      const p = this.profiles.get(id);
      const data = p?.restricts ? terms.profiles[p.restricts] : own;
      const out = p?.onProposal?.({ engine: this, listing: rec, terms, data, ctx, now, contract });
      if (out) checks.push(...out);
    }
    // Rules of the listing the proposal is about: of the one a contract was formed from, for an amendment.
    for (const [p, data] of replay ? [] : this._rules(contract ? contract.listing.envelope.body : rec.body, 'onBid')) {
      const out = p.onBid({ engine: this, listing: rec, data, thread, terms, body: b, ctx, now, contract });
      if (out) checks.push(...out);
    }

    const tHash = termsHash(terms);
    const result = { thread_id: threadId, proposal_hash: ctx.hash, seq: b.seq, terms_hash: tHash };
    if (contract) result.contract_id = contract.id;
    if (checks.length) result.checks = checks;
    return {
      result,
      commit: (seq, at) => {
        const entry = {
          hash: ctx.hash, seq: b.seq, author: P, side, signer: ctx.signer, mandate_id: ctx.mandateId, terms_hash: tHash, status: 'live', checks, at, recorded_seq: seq,
          contract_id: contract?.id ?? null, cited, envelope: ctx.env,
        };
        if (last && last.status === 'live') last.status = 'superseded';
        if (contract) {
          contract.amendments.push(entry);
          this.state.proposals.set(ctx.hash, { thread_id: threadId, contract_id: contract.id, index: contract.amendments.length - 1 });
          this._emit(ctx, seq, at, 'amendment.proposed', { listing_id: rec.id, thread_id: threadId, contract_id: contract.id }, [contract.provider, contract.customer]);
          return;
        }
        const t = thread ?? { id: threadId, listing_id: rec.id, owner: rec.owner, counterparty: P, proposals: [], contracts: [], created_at: at };
        t.proposals.push(entry);
        t.updated_at = at;
        this.state.threads.set(threadId, t);
        this.state.proposals.set(ctx.hash, { thread_id: threadId, contract_id: null, index: t.proposals.length - 1 });
        this._emit(ctx, seq, at, last ? 'proposal.countered' : 'proposal.submitted', { listing_id: rec.id, thread_id: threadId }, [t.owner, t.counterparty]);
      },
    };
  },

  'proposal.withdraw'(ctx, _sidecar, now, replay) {
    const { t, p } = latestLive.call(this, ctx, now, replay);
    if (p.author !== ctx.principal) fail('forbidden', 'only the author can withdraw a proposal');
    if (!replay) this._checkRetract(t, p, ctx, now, 'withdraw');
    return {
      result: { thread_id: t.id, proposal_hash: p.hash, status: 'withdrawn' },
      commit: (seq, at) => {
        p.status = 'withdrawn';
        p.ended_at = at;
        t.updated_at = at;
        this._emit(ctx, seq, at, 'proposal.withdrawn', { listing_id: t.listing_id, thread_id: t.id, ...(p.contract_id ? { contract_id: p.contract_id } : {}) }, [t.owner, t.counterparty]);
      },
    };
  },

  'proposal.decline'(ctx, _sidecar, now, replay) {
    const { t, p } = latestLive.call(this, ctx, now, replay);
    if (p.author === ctx.principal) fail('forbidden', 'you cannot decline your own proposal; withdraw it instead');
    if (!replay) this._checkRetract(t, p, ctx, now, 'decline');
    return {
      result: { thread_id: t.id, proposal_hash: p.hash, status: 'declined' },
      commit: (seq, at) => {
        p.status = 'declined';
        p.ended_at = at;
        t.updated_at = at;
        this._emit(ctx, seq, at, 'proposal.declined', { listing_id: t.listing_id, thread_id: t.id, ...(p.contract_id ? { contract_id: p.contract_id } : {}) }, [t.owner, t.counterparty]);
      },
    };
  },

  'proposal.accept'(ctx, _sidecar, now, replay) {
    const b = ctx.body;
    const P = ctx.principal;
    const t = this._threadFor(b.thread_id, P);
    if (!replay) this._checkSealed(t, P, now);
    const at0 = this.state.proposals.get(b.proposal_hash);
    if (!at0 || at0.thread_id !== t.id) fail('proposal_mismatch', 'no proposal with that hash exists in this thread; it may have been altered');
    const contract = at0.contract_id ? this.state.contracts.get(at0.contract_id) : null;
    const chain = contract ? contract.amendments : t.proposals;
    const p = chain[at0.index];
    if (p.status === 'accepted') fail('already_accepted', 'this proposal was already accepted', { contract_id: p.contract_id });
    const last = chain.at(-1);
    if (p !== last) fail('proposal_stale', 'this proposal has been replaced by a newer one', { latest: last.hash, latest_seq: last.seq });
    if (p.status !== 'live') fail('proposal_not_live', `proposal is ${p.status}`, { status: p.status });
    if (p.author === P) fail('forbidden', 'a proposal can only be accepted by the other party');
    this._checkOneSide(ctx, t.owner, t.counterparty);
    this._checkTwoKeys(ctx, p.signer);
    if (b.terms_hash !== p.terms_hash) fail('proposal_mismatch', 'terms_hash does not match the terms of this proposal');
    const pb = p.envelope.body;
    if (ms(pb.valid_until) <= now) fail('proposal_expired', 'this proposal is past its valid_until', { valid_until: pb.valid_until });
    if (p.mandate_id && this.state.revoked.has(`${p.author}|${p.mandate_id}`)) fail('proposal_not_live', 'the mandate behind this proposal was revoked', { status: 'revoked' });

    const rec = this.state.listings.get(t.listing_id);
    const terms = pb.terms;
    if (!replay) this._checkRail(terms); // what a rail can do may have changed since the proposal
    if (!replay) this._checkOffered((contract ? contract.listing : p.cited).envelope.body);
    // What the listing's rules have to say about an award. An agent that holds "mechanism:award" and not
    // "proposal:accept" can accept only where such a rule decides, never by its own choice.
    const awarding = contract || replay ? [] : this._rules(p.cited.envelope.body, 'onAward');
    if (!replay && ctx.viaMandate && !ctx.mandate.scopes.includes('proposal:accept') && !awarding.some(([x]) => x.decides)) {
      fail('scope_missing', 'the scope "mechanism:award" covers only an acceptance that a mechanism of the listing decides; this one needs "proposal:accept"', { required: 'proposal:accept' });
    }
    if (contract) return acceptAmendment.call(this, ctx, t, rec, contract, p, terms, now);
    // Existing contracts outlive a revoked invitation; new ones need it.
    if (!this.canSeeListing(rec, P)) fail('forbidden', 'this listing is no longer addressed to you');

    const status = this.listingStatus(rec, now);
    if (status === 'expired') fail('listing_expired', 'listing has expired');
    if (status !== 'open') fail('listing_closed', `listing is ${status}`, { status });
    const available = rec.units_total - rec.units_contracted;
    if (terms.units > available) fail('insufficient_units', 'not enough units left', { available, requested: terms.units });
    this._checkCategory(ctx, p.cited.envelope.body.category);
    const side = P === terms.provider ? 'provider' : 'customer';
    this._checkNewCommitment(ctx, terms, side, now, null);
    const awardChecks = [...(ctx.recorded?.checks ?? [])];
    for (const [x, data] of awarding) awardChecks.push(...x.onAward({ engine: this, listing: rec, data, thread: t, proposal: p, ctx, now }));
    const checks = [...p.checks, ...awardChecks];

    const contractId = 'ctr_' + short(ctx.hash);
    if (this.state.contracts.has(contractId)) fail('id_reuse_conflict', 'derived contract id is already in use; send the message again with a new id');
    const closes = terms.units === available;
    return {
      result: { contract_id: contractId, thread_id: t.id, terms_hash: p.terms_hash, revision: 1, status: 'active', listing_status: closes ? 'closed' : 'open', ...(awardChecks.length ? { checks: awardChecks } : {}) },
      commit: (seq, at) => {
        p.status = 'accepted';
        p.contract_id = contractId;
        t.contracts.push(contractId);
        t.updated_at = at;
        const c = {
          id: contractId, host: this.node, listing_id: rec.id, thread_id: t.id, provider: terms.provider, customer: terms.customer,
          status: 'active', revision: 1, terms, terms_hash: p.terms_hash, proposal_hash: p.hash, proposal: p.envelope, acceptance: ctx.env, checks,
          revisions: [{ revision: 1, terms_hash: p.terms_hash, proposal_hash: p.hash, proposal: p.envelope, acceptance: ctx.env, checks, at }],
          listing: p.cited, obligations: terms.obligations.map((spec) => newObligation(spec, 1)), amendments: [], notices: [],
          commit: { provider: {}, customer: {} }, waived: { provider: {}, customer: {} }, cancellation: null, created_at: at, updated_at: at,
        };
        // Each side's commitment is attributed to the mandate it was signed under, if any.
        for (const [s, mid] of [[p.side, p.mandate_id], [side, ctx.mandateId]]) if (mid && owes(terms, s) > 0) c.commit[s][mid] = owes(terms, s);
        refresh(c, at);
        this.state.contracts.set(contractId, c);
        rec.units_contracted += terms.units;
        rec.updated_seq = seq;
        rec.updated_at = at;
        this._emit(ctx, seq, at, 'contract.formed', { listing_id: rec.id, thread_id: t.id, contract_id: contractId }, [t.owner, t.counterparty]);
        if (closes) {
          rec.status = 'closed';
          rec.closed_reason = 'exhausted';
          this._closed(rec, t.id, seq, at);
        }
      },
    };
  },

  'contract.cancel'(ctx, _sidecar, now) {
    const b = ctx.body;
    const c = this._contractFor(b.contract_id, ctx.principal);
    this._checkOneSide(ctx, c.provider, c.customer);
    const by = c.terms.cancellation.by;
    if (by !== 'either' && by !== sideOf(c, ctx.principal)) fail('forbidden', 'the terms of this contract do not give you a right to cancel it', { cancellation: c.terms.cancellation });
    if (b.terms_hash !== c.terms_hash) fail('invalid_state', 'terms_hash is not the current terms of the contract', { current: c.terms_hash, revision: c.revision });
    if (c.status !== 'active') fail('invalid_state', `a contract can only be cancelled while active; it is ${c.status}`, { status: c.status });
    const until = c.terms.cancellation.until;
    if (until !== undefined && now >= ms(until)) fail('invalid_state', 'the time agreed for cancelling has passed', { until });
    const done = c.obligations.find((o) => o.state === 'accepted' || o.state === 'settled' || o.state === 'settling');
    if (done) fail('invalid_state', 'something has already been accepted or paid under this contract; it can only be ended by an amendment', { obligation: done.id, state: done.state });
    return {
      result: { contract_id: c.id, status: 'cancelled' },
      commit: (seq, at) => {
        for (const o of c.obligations) {
          if (o.state === 'void') continue;
          for (const d of o.deliveries) if (d.status === 'submitted') d.status = 'void';
          o.state = 'void';
          o.revision_voided = c.revision;
          o.touched_seq = seq;
        }
        c.cancellation = { by: ctx.principal, at, envelope: ctx.env };
        refresh(c, at);
        const rec = this.state.listings.get(c.listing_id);
        rec.units_contracted -= c.terms.units;
        if (rec.status === 'closed' && rec.closed_reason === 'exhausted' && rec.units_contracted < rec.units_total) {
          rec.status = 'open';
          rec.closed_reason = null;
        }
        rec.updated_seq = seq;
        rec.updated_at = at;
        this._emit(ctx, seq, at, 'contract.cancelled', { listing_id: c.listing_id, thread_id: c.thread_id, contract_id: c.id }, [c.provider, c.customer]);
      },
    };
  },

  'contract.notice'(ctx, _sidecar, _now, replay) {
    const b = ctx.body;
    const P = ctx.principal;
    const c = this._contractFor(b.contract_id, P);
    this._checkOneSide(ctx, c.provider, c.customer);
    if (b.obligation !== undefined && !c.obligations.some((o) => o.id === b.obligation)) fail('not_found', `no revision of this contract has an obligation "${b.obligation}"`);
    if (b.delivery_hash !== undefined && !findDelivery(c, b.delivery_hash)) fail('not_found', 'no delivery with that hash exists in this contract');
    this._checkStoredEvidence(b.evidence, P);
    const mine = c.notices.filter((n) => n.principal === P).length;
    if (!replay && mine >= this.policies.max_notices_per_contract) fail('limit_exceeded', 'this node records no more notices from you on this contract', { max: this.policies.max_notices_per_contract });
    return {
      result: { contract_id: c.id, notice_hash: ctx.hash, number: mine + 1 },
      commit: (seq, at) => {
        c.notices.push({ hash: ctx.hash, at, revision: c.revision, principal: P, signer: ctx.signer, via_mandate: ctx.viaMandate, envelope: ctx.env });
        c.updated_at = at;
        this._emit(ctx, seq, at, 'contract.notice', { listing_id: c.listing_id, thread_id: c.thread_id, contract_id: c.id }, [c.provider, c.customer]);
      },
    };
  },

  'delivery.submit'(ctx, _sidecar, _now, replay) {
    const b = ctx.body;
    const P = ctx.principal;
    const c = this._contractFor(b.contract_id, P);
    const o = c.obligations.find((x) => x.id === b.obligation);
    if (!o || o.kind !== 'deliver') fail('not_found', `this contract has no deliver obligation "${b.obligation}"`);
    if (sideOf(c, P) !== o.debtor) fail('forbidden', 'only the debtor of an obligation can deliver it');
    this._checkOneSide(ctx, c.provider, c.customer);
    if (o.state !== 'open') fail('invalid_state', `obligation "${o.id}" is ${o.state}; only an open obligation can be delivered`, { obligation: o.id, state: o.state });
    this._checkStoredEvidence(b.evidence, P);
    // An attestation belongs to a profile of the contract. Anywhere else nobody checks it, and it must not look as if somebody had.
    const stray = Object.keys(b.profiles ?? {}).find((id) => !Object.hasOwn(c.terms.profiles ?? {}, id));
    if (stray) fail('schema_invalid', `the terms of this contract have no profile ${stray}, so a delivery cannot carry data for it`, { profile: stray });
    // Terms that name a profile as critical are terms whose rules have to apply. A node that does not offer the
    // profile (any more) cannot apply them, so it records no delivery under them: its rules would silently not apply.
    const gone = replay ? undefined : this._notOffered(c.terms);
    if (gone) fail('unsupported_critical_profile', `the terms of this contract depend on profile ${gone}, which this node does not offer: no delivery is recorded under them here`, { profile: gone });
    for (const [id, own] of replay ? [] : Object.entries(c.terms.profiles ?? {})) {
      const profile = this.profiles.get(id);
      if (!profile) continue;
      // A restricting profile looks at the delivery data of the profile it restricts.
      const base = profile.restricts ?? id;
      const given = b.profiles?.[base];
      if (given !== undefined && profile.parts.includes('delivery')) {
        const errors = this.schemas.validate(`${id}#/$defs/delivery`, given);
        if (errors.length) fail('schema_invalid', `delivery data does not satisfy profile ${id}`, { profile: id, errors: errors.slice(0, 10) });
      }
      profile.onDelivery?.({ engine: this, contract: c, obligation: o, termsData: profile.restricts ? c.terms.profiles[base] : own, data: given, ctx });
    }
    return {
      result: { contract_id: c.id, obligation: o.id, delivery_hash: ctx.hash, state: 'delivered', attempt: o.deliveries.length + 1 },
      commit: (seq, at) => {
        o.deliveries.push({
          hash: ctx.hash, at, revision: c.revision, terms_hash: c.terms_hash, signer: ctx.signer, via_mandate: ctx.viaMandate, status: 'submitted',
          envelope: ctx.env, review: null, accepted_by: null, lapse: null, amendment: null,
        });
        o.state = 'delivered';
        o.touched_seq = seq;
        refresh(c, at);
        this._emit(ctx, seq, at, 'delivery.submitted', { listing_id: c.listing_id, thread_id: c.thread_id, contract_id: c.id }, [c.provider, c.customer]);
      },
    };
  },

  'delivery.accept'(ctx) {
    const { c, o, d } = awaitingReview.call(this, ctx, 'creditor');
    const stillOpen = c.obligations.some((x) => x !== o && OPEN_STATES.includes(x.state));
    return {
      result: { contract_id: c.id, obligation: o.id, delivery_hash: d.hash, state: 'accepted', contract_status: stillOpen ? 'active' : 'complete' },
      commit: (seq, at) => {
        d.status = 'accepted';
        d.review = ctx.env;
        d.accepted_by = 'creditor';
        o.state = 'accepted';
        o.touched_seq = seq;
        refresh(c, at);
        this._emit(ctx, seq, at, 'delivery.accepted', { listing_id: c.listing_id, thread_id: c.thread_id, contract_id: c.id }, [c.provider, c.customer]);
      },
    };
  },

  'delivery.reject'(ctx) {
    const { c, o, d } = awaitingReview.call(this, ctx, 'creditor');
    return {
      result: { contract_id: c.id, obligation: o.id, delivery_hash: d.hash, state: 'open' },
      commit: (seq, at) => {
        d.status = 'rejected';
        d.review = ctx.env;
        o.state = 'open';
        o.touched_seq = seq;
        refresh(c, at);
        this._emit(ctx, seq, at, 'delivery.rejected', { listing_id: c.listing_id, thread_id: c.thread_id, contract_id: c.id }, [c.provider, c.customer]);
      },
    };
  },

  'delivery.lapse'(ctx, _sidecar, now) {
    const { c, o, d } = awaitingReview.call(this, ctx, 'debtor');
    const days = o.spec.review_days;
    if (days === undefined) fail('invalid_state', `the terms give obligation "${o.id}" no review period, so its delivery cannot be accepted by lapse`, { obligation: o.id });
    const admissible = ms(d.at) + days * DAY;
    if (now < admissible) fail('invalid_state', 'the agreed review period has not passed yet', { obligation: o.id, admissible_at: new Date(admissible).toISOString() });
    const stillOpen = c.obligations.some((x) => x !== o && OPEN_STATES.includes(x.state));
    return {
      result: { contract_id: c.id, obligation: o.id, delivery_hash: d.hash, state: 'accepted', accepted_by: 'lapse', contract_status: stillOpen ? 'active' : 'complete' },
      commit: (seq, at) => {
        d.status = 'accepted';
        d.lapse = ctx.env;
        d.accepted_by = 'lapse';
        o.state = 'accepted';
        o.touched_seq = seq;
        refresh(c, at);
        this._emit(ctx, seq, at, 'delivery.lapsed', { listing_id: c.listing_id, thread_id: c.thread_id, contract_id: c.id }, [c.provider, c.customer]);
      },
    };
  },

  'settlement.instruct'(ctx, _sidecar, now) {
    const b = ctx.body;
    const P = ctx.principal;
    const c = this._contractFor(b.contract_id, P);
    const o = c.obligations.find((x) => x.id === b.obligation);
    if (!o || o.kind !== 'pay') fail('not_found', `this contract has no pay obligation "${b.obligation}"`);
    const side = sideOf(c, P);
    if (side !== o.debtor) fail('forbidden', 'only the debtor of a payment can instruct it');
    this._checkOneSide(ctx, c.provider, c.customer);
    if (o.state !== 'open') fail('invalid_state', `obligation "${o.id}" is ${o.state}; only an open payment can be instructed`, { obligation: o.id, state: o.state });
    if (o.spec.amount_minor === undefined) fail('invalid_state', `obligation "${o.id}" is a ceiling, not an amount; the parties agree the amount by an amendment`, { obligation: o.id });
    if (b.amount.currency !== c.terms.currency || b.amount.amount_minor !== o.spec.amount_minor) {
      fail('amount_mismatch', 'amount must equal the amount of the obligation', { amount: { currency: c.terms.currency, amount_minor: o.spec.amount_minor } });
    }
    this._checkInstruction(ctx, c, side, o, now);
    return {
      result: { contract_id: c.id, obligation: o.id, state: 'settling', rail: c.terms.rail, attempt: o.attempts + 1 },
      effects: [{ op: 'settle', contract_id: c.id, obligation: o.id }],
      commit: (seq, at) => {
        o.state = 'settling';
        o.attempts += 1;
        o.instructed_by = ctx.mandateId;
        // Everything the rail adapter will be given is fixed here, with the instruction (spec §9.6).
        o.settling = {
          instruction: ctx.hash, terms_hash: c.terms_hash, amount: { currency: c.terms.currency, amount_minor: o.spec.amount_minor },
          payer: c[o.debtor], payee: c[other(o.debtor)], rail: c.terms.rail, at, envelope: ctx.env,
        };
        const payout = c.terms.payout?.[other(o.debtor)];
        if (payout) o.settling.payout = payout;
        o.touched_seq = seq;
        refresh(c, at);
        this._emit(ctx, seq, at, 'settlement.instructed', { listing_id: c.listing_id, thread_id: c.thread_id, contract_id: c.id }, [c.provider, c.customer]);
      },
    };
  },

  'mandate.revoke'(ctx) {
    const key = `${ctx.principal}|${ctx.body.mandate_id}`;
    return {
      result: { mandate_id: ctx.body.mandate_id, revoked: true },
      commit: (seq, at) => {
        if (!this.state.revoked.has(key)) this.state.revoked.set(key, at);
      },
    };
  },
};

/** Acceptance of an amendment proposal (spec §9.8, rules A1–A4). */
function acceptAmendment(ctx, t, rec, c, p, terms, now) {
  const P = ctx.principal;
  if (ctx.viaMandate && !ctx.mandate.scopes.includes('contract:amend')) fail('scope_missing', 'accepting an amendment needs the scope "contract:amend"', { required: 'contract:amend' });
  if (c.status === 'cancelled' || terms.amends.terms_hash !== c.terms_hash) fail('proposal_stale', 'the contract has changed since this amendment was proposed', { status: c.status, current: c.terms_hash });
  const plan = this._planAmendment(c, terms, 'proposal_stale');
  const touched = plan.removed.find((o) => o.touched_seq > p.recorded_seq);
  if (touched) fail('proposal_stale', `something was recorded for obligation "${touched.id}" after this amendment was proposed`, { obligation: touched.id });
  const side = sideOf(c, P);
  this._checkAcceptedDeliveriesScope(ctx, plan, side);
  this._checkCategory(ctx, c.listing.envelope.body.category);
  this._checkAmendmentCommitment(ctx, c, terms, side, now, null);
  const revision = c.revision + 1;
  return {
    result: { contract_id: c.id, thread_id: t.id, terms_hash: p.terms_hash, revision },
    commit: (seq, at) => {
      p.status = 'accepted';
      t.updated_at = at;
      // Attribute what each side newly owes, or gives up, to the mandate it signed under.
      for (const [s, mid] of [[p.side, p.mandate_id], [side, ctx.mandateId]]) {
        if (!mid) continue;
        const d = deltas(c.terms, terms, s);
        if (d.inc > 0) c.commit[s][mid] = (c.commit[s][mid] ?? 0) + d.inc;
        if (d.giveup > 0) c.waived[s][mid] = (c.waived[s][mid] ?? 0) + d.giveup;
      }
      const unitsReturned = c.terms.units - terms.units;
      Object.assign(c, { revision, terms, terms_hash: p.terms_hash, proposal_hash: p.hash, proposal: p.envelope, acceptance: ctx.env, checks: p.checks });
      c.revisions.push({ revision, terms_hash: p.terms_hash, proposal_hash: p.hash, proposal: p.envelope, acceptance: ctx.env, checks: p.checks, at });
      for (const o of plan.removed) {
        o.state = 'void';
        o.revision_voided = revision;
        o.touched_seq = seq;
      }
      for (const [o, spec] of plan.kept) o.spec = spec; // identical except, possibly, `due`
      for (const spec of plan.added) c.obligations.push(newObligation(spec, revision));
      for (const { o, d } of plan.accepted) {
        d.status = 'accepted';
        d.accepted_by = 'amendment';
        d.amendment = p.hash;
        o.state = 'accepted';
        o.touched_seq = seq;
      }
      refresh(c, at);
      if (unitsReturned > 0) {
        rec.units_contracted -= unitsReturned;
        if (rec.status === 'closed' && rec.closed_reason === 'exhausted') {
          rec.status = 'open';
          rec.closed_reason = null;
        }
        rec.updated_seq = seq;
        rec.updated_at = at;
      }
      this._emit(ctx, seq, at, 'contract.amended', { listing_id: c.listing_id, thread_id: c.thread_id, contract_id: c.id }, [c.provider, c.customer]);
    },
  };
}

function latestLive(ctx, now, replay) {
  const t = this.state.threads.get(ctx.body.thread_id);
  if (!t || (t.owner !== ctx.principal && t.counterparty !== ctx.principal)) fail('forbidden', 'no such thread, or you are not a party to it');
  if (!replay) this._checkSealed(t, ctx.principal, now);
  const at = this.state.proposals.get(ctx.body.proposal_hash);
  if (!at || at.thread_id !== t.id) fail('proposal_mismatch', 'no proposal with that hash exists in this thread');
  const chain = at.contract_id ? this.state.contracts.get(at.contract_id).amendments : t.proposals;
  const p = chain[at.index];
  if (p !== chain.at(-1)) fail('proposal_stale', 'this proposal has been replaced by a newer one', { latest: chain.at(-1).hash });
  if (p.status !== 'live') fail('proposal_not_live', `proposal is ${p.status}`, { status: p.status });
  this._checkOneSide(ctx, t.owner, t.counterparty);
  return { t, p };
}

/** The delivery a review or lapse message names, checked to be the one awaiting review, and that the sender is the right party. */
function awaitingReview(ctx, role) {
  const c = this.state.contracts.get(ctx.body.contract_id);
  if (!c || (c.provider !== ctx.principal && c.customer !== ctx.principal)) fail('forbidden', 'no such contract, or you are not a party to it');
  const f = findDelivery(c, ctx.body.delivery_hash);
  if (!f) fail('not_found', 'no delivery with that hash exists in this contract');
  const { o, d } = f;
  const mySide = sideOf(c, ctx.principal);
  if (role === 'creditor' && mySide === o.debtor) fail('forbidden', 'only the creditor of an obligation can accept or reject its delivery');
  this._checkOneSide(ctx, c.provider, c.customer);
  if (role === 'creditor') this._checkTwoKeys(ctx, d.signer);
  if (role === 'debtor' && mySide !== o.debtor) fail('forbidden', 'only the party that delivered can invoke the lapse of the review period');
  if (o.state !== 'delivered' || o.deliveries.at(-1) !== d) fail('invalid_state', `that delivery is not awaiting review; obligation "${o.id}" is ${o.state}`, { obligation: o.id, state: o.state });
  return { c, o, d };
}

// ═════════════════════════════ queries ═════════════════════════════

function contractSummary(c) {
  const live = c.amendments.at(-1);
  return {
    contract_id: c.id, listing_id: c.listing_id, thread_id: c.thread_id, title: c.terms.title, provider: c.provider, customer: c.customer,
    status: c.status, revision: c.revision, terms_hash: c.terms_hash, totals: totals(c.terms),
    obligations: c.obligations.filter((o) => o.state !== 'void').map((o) => ({
      id: o.id, kind: o.kind, debtor: o.debtor, state: o.state, what: o.spec.what ?? null, amount_minor: o.spec.amount_minor ?? null, up_to_minor: o.spec.up_to_minor ?? null,
    })),
    notices: c.notices.length, open_amendment: live && live.status === 'live' ? live.hash : null,
    created_at: c.created_at, updated_at: c.updated_at,
  };
}

const need = (params, name) => (typeof params[name] === 'string' ? params[name] : fail('schema_invalid', `query needs params.${name}`));

const QUERIES = {
  whoami(ctx) {
    const p = this.state.participants.get(ctx.principal);
    return {
      node: this.node, principal: ctx.principal, signer: ctx.signer, via_mandate: ctx.viaMandate, mandate_id: ctx.mandateId,
      registered: Boolean(p), display_name: p?.display_name ?? null,
    };
  },

  'listings.mine'(ctx, _params, now) {
    const items = [];
    for (const l of this.state.listings.values()) {
      if (l.owner !== ctx.principal) continue;
      items.push({
        ...this.listingStatusRecord(l, now),
        private: l.private,
        grants: [...l.grants.entries()].map(([grantee, g]) => ({ grantee, at: g.at })),
        access_requests: l.access_requests,
      });
    }
    return { items };
  },

  'inquiries.list'(ctx, params) {
    const items = [];
    for (const t of this.state.inquiries.values()) {
      if (!t.parties.includes(ctx.principal) || (params.with && !t.parties.includes(params.with))) continue;
      items.push({ conversation: t.id, with: t.parties.find((p) => p !== ctx.principal), messages: t.messages });
    }
    return { items };
  },

  /** Addressed listings this principal may see here without owning them: the only place they are ever shown. */
  'listings.addressed'(ctx, _params, now) {
    const items = [];
    for (const l of this.state.listings.values()) {
      if (l.body.visibility === 'addressed' && l.owner !== ctx.principal && l.grants.has(ctx.principal)) items.push({ $sign: this.listingStatusRecord(l, now) });
    }
    return { items };
  },

  'listing.private'(ctx, params, now) {
    const l = this.state.listings.get(need(params, 'listing_id'));
    // One answer for "no listing", "no private part" and "no grant".
    if (!l || !l.private || (l.owner !== ctx.principal && !l.grants.has(ctx.principal))) {
      fail('forbidden', 'no private section is available to you for this listing');
    }
    // With the owner-signed listing, so that the reader can check the commitment without trusting this node.
    return { listing_id: l.id, private_commitment: l.body.private_commitment, private: l.private, record: { $sign: this.listingStatusRecord(l, now) } };
  },

  'access.list'(ctx, params) {
    const l = this.state.listings.get(need(params, 'listing_id'));
    if (!l || l.owner !== ctx.principal) fail('forbidden', 'only the owner can list access to a listing');
    return {
      listing_id: l.id,
      grants: [...l.grants.entries()].map(([grantee, g]) => ({ grantee, at: g.at })),
      requests: l.access_requests,
    };
  },

  'threads.list'(ctx, params, now) {
    const items = [];
    for (const t of this.state.threads.values()) {
      if (t.owner !== ctx.principal && t.counterparty !== ctx.principal) continue;
      if (params.listing_id && t.listing_id !== params.listing_id) continue;
      items.push(this._threadSummary(t, ctx.principal, now));
    }
    return { items };
  },

  'thread.get'(ctx, params, now) {
    const t = this.state.threads.get(need(params, 'thread_id'));
    if (!t || (t.owner !== ctx.principal && t.counterparty !== ctx.principal)) fail('forbidden', 'no such thread, or you are not a party to it');
    const l = this.state.listings.get(t.listing_id);
    this._checkSealed(t, ctx.principal, now);
    if (ctx.principal !== t.counterparty) this._checkOffered(l.body);
    return {
      thread_id: t.id, listing_id: t.listing_id, listing_hash: this.canSeeListing(l, ctx.principal) ? l.hash : null, ...this._listingFor(l, ctx.principal, now), side: l.body.side,
      owner: t.owner, counterparty: t.counterparty, contracts: t.contracts,
      proposals: t.proposals.map((p) => this._proposalView(p)),
    };
  },

  /** What a mechanism of a listing has come to, for its owner and for everybody with a thread on it (spec §10.7). */
  'mechanism.result'(ctx, params, now) {
    const l = this.state.listings.get(need(params, 'listing_id'));
    const party = l && (l.owner === ctx.principal || this.state.threads.has('thr_' + short(sha256(`${l.id}|${ctx.principal}`))));
    const [rule] = party ? this._rules(l.body, 'result') : [];
    if (!rule) fail('forbidden', 'no result of a mechanism is available to you for this listing');
    const [p, data] = rule;
    const stated = p.result({ engine: this, listing: l, data, ctx, now });
    return { record: { $sign: { ompp: OMPP_VERSION, object: 'mechanism-result', node: this.node, profile: p.id, listing_id: l.id, listing_hash: l.hash, ...stated, as_of: new Date(now).toISOString() } } };
  },

  'contracts.list'(ctx) {
    const items = [];
    for (const c of this.state.contracts.values()) {
      if (c.provider === ctx.principal || c.customer === ctx.principal) items.push(contractSummary(c));
    }
    return { items };
  },

  'contract.get'(ctx, params) {
    const c = this.state.contracts.get(need(params, 'contract_id'));
    if (!c || (c.provider !== ctx.principal && c.customer !== ctx.principal)) fail('forbidden', 'no such contract, or you are not a party to it');
    return this._contractView(c);
  },

  'events.list'(ctx, params) {
    const after = Number.isSafeInteger(params.after) ? params.after : 0;
    const limit = Math.min(Number.isSafeInteger(params.limit) ? params.limit : 200, 500);
    const items = [];
    for (const [i, e] of this.state.events.entries()) {
      if (e.seq <= after || !e.audience.includes(ctx.principal)) continue;
      const { audience, ...rest } = e; // eslint-disable-line no-unused-vars
      items.push(rest);
      // One message can cause two events with the same number: a page never ends between them.
      if (items.length >= limit && this.state.events[i + 1]?.seq !== e.seq) break;
    }
    return { items, next: items.length ? items.at(-1).seq : after, head: this.state.seq };
  },

  'blob.get'(ctx, params) {
    const hash = need(params, 'hash');
    if (!this.canReadBlob(ctx.principal, hash)) fail('forbidden', 'no such document, or you have no access to it');
    const b = this.state.blobs.get(hash);
    return { hash: b.hash, size: b.size, ...this._describedFor(ctx.principal, b), $blob: true };
  },

  'relay.status'(_ctx, params) {
    return { $relay: true, message_id: need(params, 'message_id') }; // filled in by the node, which owns the relay table
  },

  /** Nodes this one exchanges listings with: where a participant's client can ask for listings addressed to it. */
  'peers.list'(ctx) {
    if (!this.state.participants.has(ctx.principal)) fail('registration_required', 'only participants registered here are told its peers');
    return { $peers: true }; // filled in by the node, which owns the peer table
  },

  'mandate.usage'(ctx, params, now) {
    const mid = ctx.mandateId ?? need(params, 'mandate_id');
    // Only the agent itself, or the principal of something recorded under that mandate here, is told (spec §13.3).
    if (!ctx.mandateId && !this._isMandateOf(ctx.principal, mid)) fail('forbidden', 'no such mandate at this node, or it is not yours');
    return { mandate_id: mid, committed_minor: this.committed(mid, now), limits: ctx.mandate?.limits ?? null, revoked: this.state.revoked.has(`${ctx.principal}|${mid}`) };
  },
};

export { OmppError };
