// An OMPP node: engine + journal + document store + relay + peer index.
// No HTTP here (see server.js); everything is callable in-process.

import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Engine, emptyState } from './engine.js';
import { Journal, JournalError } from './journal.js';
import { RAILS } from './rails.js';
import { Key } from '../core/keys.js';
import { loadSpecSchemas } from '../core/schema.js';
import { canonicalize, sha256 } from '../core/canonical.js';
import { OMPP_VERSION, signObject, verifyObject, contentHash, parseTime, findImpossibleTime, authorityProblems, sameAddress } from '../core/envelope.js';
import { OmppError, fail } from '../core/errors.js';
import { fetchRetry } from '../core/http.js';
import { writeWhole, lockDirectory } from './files.js';
import { summarise } from '../core/listing.js';
import { loadProfiles, ruleSet } from '../profiles/index.js';
import { schemaId, bodyRef } from '../core/ids.js';
import { receiptProblems } from '../core/payout.js';

const iso = (t) => new Date(t).toISOString();
export const SOFTWARE = { name: 'ompp-reference-node', version: '0.1.1' };

export class OmppNode {
  /**
   * The questions a node of this class asks whoever runs it, by the names of the options: so that code which relies
   * on one being asked can make sure of it, and need not find out by what a node lets through.
   */
  static ASKS = Object.freeze(['admit', 'shows']);

  /**
   * @param {object} o
   * @param {string} o.dataDir            directory for key, journal, documents, peer index
   * @param {string} o.name               human-readable marketplace name
   * @param {string} o.url                public base URL of this node
   * @param {string} [o.description]
   * @param {Array<string|{url:string,did?:string}>} [o.peers]
   * @param {string[]} [o.profileDirs]    directories of the profiles to offer; without any, the node offers none
   * @param {Array<{interface: string, profiles: Record<string, any>}>} [o.rules]   rule code for those of them that declare rules (src/profiles/index.js). It runs inside the node: only the operator names it
   * @param {any} [o.policies]
   * @param {any} [o.rails]            rail id -> adapter (defaults to the simulated rail)
   * @param {() => number} [o.clock]
   * @param {typeof fetch} [o.fetchImpl]
   * @param {number} [o.relayIntervalMs]  0 disables the background pump
   * @param {number} [o.syncIntervalMs]   0 disables background peer sync
   * @param {(...a: any[]) => void} [o.log]
   * @param {any} [o.key]
   * @param {number} [o.relayTimeoutMs]
   * @param {number} [o.syncTimeoutMs]
   * @param {(ctx: any, more: {sidecar: any, now: number}) => (OmppError|null|undefined)} [o.admit]  what whoever runs this node
   *   does not take. Asked about each new message for this node once it is authentic, authorised and valid, and before
   *   anything is recorded. It gives the refusal, or nothing, at once (no promise), and can allow nothing that the protocol
   *   refuses. Any other answer, an exception, or a change to the message refuses it as an internal error. It is not
   *   asked about what is on record already: a journal can always be read again, whatever the operator takes today.
   * @param {(record: any, origin: 'local'|'peer', where: 'search'|'lookup'|'feed'|'addressed') => boolean} [o.shows]  whether a
   *   listing is shown now to anybody but its owner: asked each time somebody searches, looks one up or reads the feed, about
   *   this node's own listings and those of peers, and each time an invited party reads one or its private section.
   */
  constructor(o) {
    this.o = o;
    this.dataDir = o.dataDir;
    this.name = o.name;
    this.url = o.url.replace(/\/+$/, '');
    this.description = o.description ?? '';
    // Time never runs backwards for a node: what had expired by the last entry on record stays expired,
    // also when the machine's clock is set back (spec §15). Only an entry counts: a wrong clock that
    // was merely looked at leaves nothing behind.
    this.latest = 0;
    this.clock = () => Math.max(this.latest, (o.clock ?? Date.now)());
    this.fetch = o.fetchImpl ?? fetch;
    this.log = o.log ?? (() => {});
    this.rails = o.rails ?? RAILS;
    this.relay = new Map(); // `${from}|${id}` -> relay record
    this.inFlight = new Map();
    this.fed = { peers: {}, index: {} };
    this.timers = [];
    this.closed = false;
    /** @type {any} */
    this.unlock = undefined; // set by open(): gives the data directory back
  }

  static open(o) {
    const n = new OmppNode(o);
    mkdirSync(join(n.dataDir, 'blobs'), { recursive: true });
    n.unlock = lockDirectory(n.dataDir);
    try {
      n.#load();
    } catch (e) {
      n.close();
      throw e;
    }
    return n;
  }

  #load() {
    const keyFile = join(this.dataDir, 'node-key.json');
    if (existsSync(keyFile)) this.key = Key.fromJSON(JSON.parse(readFileSync(keyFile, 'utf8')));
    else {
      this.key = this.o.key ?? Key.generate(); // o.key: only for reproducible simulations
      writeWhole(keyFile, JSON.stringify(this.key.exportSecret(), null, 2), { mode: 0o600 });
    }
    this.did = this.key.did;
    this.schemas = loadSpecSchemas();
    this.profiles = loadProfiles(this.schemas, this.o.profileDirs ?? [], this.log, ruleSet(this.o.rules));
    this.engine = new Engine({
      node: this.did, schemas: this.schemas, profiles: this.profiles, rails: Object.keys(this.rails), capabilities: this.#capabilities(), policies: this.o.policies,
      io: { putBlob: (hash, bytes) => this.#putBlob(hash, bytes) },
    });

    this.journal = new Journal(join(this.dataDir, 'journal.jsonl'), this.did);
    const { entries, recovered } = this.journal.load();
    if (recovered) this.log(`journal: discarded ${recovered} bytes of an unfinished write`);
    for (const e of entries) this.#replay(e);

    const fedFile = join(this.dataDir, 'federation.json');
    if (existsSync(fedFile)) {
      try {
        this.fed = JSON.parse(readFileSync(fedFile, 'utf8'));
      } catch (e) {
        // It holds the keys pinned at first contact. Starting without them would trust whoever answers now.
        throw new Error(`${fedFile} is unreadable; delete it to pin the peers' keys anew`, { cause: e });
      }
    }
    const before = this.fed.peers;
    this.fed.peers = {}; // only who is configured today is asked, relayed to and shown
    for (const p of this.o.peers ?? []) {
      const peer = typeof p === 'string' ? { url: p } : p;
      const url = peer.url.replace(/\/+$/, '');
      const known = before[url] ?? { did: null, name: null, cursor: 0 };
      if (peer.did && known.did && peer.did !== known.did) {
        throw new Error(`peer ${url}: configured key ${peer.did} differs from the key pinned earlier (${known.did})`);
      }
      this.fed.peers[url] = { ...known, did: peer.did ?? known.did, pinned_by: peer.did ? 'config' : known.pinned_by ?? null };
    }
    const hosts = new Set(Object.values(this.fed.peers).map((p) => p.did));
    this.fed.index = Object.fromEntries(Object.entries(this.fed.index).filter(([, e]) => hosts.has(e.record.node)));
  }

  /** Start background work. Separate from open() so tests can drive everything by hand. */
  start() {
    // A settlement interrupted between instruction and rail report is completed now, with the recorded values.
    for (const c of this.engine.state.contracts.values()) {
      for (const o of c.obligations) if (o.state === 'settling') this.#settle(c.id, o.id).catch((e) => this.log('settle', e.message));
    }
    const relayMs = this.o.relayIntervalMs ?? 2000;
    const syncMs = this.o.syncIntervalMs ?? 15000;
    if (relayMs > 0) this.timers.push(setInterval(() => this.pumpRelay().catch((e) => this.log('relay pump', e.message)), relayMs).unref());
    if (syncMs > 0 && Object.keys(this.fed.peers).length) {
      this.timers.push(setInterval(() => this.syncPeers().catch((e) => this.log('peer sync', e.message)), syncMs).unref());
      this.syncPeers().catch((e) => this.log('peer sync', e.message));
    }
    return this;
  }

  close() {
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.journal?.close();
    this.unlock();
  }

  // ───────────────────────────── journal replay ─────────────────────────────

  #replay(entry) {
    this.latest = Math.max(this.latest, parseTime(entry.at));
    if (entry.kind === 'message') {
      if (!verifyObject(entry.receipt, this.did)) throw new JournalError(`journal seq ${entry.seq}: receipt was not signed by this node's key`);
      let planned;
      try {
        planned = this.engine.plan(entry.envelope, entry.sidecar, parseTime(entry.at), { replay: true, recorded: entry.receipt.result });
      } catch (e) {
        throw new JournalError(`journal seq ${entry.seq}: replay rejected a message that was accepted before (${[e.code, e.message].filter(Boolean).join(': ')})`);
      }
      if (planned.duplicate || canonicalize(planned.result) !== canonicalize(entry.receipt.result)) {
        throw new JournalError(`journal seq ${entry.seq}: replay produced a different result than the recorded receipt`);
      }
      this.engine.commit(planned, entry.receipt, entry.seq, entry.at);
    } else if (entry.kind === 'internal') {
      const st = entry.internal.settlement;
      if (st && !verifyObject(st, this.did)) throw new JournalError(`journal seq ${entry.seq}: settlement record was not signed by this node's key`);
      this.engine.applyInternal(entry.internal, entry.seq, entry.at);
    } else if (entry.kind === 'relay') {
      this.#applyRelay(entry);
    } else {
      throw new JournalError(`journal seq ${entry.seq}: unknown entry kind ${entry.kind}`);
    }
  }

  // ───────────────────────────── receipts ─────────────────────────────

  #recorded(ctx, result, now) {
    return signObject({
      ompp: OMPP_VERSION, object: 'receipt', node: this.did, message_id: ctx.env.id, message_hash: ctx.hash, message_type: ctx.type,
      from: ctx.signer, principal: ctx.principal, status: 'recorded', result, seq: this.journal.nextSeq, prev: this.journal.head, received_at: iso(now),
    }, this.key);
  }

  #rejected(env, err, now) {
    let hash;
    try {
      hash = contentHash(env);
    } catch {
      hash = sha256(JSON.stringify(env ?? null));
    }
    const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
    const r = {
      ompp: OMPP_VERSION, object: 'receipt', node: this.did, message_id: str(env?.id, 64), message_hash: hash, from: str(env?.from, 100),
      status: 'rejected', error: err.toJSON(), received_at: iso(now),
    };
    if (typeof env?.type === 'string') r.message_type = env.type.slice(0, 64);
    return signObject(r, this.key);
  }

  /**
   * What whoever runs this node says about a new message. Two answers are answers: nothing (`undefined` or `null`), and the
   * refusal as an OmppError. Anything else is an error of the rule and is refused as an internal error, and logged: `false`,
   * a word, a promise of an answer, an exception. The rule is handed a copy of the message: whatever it does to that, the
   * message this node works on and answers for is the one that was sent, and a rule that changed its copy is an error of
   * the rule as well. A rule can only narrow what this node takes; it can add nothing and alter nothing.
   */
  #asked(ctx, sidecar, now) {
    const env = structuredClone(ctx.env);
    const said = this.o.admit({ ...ctx, env, body: env.body, mandate: env.mandate ?? null }, { sidecar: sidecar === undefined ? undefined : structuredClone(sidecar), now });
    if (said instanceof OmppError) throw said;
    if (said !== undefined && said !== null) throw new Error(`the rule of the operator gave an answer that is neither nothing nor a refusal (${typeof said})`);
    if (contentHash(env) !== ctx.hash) throw new Error('the rule of the operator changed the message it was asked about');
  }

  #asOmpError(e) {
    if (e instanceof OmppError) return e;
    this.log('internal error', e);
    return new OmppError('internal_error', 'the node failed to process this message');
  }

  // ───────────────────────────── messages ─────────────────────────────

  /** Entry point for POST /ompp/v0/messages. Returns { http, body }. */
  async handleMessage(req) {
    const env = req?.envelope;
    const sidecar = req?.sidecar;
    if (env && typeof env === 'object' && typeof env.aud === 'string' && env.aud !== this.did && env.type !== 'query') {
      return this.#relay(env, sidecar);
    }
    return this.#processLocal(env, sidecar);
  }

  async #processLocal(env, sidecar) {
    const now = this.clock();
    let planned;
    try {
      planned = this.engine.plan(env, sidecar, now);
      if (!planned.duplicate && this.o.admit) this.#asked(planned.ctx, sidecar, now);
    } catch (e) {
      const err = this.#asOmpError(e);
      return { http: err.status, body: { receipt: this.#rejected(env, err, now) } };
    }
    if (planned.duplicate) return { http: 200, body: { receipt: planned.duplicate, duplicate: true } };

    const receipt = this.#recorded(planned.ctx, planned.result, now);
    const entry = { at: iso(now), kind: 'message', envelope: env, receipt };
    if (planned.journalSidecar) entry.sidecar = planned.journalSidecar;
    planned.before?.(); // a document has to be on disk before the record says it is stored
    this.#record(entry, (seq) => this.engine.commit(planned, receipt, seq, entry.at));
    for (const fx of planned.effects) {
      if (fx.op === 'settle') await this.#settle(fx.contract_id, fx.obligation).catch((e) => this.log('settle', e.message));
    }
    return { http: 200, body: { receipt } };
  }

  /**
   * Durable first, then visible. If the entry cannot be written, nothing is applied. If it is
   * written and cannot be applied, memory and record differ: then nothing more is recorded.
   */
  #record(entry, apply) {
    this.journal.append(entry);
    this.latest = Math.max(this.latest, parseTime(entry.at));
    try {
      apply(this.journal.seq);
    } catch (e) {
      this.journal.stop(`entry ${this.journal.seq} was recorded and could not be applied (${e.message})`);
      throw e;
    }
  }

  /** Run the rail adapter for a payment that is `settling` and journal what it reports. */
  async #settle(contractId, obligationId) {
    const c = this.engine.state.contracts.get(contractId);
    const o = c.obligations.find((x) => x.id === obligationId);
    // Everything comes from what was recorded with the instruction, never from the live contract:
    // an amendment recorded in the meantime must not change what is paid, to whom, or under which reference.
    const s = o.settling;
    const rail = this.rails[s.rail];
    if (!rail) throw new Error(`rail ${s.rail} is no longer configured; obligation ${o.id} of ${c.id} stays settling`);
    const out = await rail.settle({ contract_id: c.id, obligation: o.id, instruction: s.instruction, amount: s.amount, payer: s.payer, payee: s.payee, ...(rail.capabilities ? { payout: s.payout, at: s.at } : {}) });
    if (this.closed || o.state !== 'settling' || o.settling !== s) return;
    let report = out;
    if (rail.capabilities) {
      // A rail that pays out across countries and assets reports with the provider's own signed receipt.
      // Without a sound one there is no report: nothing is recorded, not even a failure, because money
      // may have moved. The payment stays settling until a sound receipt comes (spec §9.6).
      const r = out?.receipt;
      const problems = this.schemas.validate(schemaId('provider-receipt'), r).length ? ['it has not the form of a provider receipt']
        : receiptProblems(r, { provider: rail.capabilities.provider, rail: rail.id, instruction: s.instruction, amount: s.amount, payee: s.payee, payout: s.payout });
      if (!problems.length && r.simulated !== rail.simulated) problems.push('it does not say whether it is simulated as the rail does');
      if (!problems.length && r.status === 'paid' && this.engine.referenceSettled(rail.id, r.reference)) problems.push('its reference has settled another payment already');
      if (problems.length) throw new Error(`the report of ${rail.id} on "${o.id}" of ${c.id} cannot be used: ${problems.join('; ')}. The payment stays settling`);
      report = { ok: r.status === 'paid', reference: r.reference, provider_receipt: r };
    }
    const at = iso(this.clock());
    const settlement = signObject({
      ompp: OMPP_VERSION, object: 'settlement', node: this.did, contract_id: c.id, obligation: o.id, instruction: s.instruction, terms_hash: s.terms_hash,
      amount: s.amount, payer: s.payer, payee: s.payee, rail: rail.id, simulated: rail.simulated, reference: report.reference,
      status: report.ok ? 'settled' : 'failed', ...(report.provider_receipt ? { provider_receipt: report.provider_receipt } : {}), at,
    }, this.key);
    const internal = { op: 'settlement.result', contract_id: c.id, obligation: o.id, settlement };
    this.#record({ at, kind: 'internal', internal }, (seq) => this.engine.applyInternal(internal, seq, at));
  }

  /** What each rail of this node says it can charge and pay out (spec §9.6); a rail that says nothing has no entry. */
  #capabilities() {
    return Object.fromEntries(Object.entries(this.rails).filter(([, r]) => r.capabilities).map(([id, r]) => [id, r.capabilities]));
  }

  // ───────────────────────────── queries ─────────────────────────────

  /** Entry point for POST /ompp/v0/query. Returns { http, body }. */
  async handleQuery(req) {
    const env = req?.envelope;
    const now = this.clock();
    try {
      if (env && typeof env === 'object' && typeof env.aud === 'string' && env.aud !== this.did) return await this.#relayQuery(env);
      const { ctx, result } = this.engine.query(env, now);
      if (result.$blob) {
        delete result.$blob;
        result.content_b64 = readFileSync(this.#blobPath(result.hash)).toString('base64');
      }
      if (result.$relay) {
        const rec = this.relay.get(`${ctx.signer}|${result.message_id}`);
        if (!rec) fail('not_found', 'this node has not relayed a message with that id for you');
        return { http: 200, body: { result: this.#relayView(rec, true) } };
      }
      if (result.$peers) return { http: 200, body: { result: { items: Object.entries(this.fed.peers).filter(([, p]) => p.did).map(([url, p]) => ({ did: p.did, url, name: p.name ?? null })) } } };
      // The owner reads their own whatever is shown. Anybody else gets the answer there is for a listing without a private section.
      // So does whoever has a contract about exactly this version: they need it to perform.
      if (ctx.body.q === 'listing.private' && !this.#mayRead(ctx.principal, result.record.$sign)) fail('forbidden', 'no private section is available to you for this listing');
      if (ctx.body.q === 'thread.get') this.#untitled(ctx.principal, result);
      if (ctx.body.q === 'threads.list') for (const t of result.items) this.#untitled(ctx.principal, t);
      if (result.record?.$sign) result.record = signObject(result.record.$sign, this.key);
      if (ctx.body.q === 'listings.addressed') result.items = result.items.filter(({ $sign }) => this.#shown($sign, 'local', 'addressed')).map(({ $sign }) => this.#item($sign, now));
      return { http: 200, body: { result } };
    } catch (e) {
      const err = this.#asOmpError(e);
      return { http: err.status, body: { error: err.toJSON() } };
    }
  }

  // ───────────────────────────── documents ─────────────────────────────

  #blobPath(hash) {
    return join(this.dataDir, 'blobs', hash.slice(7));
  }

  #putBlob(hash, bytes) {
    const p = this.#blobPath(hash);
    if (!existsSync(p)) writeWhole(p, bytes);
  }

  // ───────────────────────────── public views ─────────────────────────────

  descriptor() {
    const base = this.url + '/ompp/v0';
    const p = this.engine.policies;
    return signObject({
      ompp: OMPP_VERSION, object: 'node', node: this.did, name: this.name, description: this.description, url: this.url,
      versions: [OMPP_VERSION],
      endpoints: { messages: base + '/messages', query: base + '/query', listings: base + '/listings', feed: base + '/feed', schemas: base + '/schemas' },
      profiles: [...this.profiles.keys()].sort(),
      rails: Object.keys(this.rails),
      rail_capabilities: Object.entries(this.#capabilities()).map(([rail, can]) => ({ rail, simulated: this.rails[rail].simulated, ...can })),
      policies: {
        registration: p.registration, relay: p.relay, max_ttl_seconds: p.max_ttl_seconds, max_blob_bytes: p.max_blob_bytes,
        max_proposal_validity_seconds: p.max_proposal_validity_seconds, max_notices_per_contract: p.max_notices_per_contract,
        max_proposals_per_chain: p.max_proposals_per_chain, max_unanswered_inquiries: p.max_unanswered_inquiries,
      },
      software: SOFTWARE,
      issued_at: iso(this.clock()),
    }, this.key);
  }

  get host() {
    return { did: this.did, url: this.url, name: this.name };
  }

  #item(unsigned, now) {
    const record = signObject(unsigned, this.key);
    return { host: this.host, origin: 'local', summary: summarise(record, now), record };
  }

  // What cannot be asked is not shown.
  #shown(record, origin, where) {
    if (!this.o.shows) return true;
    try { return this.o.shows(record, origin, where) === true; } catch (e) {
      this.log('shows', e);
      return false;
    }
  }

  #mayRead(principal, record) {
    return record.owner === principal || this.#shown(record, 'local', 'addressed')
      || [...this.engine.state.contracts.values()].some((c) => c.listing_id === record.listing_id && c.listing.hash === record.listing_hash && [c.provider, c.customer].includes(principal));
  }

  // A conversation goes on, whatever becomes of its listing. How that is called now is told only while it is shown.
  #untitled(principal, thread) {
    const l = this.engine.state.listings.get(thread.listing_id);
    if (l && thread.listing_title !== null && l.owner !== principal && !this.#shown(this.engine.listingStatusRecord(l, this.clock()), 'local', 'addressed')) Object.assign(thread, { listing_title: null, listing_status: null }, 'listing_hash' in thread ? { listing_hash: null } : {});
  }

  getListing(id) {
    const rec = this.engine.state.listings.get(id);
    if (!rec || !isPublic(rec)) return null; // an addressed listing answers like one that does not exist
    const record = this.engine.listingStatusRecord(rec, this.clock());
    return this.#shown(record, 'local', 'lookup') ? this.#item(record, this.clock()) : null; // and so does one that is not shown
  }

  /** Public search over local listings and, with scope=network, the peer index. */
  listListings(params = {}) {
    const now = this.clock();
    const items = [];
    for (const rec of this.engine.state.listings.values()) {
      if (!isPublic(rec)) continue;
      const record = this.engine.listingStatusRecord(rec, now);
      const summary = summarise(record, now);
      if (matches(summary, record, params) && this.#shown(record, 'local', 'search')) items.push({ host: this.host, origin: 'local', summary, record: signObject(record, this.key) });
    }
    if ((params.scope ?? 'network') === 'network') {
      for (const e of Object.values(this.fed.index)) {
        const summary = summarise(e.record, now);
        if (matches(summary, e.record, params) && this.#shown(e.record, 'peer', 'search')) items.push({ host: e.host, origin: 'peer', fetched_at: e.fetched_at, summary, record: e.record });
      }
    }
    items.sort((a, b) => (a.summary.published_at < b.summary.published_at ? 1 : -1));
    const limit = Math.min(Number(params.limit) > 0 ? Number(params.limit) : 100, 500);
    return { node: this.did, scope: params.scope ?? 'network', count: items.length, items: items.slice(0, limit) };
  }

  /** Public change feed of this node's own listings, for peers and indexes. */
  feed(after = 0, limit = 200) {
    const now = this.clock();
    const changed = [...this.engine.state.listings.values()].filter((l) => l.updated_seq > after && isPublic(l)).sort((a, b) => a.updated_seq - b.updated_seq).slice(0, Math.min(limit, 500));
    return {
      node: this.did,
      items: changed.map((l) => this.engine.listingStatusRecord(l, now)).filter((r) => this.#shown(r, 'local', 'feed')).map((r) => signObject(r, this.key)),
      next: changed.length ? changed.at(-1).updated_seq : after,
      head: this.journal.seq,
    };
  }

  status() {
    const s = this.engine.state;
    return {
      node: this.did, name: this.name, url: this.url, software: SOFTWARE,
      journal: { seq: this.journal.seq, head: this.journal.head },
      state_digest: this.engine.digest(),
      counts: { participants: s.participants.size, listings: s.listings.size, threads: s.threads.size, contracts: s.contracts.size, documents: s.blobs.size, events: s.events.length },
      relay: { queued: [...this.relay.values()].filter((r) => r.status === 'queued').length, total: this.relay.size },
      peers: Object.entries(this.fed.peers).map(([url, p]) => ({ url, ...p })),
      indexed_listings: Object.keys(this.fed.index).length,
    };
  }

  // ───────────────────────────── relay (store and forward) ─────────────────────────────

  get routes() {
    const m = new Map();
    for (const [url, p] of Object.entries(this.fed.peers)) if (p.did) m.set(p.did, { url, name: p.name });
    return m;
  }

  #relayGate(env) {
    const ctx = this.engine.authenticate(env);
    if (this.engine.policies.relay === 'off') fail('wrong_audience', 'message is addressed to another node and this node does not relay', { aud: env.aud, node: this.did, relay: 'off' });
    if (!this.engine.state.participants.has(ctx.principal)) {
      fail('wrong_audience', 'message is addressed to another node and this node relays only for its registered participants', { aud: env.aud, node: this.did, relay: 'not-registered' });
    }
    const route = this.routes.get(env.aud);
    if (!route) fail('unknown_route', 'this node knows no route to the addressed node', { aud: env.aud });
    return { ctx, route };
  }

  #relayView(rec, withReceipt = false) {
    const v = { status: rec.status, via: this.did, to: rec.aud, attempts: rec.attempts, enqueued_at: rec.enqueued_at };
    if (rec.last_error) v.last_error = rec.last_error;
    if (rec.done_at) v.done_at = rec.done_at;
    if (withReceipt && rec.receipt) {
      v.receipt = rec.receipt;
      v.http = rec.http;
    }
    return v;
  }

  #applyRelay(entry) {
    if (entry.op === 'enqueue') {
      const env = entry.envelope;
      if (!verifyObject(env, env.from)) throw new JournalError(`journal seq ${entry.seq}: relayed message does not verify against its sender`);
      this.relay.set(entry.key, {
        key: entry.key, hash: contentHash(env), aud: env.aud, envelope: env, sidecar: entry.sidecar, status: 'queued', attempts: 0,
        enqueued_at: entry.at, expires_at: env.expires_at, receipt: null, http: null, last_error: null, done_at: null,
      });
    } else if (entry.op === 'done') {
      const rec = this.relay.get(entry.key);
      if (entry.receipt && !(entry.receipt.node === rec.aud && verifyObject(entry.receipt, rec.aud))) throw new JournalError(`journal seq ${entry.seq}: stored receipt does not verify against the addressed node`);
      Object.assign(rec, { status: entry.status, receipt: entry.receipt ?? null, http: entry.http ?? null, done_at: entry.at });
    }
  }

  async #relay(env, sidecar) {
    const now = this.clock();
    let gate;
    try {
      gate = this.#relayGate(env);
      const key = `${env.from}|${env.id}`;
      let rec = this.relay.get(key);
      if (rec && rec.hash !== gate.ctx.hash) fail('id_reuse_conflict', 'this message id was already relayed with different content');
      if (!rec) {
        this.engine.checkTime(env, now);
        if (env.type === 'blob.put') {
          // Documents are forwarded but never queued or journaled on the relay.
          const out = await this.#post(gate.route.url, env, sidecar);
          if (!out.valid) fail('relay_unavailable', `the addressed node did not answer with a valid receipt (${out.error})`);
          return { http: out.http, body: { receipt: out.receipt, relay: { status: 'delivered', via: this.did, to: env.aud } } };
        }
        const entry = { at: iso(now), kind: 'relay', op: 'enqueue', key, envelope: env };
        if (sidecar !== undefined) entry.sidecar = sidecar;
        this.#record(entry, () => this.#applyRelay(entry));
        rec = this.relay.get(key);
      }
      if (rec.status === 'queued') await this.#attempt(rec);
      if (rec.status === 'delivered') return { http: rec.http, body: { receipt: rec.receipt, relay: this.#relayView(rec) } };
      if (rec.status === 'expired') fail('message_expired', 'the message expired before the addressed node could be reached');
      return { http: 202, body: { relay: this.#relayView(rec) } };
    } catch (e) {
      const err = this.#asOmpError(e);
      return { http: err.status, body: { receipt: this.#rejected(env, err, now), relay: { status: 'refused', via: this.did } } };
    }
  }

  async #post(url, envelope, sidecar) {
    try {
      const res = await fetchRetry(this.fetch, url + '/ompp/v0/messages', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ envelope, sidecar }),
      }, this.o.relayTimeoutMs ?? 5000);
      const body = await res.json().catch(() => null);
      const receipt = body?.receipt;
      const valid = Boolean(receipt) && res.status < 500 && receipt.node === envelope.aud && verifyObject(receipt, envelope.aud) && receipt.message_hash === contentHash(envelope);
      return { valid, http: res.status, receipt, error: valid ? null : `HTTP ${res.status} without a receipt signed by the addressed node` };
    } catch (e) {
      return { valid: false, http: 0, receipt: null, error: e.cause?.code ?? e.name };
    }
  }

  /** One delivery attempt. Concurrent callers share the same attempt. */
  #attempt(rec) {
    let p = this.inFlight.get(rec.key);
    if (p) return p;
    p = (async () => {
      const route = this.routes.get(rec.aud);
      const out = route ? await this.#post(route.url, rec.envelope, rec.sidecar) : { valid: false, error: 'no route' };
      if (this.closed) return;
      rec.attempts++;
      if (out.valid) {
        const entry = { at: iso(this.clock()), kind: 'relay', op: 'done', key: rec.key, status: 'delivered', http: out.http, receipt: out.receipt };
        // The host has decided and its receipt is what the sender must get, whether or not this node can
        // note it down. Without the note the message is sent again after a restart, and answered the same.
        try {
          this.#record(entry, () => this.#applyRelay(entry));
        } catch (e) {
          this.log('relay: delivered, but not noted', e.message);
          this.#applyRelay(entry);
        }
      } else {
        rec.last_error = out.error;
      }
    })().finally(() => this.inFlight.delete(rec.key));
    this.inFlight.set(rec.key, p);
    return p;
  }

  /** Retry everything still queued; expire what can no longer be delivered. */
  async pumpRelay() {
    for (const rec of [...this.relay.values()]) {
      if (rec.status !== 'queued' || this.closed) continue;
      if (parseTime(rec.expires_at) <= this.clock()) {
        const entry = { at: iso(this.clock()), kind: 'relay', op: 'done', key: rec.key, status: 'expired' };
        this.#record(entry, () => this.#applyRelay(entry));
        continue;
      }
      await this.#attempt(rec);
    }
  }

  async #relayQuery(env) {
    const { route } = this.#relayGate(env);
    let res;
    try {
      res = await fetchRetry(this.fetch, route.url + '/ompp/v0/query', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ envelope: env }),
      }, this.o.relayTimeoutMs ?? 5000);
    } catch (e) {
      fail('relay_unavailable', `the addressed node is unreachable (${e.cause?.code ?? e.name})`);
    }
    const body = await res.json().catch(() => fail('relay_unavailable', 'the addressed node sent an unreadable answer'));
    return { http: res.status, body: { ...body, relay: { status: 'delivered', via: this.did, to: env.aud } } };
  }

  // ───────────────────────────── peer index (federated discovery) ─────────────────────────────

  #saveFed() {
    writeWhole(join(this.dataDir, 'federation.json'), JSON.stringify(this.fed));
  }

  async #getJson(url) {
    const res = await fetchRetry(this.fetch, url, {}, this.o.syncTimeoutMs ?? 5000);
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return res.json();
  }

  /**
   * Check one feed record from a peer. Everything an index shows must be
   * provable: the listing by its owner's signature, its status by the host's.
   */
  verifyPeerRecord(record, peerDid) {
    if (this.schemas.validate(schemaId('listing-status'), record).length) return 'record does not match the schema';
    if (findImpossibleTime(record)) return 'record contains a time that is not a real point in time';
    if (record.node !== peerDid) return 'record names a different host than the peer it came from';
    if (!verifyObject(record, peerDid)) return 'host signature does not verify';
    const env = record.envelope;
    if (env.type !== 'listing.publish') return 'embedded message is not a listing';
    if (env.aud !== peerDid) return 'listing was published to a different host';
    if (!verifyObject(env, env.from)) return 'owner signature does not verify';
    if (env.mandate) {
      const m = env.mandate;
      if (m.agent !== env.from || env.on_behalf_of !== m.principal || !verifyObject(m, m.principal)) return 'mandate on the listing does not verify';
      if (authorityProblems(env).length) return 'mandate on the listing does not cover publishing it';
    } else if (env.on_behalf_of !== undefined && env.on_behalf_of !== env.from) return 'listing claims a principal without a mandate';
    if (record.owner !== (env.mandate ? env.mandate.principal : env.from)) return 'owner differs from the signer of the listing';
    if (contentHash(env) !== record.listing_hash) return 'listing hash differs from the embedded listing';
    if (this.schemas.validate(bodyRef('listing.publish'), env.body).length) return 'listing body does not match the schema';
    const idOk = env.body.listing_id !== undefined ? env.body.listing_id === record.listing_id : record.listing_id === 'lst_' + record.listing_hash.slice(7, 31);
    if (!idOk) return 'listing id does not belong to the embedded listing';
    if (env.body.visibility === 'addressed') return 'listing is addressed to named parties and does not belong in a public feed';
    if (env.body.revision !== record.revision) return 'revision differs from the embedded listing';
    return null;
  }

  /** Pull the descriptor and feed of every configured peer into the local index. */
  async syncPeers() {
    const report = [];
    for (const [url, peer] of Object.entries(this.fed.peers)) {
      const r = { url, did: peer.did, accepted: 0, rejected: [], error: null };
      try {
        const desc = await this.#getJson(url + '/.well-known/ompp');
        if (this.schemas.validate(schemaId('node'), desc).length) throw new Error('descriptor does not match the schema');
        if (!verifyObject(desc, desc.node)) throw new Error('descriptor signature does not verify');
        if (peer.did && desc.node !== peer.did) throw new Error(`peer presents key ${desc.node} but ${peer.did} is pinned`);
        if (desc.node === this.did) throw new Error('peer is this node itself');
        if (!sameAddress(desc.url, url)) throw new Error(`peer presents a descriptor for ${desc.url}: a copy of another node's`);
        if (!peer.did) peer.pinned_by = 'first-contact';
        peer.did = desc.node;
        peer.name = desc.name;
        r.did = desc.node;
        const host = { did: desc.node, url, name: desc.name };
        for (let page = 0; page < 50; page++) {
          const feed = await this.#getJson(`${url}/ompp/v0/feed?after=${peer.cursor}&limit=200`);
          if (feed.node !== peer.did || !Array.isArray(feed.items)) throw new Error('feed is malformed or from a different node');
          for (const record of feed.items) {
            const why = this.verifyPeerRecord(record, peer.did);
            if (why) r.rejected.push({ listing_id: String(record?.listing_id).slice(0, 64), reason: why });
            else {
              this.fed.index[`${peer.did}/${record.listing_id}`] = { host, record, fetched_at: iso(this.clock()) };
              r.accepted++;
            }
          }
          // A page can be empty and still have an end further on: of what is not shown there.
          if (!(feed.next > peer.cursor)) break;
          peer.cursor = feed.next;
        }
        peer.last_ok = iso(this.clock());
        peer.last_error = null;
      } catch (e) {
        r.error = e.cause?.code ?? e.message;
        peer.last_error = r.error;
      }
      report.push(r);
    }
    if (!this.closed) this.#saveFed();
    return report;
  }
}

// ───────────────────────────── listing summaries and search ─────────────────────────────

/** Whether a listing may appear in anything that is not addressed to one principal (spec §7.7). */
const isPublic = (rec) => rec.body.visibility !== 'addressed';

function matches(s, record, p) {
  const status = p.status ?? 'open';
  if (status !== 'any' && s.status !== status) return false;
  if (p.side && s.side !== p.side) return false;
  if (p.category && s.category !== p.category && !s.category.startsWith(p.category + '.')) return false;
  if (p.country && s.region?.country !== p.country) return false;
  if (p.owner && s.owner !== p.owner) return false;
  if (p.host && record.node !== p.host) return false;
  if (p.profile && !s.profiles.includes(p.profile)) return false;
  if (p.max_price !== undefined && p.max_price !== '' && !(s.price && s.price.amount_minor <= Number(p.max_price))) return false;
  if (p.min_price !== undefined && p.min_price !== '' && !(s.price && s.price.amount_minor >= Number(p.min_price))) return false;
  if (p.q) {
    const hay = `${s.title}\n${s.summary}\n${s.category}\n${s.region?.area ?? ''}`.toLowerCase();
    for (const word of String(p.q).toLowerCase().split(/\s+/).filter(Boolean)) if (!hay.includes(word)) return false;
  }
  return true;
}

export { emptyState, JournalError };
