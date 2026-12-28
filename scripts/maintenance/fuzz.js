#!/usr/bin/env node
// Seeded fuzzing of a real node over HTTP: untrusted messages and state transitions.
//
//   node scripts/maintenance/fuzz.js --seed 7 --steps 400           one run
//   node scripts/maintenance/fuzz.js --seed 7 --steps 400 --out d   the same, and a failure is written to d/ as a case
//   node scripts/maintenance/fuzz.js --replay d/fuzz-case-7.json    send the requests of a case again and say whether it still fails
//   node scripts/maintenance/fuzz.js --root ../other-checkout ...   test another checkout of the repository with this script
//
// One node, four parties with keys made from the seed, and a stream of steps chosen by a
// generator that gives the same choices for the same seed: ordinary protocol steps in any order
// (also orders that make no sense), signed and unsigned messages bent out of shape, and
// messages sent a second time. Every request goes through one place, where the rules are
// checked, whoever sent it.
//
// What must hold, whatever is sent:
//   answers  the node answers every request, and never with a failure of its own (a status of
//            500 and above without a protocol code, "internal_error", a code the protocol does
//            not have, an answer that is no JSON);
//   trace    a message that is rejected leaves no trace: the state is what it was (spec §5.2),
//            and a query never changes the state;
//   again    a recorded message sent again gets the receipt it got, marked as a duplicate, and
//            changes nothing (spec §5.3);
//   signed   a message whose signature does not hold is never recorded;
//   restart  after closing the node and opening it again from its journal, the state is the same.
//
// A failure is reproducible from its seed. It is also cut down: requests that are not needed to
// show it are left out, and what remains is the case, a list of requests that anybody can send again.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { prng, ROOT } from './lib.js';

export const RULES = {
  answers: 'the node answers, and not with a failure of its own',
  trace: 'a message that is rejected leaves no trace',
  again: 'a recorded message sent again gets the receipt it got and changes nothing',
  signed: 'a message whose signature does not hold is never recorded',
  restart: 'after a restart from the journal the state is the same',
};

const freePort = () => new Promise((done, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const { port } = /** @type {import('node:net').AddressInfo} */ (s.address());
    s.close(() => done(port));
  });
});
const bytes = (seed, label, n) => {
  let out = Buffer.alloc(0);
  for (let i = 0; out.length < n; i++) out = Buffer.concat([out, createHash('sha256').update(`${seed}|${label}|${i}`).digest()]);
  return out.subarray(0, n);
};
const START = Date.parse('2027-03-01T09:00:00.000Z');
const TOO_LARGE = 3 * 1024 * 1024; // what the reference node reads of one request at most
const ANSWER_MS = 10000; // a node that takes longer than this for one request has not answered
const JUNK = [null, -1, 0, 1e308, 0.5, '', ' ', 'x'.repeat(5000), [], {}, [[[[[[]]]]]], true, '\u0000\u202e', '2027-13-45T99:99:99Z', { constructor: { prototype: {} } }, 'sha256:' + '0'.repeat(64), 'did:key:zNobody', 2 ** 53 + 2];

/** The parts of the tree under test, loaded from that tree: another checkout can be tested with this script. */
async function parts(root) {
  const from = (p) => import(pathToFileURL(join(root, p)).href);
  const [n, s, k, envelope, e, sdk] = await Promise.all(['src/node/node.js', 'src/node/server.js', 'src/core/keys.js', 'src/core/envelope.js', 'src/core/errors.js', 'src/sdk/client.js'].map(from));
  return { OmppNode: n.OmppNode, listen: s.listen, Key: k.Key, ERRORS: e.ERRORS, Agent: sdk.Agent, simpleTerms: sdk.simpleTerms, buildEnvelope: envelope.buildEnvelope, signObject: envelope.signObject, verifyObject: envelope.verifyObject, contentHash: envelope.contentHash, MESSAGE_TYPES: envelope.MESSAGE_TYPES };
}

/** One node with nothing in it, the one place every request goes through, and the rules. */
class World {
  /**
   * @param {any} P  the parts of the tree under test
   * @param {number} seed
   * @param {number} port
   * @param {((node: any) => void)|undefined} sabotage
   */
  constructor(P, seed, port, sabotage) {
    this.P = P;
    this.seed = seed;
    this.port = port;
    this.sabotage = sabotage;
    this.url = `http://127.0.0.1:${port}`;
    this.now = START;
    this.dataDir = mkdtempSync(join(tmpdir(), 'ompp-fuzz-'));
    /** @type {Map<string, {envelope: string, receipt: string}>} what was recorded, by sender and id */
    this.recorded = new Map();
    /** @type {any[]} every request sent, in order */
    this.requests = [];
    this.counts = { recorded: 0, rejected: 0 };
    /** @type {Record<string, number>} message types recorded, and how often */
    this.reached = {};
    /** @type {any} */
    this.node = null;
    /** @type {any} */
    this.server = null;
  }

  static async open(P, seed, sabotage) {
    const w = new World(P, seed, await freePort(), sabotage);
    await w.start();
    return w;
  }

  async start() {
    const { P } = this;
    this.node = P.OmppNode.open({ dataDir: this.dataDir, name: 'fuzz', url: this.url, key: new P.Key(bytes(this.seed, 'node', 32)), clock: () => this.now, relayIntervalMs: 0, syncIntervalMs: 0, log: () => {} });
    this.sabotage?.(this.node);
    this.server = (await P.listen(this.node, { port: this.port })).server;
  }

  async stop() {
    if (!this.node) return;
    this.server.closeAllConnections?.();
    await new Promise((done) => this.server.close(done));
    this.node.close();
  }

  /**
   * Send one request and check it against the rules.
   * @param {{now: number, path: string, body?: any, raw?: string}} req   path: "messages" or "query"
   * @returns {Promise<{http: number, text: string, json: any, broken: {rule: string, detail: string}[]}>}
   */
  async send(req) {
    const { P } = this;
    this.now = req.now;
    this.requests.push(structuredClone(req)); // as it was sent, whatever happens to the object afterwards
    const broken = [];
    const bad = (rule, detail) => broken.push({ rule, detail: String(detail).slice(0, 500) });
    // Made here, outside what is watched: a request this script cannot even write down is a defect of the
    // script. It throws, the run ends as not measured, and nothing is laid at the node's door.
    const payload = req.raw ?? JSON.stringify(req.body);
    const before = this.node.engine.digest();
    let http = 0;
    let text = '';
    let json = null;
    try {
      const res = await fetch(`${this.url}/ompp/v0/${req.path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload, signal: AbortSignal.timeout(ANSWER_MS) });
      http = res.status;
      text = await res.text();
    } catch (e) {
      // A node may hang up on a body larger than it takes instead of answering it. Anything else without an answer breaks the rule.
      if (payload.length <= TOO_LARGE) bad(RULES.answers, `the request got no answer: ${e?.name === 'TimeoutError' ? `nothing within ${ANSWER_MS / 1000} s` : (e?.cause?.code ?? e?.message)}`);
      else if (this.node.engine.digest() !== before) bad(RULES.trace, 'a request larger than the node takes changed the state');
      return { http, text, json, broken };
    }
    try {
      json = JSON.parse(text);
    } catch { /* judged below */ }
    const code = json?.receipt?.error?.code ?? json?.error?.code;
    if (json === null || typeof json !== 'object') bad(RULES.answers, `HTTP ${http}, and the answer is no JSON: ${text.slice(0, 120)}`);
    else if (code === 'internal_error' || (code !== undefined && !Object.hasOwn(P.ERRORS, code)) || (http >= 500 && code === undefined)) bad(RULES.answers, `HTTP ${http}, code ${code}`);
    else if (json.receipt !== undefined) {
      let holds = false;
      try {
        holds = json.receipt.node === this.node.did && P.verifyObject(json.receipt, this.node.did);
      } catch { /* it does not hold */ }
      if (!holds) bad(RULES.answers, `HTTP ${http}: the receipt is not signed by the node`);
    }
    const sent = req.raw === undefined && req.body && typeof req.body === 'object' ? req.body.envelope : undefined;
    if (json?.receipt?.status === 'recorded') {
      let hash = null;
      try {
        hash = P.contentHash(sent);
      } catch { /* what cannot be hashed was not a message */ }
      if (json.receipt.message_hash !== hash) bad(RULES.answers, 'the receipt says "recorded" about another message than the one sent');
    }

    const after = this.node.engine.digest();
    const status = json?.receipt?.status;
    const env = req.raw === undefined && req.body && typeof req.body === 'object' ? req.body.envelope : undefined;
    const key = env && typeof env === 'object' ? `${env.from}|${env.id}` : null;
    const first = key === null ? undefined : this.recorded.get(key);
    if (status === 'recorded') this.counts.recorded++;
    else this.counts.rejected++;
    if (req.path === 'query') {
      if (after !== before) bad(RULES.trace, 'a query changed the state');
    } else if (first && first.envelope === JSON.stringify(env)) {
      if (status !== 'recorded' || json.duplicate !== true) bad(RULES.again, `${env.type}: the answer to the second sending is not the first receipt marked as a duplicate, but ${text.slice(0, 200)}`);
      else if (JSON.stringify(json.receipt) !== first.receipt) bad(RULES.again, `${env.type}: the receipt of the second sending differs from the first`);
      if (after !== before) bad(RULES.again, `${env.type}: sending it again changed the state`);
    } else if (status === 'recorded') {
      let holds = false;
      try {
        holds = P.verifyObject(env, env.from);
      } catch { /* it does not hold */ }
      if (!holds) bad(RULES.signed, `${env?.type}: recorded, and its signature does not hold`);
      if (key !== null && json.duplicate !== true) {
        this.recorded.set(key, { envelope: JSON.stringify(env), receipt: JSON.stringify(json.receipt) });
        this.reached[env.type] = (this.reached[env.type] ?? 0) + 1;
      }
    } else if (json?.relay?.status !== 'queued' && after !== before) {
      bad(RULES.trace, `${env?.type ?? 'a request without an envelope'}: rejected, and the state changed`);
    }
    return { http, text, json, broken };
  }

  /** The rule about the journal: stop, start from what was written, compare. */
  async restart() {
    const digest = this.node.engine.digest();
    await this.stop();
    try {
      await this.start();
    } catch (e) {
      this.node = null;
      return [{ rule: RULES.restart, detail: `the node does not open again from its journal: ${String(e?.message ?? e).slice(0, 300)}` }];
    }
    return this.node.engine.digest() === digest ? [] : [{ rule: RULES.restart, detail: 'the digest of the state differs after the restart' }];
  }

  async close() {
    try {
      await this.stop();
    } catch { /* it was stopped */ }
    rmSync(this.dataDir, { recursive: true, force: true });
  }
}

/**
 * Send the requests of a case to a node with nothing in it. Says which rules the LAST request broke
 * (for the rule about the journal: what the restart after the last request showed).
 * @param {{seed: number, rule: string, requests: any[]}} c
 * @param {{root?: string, sabotage?: (node: any) => void}} [o]
 * @returns {Promise<{rule: string, detail: string}[]>}
 */
export async function replay(c, { root = ROOT, sabotage } = {}) {
  const w = await World.open(await parts(root), c.seed, sabotage);
  try {
    let last = [];
    for (const req of c.requests) last = (await w.send(req)).broken;
    if (c.rule === RULES.restart) last = await w.restart();
    return last;
  } finally {
    await w.close();
  }
}

/** Leave out what is not needed to show the failure: larger pieces first, then single requests, for at most `seconds`. */
async function shrink(c, o, seconds) {
  const until = Date.now() + seconds * 1000;
  const shows = async (requests) => (await replay({ ...c, requests }, o)).some((b) => b.rule === c.rule);
  // A failure that only the client saw (a record it could not trust) does not show when the requests alone are
  // sent again. Then the case is the whole run, and it says that the way to see the failure is the seed.
  if (!(await shows(c.requests))) return { ...c, replays: false, cut_down_from: c.requests.length };
  let list = c.requests;
  const keep = c.rule === RULES.restart ? 0 : 1; // the last request is the one that fails
  for (let size = Math.ceil((list.length - keep) / 2); size >= 1 && Date.now() < until; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let i = 0; i + size <= list.length - keep && Date.now() < until;) {
      const without = [...list.slice(0, i), ...list.slice(i + size)];
      if (await shows(without)) list = without;
      else i += size;
    }
  }
  return { ...c, replays: true, requests: list, cut_down_from: c.requests.length };
}

/**
 * @param {object} o
 * @param {number} o.seed
 * @param {number} [o.steps]          how many steps at most
 * @param {number} [o.seconds]        how long at most
 * @param {string} [o.root]           the checkout to test
 * @param {number} [o.shrinkSeconds]  how long to spend on cutting a failure down
 * @param {(node: any) => void} [o.sabotage]  for the tests of this script: break the node on purpose
 * @returns {Promise<{seed: number, steps: number, requests: number, recorded: number, rejected: number, reached: Record<string, number>, failures: {step: number, rule: string, detail: string}[], case: any}>}
 */
export async function fuzz({ seed, steps = 400, seconds = 60, root = ROOT, shrinkSeconds = 20, sabotage }) {
  const P = await parts(root);
  const r = prng(seed);
  const w = await World.open(P, seed, sabotage);
  const failures = [];
  let found = null; // the first failure, as a case
  const note = (step, broken) => {
    for (const b of broken) failures.push({ step, ...b });
    if (broken.length && !found) found = { ompp_fuzz_case: 1, seed, step, rule: broken[0].rule, detail: broken[0].detail, requests: [...w.requests] };
  };
  let step = 0;
  let n = 0;
  const keys = ['ana', 'ben', 'cy', 'dee'].map((name) => new P.Key(bytes(seed, name, 32)));
  // the client of the tree under test, with everything it sends going through the one place
  const through = async (url, init) => {
    if (init?.method !== 'POST') return fetch(url, init);
    const path = String(url).endsWith('/query') ? 'query' : 'messages';
    const out = await w.send({ now: w.now, path, body: JSON.parse(init.body) });
    note(step, out.broken);
    return new Response(out.text, { status: out.http || 599, headers: { 'content-type': 'application/json' } });
  };
  const agents = keys.map((key, i) => new P.Agent({ key, home: w.url, name: `p${i}`, clock: () => w.now, fetchImpl: through, random: (len) => bytes(seed, `id${++n}`, len) }));
  const known = { listings: [], proposals: [], contracts: [], deliveries: [], amendments: [], envelopes: [] };
  const none = { listing_id: 'lst_none', listing_hash: 'sha256:' + '0'.repeat(64), thread_id: 'thr_none', proposal_hash: 'sha256:' + '0'.repeat(64), contract_id: 'ctr_none', delivery_hash: 'sha256:' + '0'.repeat(64), owner: 0, author: 1, provider: 0, customer: 1 };
  const some = (list) => (list.length ? r.pick(list) : none);
  const junk = () => structuredClone(r.pick(JUNK)); // a copy each time: what is put into one message never shows up in another

  // Each of the first two parties also has an agent acting under a mandate: some scopes, a limit on money.
  const SCOPES = ['read', 'inquiry:write', 'listing:write', 'proposal:write', 'proposal:accept', 'contract:cancel', 'contract:notice', 'delivery:submit', 'delivery:review', 'settlement:instruct'];
  const mandates = [0, 1].map((i) => agents[i].delegate({ agent: keys[3].did, scopes: SCOPES.filter(() => r.chance(0.8)), limits: { currency: 'EUR', max_per_contract_minor: 20000 + r.int(80000), max_total_minor: 50000 + r.int(200000) }, expiresInSeconds: 40 * 86400 }));
  const deputies = mandates.map((mandate, i) => new P.Agent({ key: keys[3], mandate, home: w.url, name: `agent of p${i}`, clock: () => w.now, fetchImpl: through, random: (len) => bytes(seed, `id${++n}`, len) }));

  /** An ordinary step through the client: mostly one that makes sense, sometimes by the wrong party or about the wrong thing. */
  const ordinary = async () => {
    const sense = r.chance(0.75);
    // the party meant, its agent, or (where the step is not to make sense) anybody
    const who = (i) => (!sense ? r.pick([...agents, ...deputies]) : i < 2 && r.chance(0.3) ? deputies[i] : agents[i]);
    const actions = {
      register: [1, () => r.pick(agents).register({ display_name: 'x', kind: 'person' })],
      publish: [known.listings.length < 4 ? 6 : 2, async () => {
        const owner = r.int(3);
        const side = r.pick(['offer', 'request']);
        known.listings.push({ ...(await who(owner).publish({ side, category: 'service.work', title: 'x', units_total: 1 + r.int(3), valid_until: new Date(w.now + 30 * 86400000).toISOString() })), owner, side });
      }],
      propose: [6, async () => {
        const l = some(known.listings);
        const by = sense ? (l.owner + 1 + r.int(2)) % 3 : r.int(agents.length);
        const [provider, customer] = (l.side === 'offer') === sense ? [l.owner, by] : [by, l.owner];
        const terms = P.simpleTerms({ provider: agents[provider].principal, customer: agents[customer].principal, title: 'x', amount_minor: 1 + r.int(60000), review_days: r.pick([undefined, 1, 5]), cancellation: { by: r.pick(['none', 'either']) } });
        known.proposals.push({ ...(await who(by).propose({ listing_id: l.listing_id, listing_hash: l.listing_hash, terms })), author: by, owner: l.owner, provider, customer });
      }],
      accept: [6, async () => {
        const p = some(known.proposals);
        known.contracts.push({ ...(await who(p.owner).accept(p)), provider: p.provider, customer: p.customer });
      }],
      decline: [1, () => {
        const p = some(known.proposals);
        return who(p.owner).declineProposal({ ...p, reason: 'x' });
      }],
      withdraw: [1, () => {
        const p = some(known.proposals);
        return who(p.author).withdrawProposal(p);
      }],
      deliver: [5, async () => {
        const c = some(known.contracts);
        known.deliveries.push({ ...(await who(c.provider).deliver({ contract_id: c.contract_id, obligation: 'work', evidence: [{ kind: 'note', title: 'x' }] })), contract_id: c.contract_id, provider: c.provider, customer: c.customer });
      }],
      acceptDelivery: [3, () => {
        const d = some(known.deliveries);
        return who(d.customer).acceptDelivery(d);
      }],
      rejectDelivery: [1, () => {
        const d = some(known.deliveries);
        return who(d.customer).rejectDelivery({ ...d, reason: 'x' });
      }],
      lapse: [2, () => {
        const d = some(known.deliveries);
        return who(d.provider).lapse(d);
      }],
      settle: [4, () => {
        const c = some(known.contracts);
        return who(c.customer).settle({ contract_id: c.contract_id, obligation: 'payment' });
      }],
      amend: [3, async () => {
        const c = some(known.contracts);
        const side = r.pick(['provider', 'customer']);
        const change = (terms) => {
          const pay = terms.obligations.find((o) => o.kind === 'pay');
          if (pay) pay.amount_minor = Math.max(1, pay.amount_minor + r.int(2001) - 1000);
          if (r.chance(0.3)) terms.title = 'y';
        };
        known.amendments.push({ ...(await who(c[side]).amend({ contract_id: c.contract_id, change })), contract_id: c.contract_id, other: c[side === 'provider' ? 'customer' : 'provider'] });
      }],
      acceptAmendment: [3, () => {
        const a = known.amendments.length ? r.pick(known.amendments) : { ...none, other: 1 };
        return who(a.other).acceptAmendment(a);
      }],
      notify: [1, () => {
        const c = some(known.contracts);
        return who(r.pick([c.provider, c.customer])).notify({ contract_id: c.contract_id, text: 'x' });
      }],
      cancel: [1, () => {
        const c = some(known.contracts);
        return who(r.pick([c.provider, c.customer])).cancel({ contract_id: c.contract_id, reason: 'x' });
      }],
      withdrawListing: [1, () => {
        const l = some(known.listings);
        return who(l.owner).withdrawListing(l.listing_id, 'x');
      }],
      revokeMandate: [0.3, () => {
        const i = r.int(2);
        return agents[sense ? i : 2].revokeMandate({ mandate: mandates[i] });
      }],
      inquire: [1, () => r.pick(agents).inquire({ recipient: r.pick(agents).principal, text: 'x' })],
      whoami: [1, () => r.pick([...agents, ...deputies]).query('whoami')],
      contract: [1, () => {
        const c = some(known.contracts);
        return who(c.customer).contract({ contract_id: c.contract_id });
      }],
    };
    /** @type {[string, number, () => any][]} */
    const weighted = Object.entries(actions).map(([k, [weight, act]]) => [k, Number(weight), /** @type {() => any} */ (act)]);
    let at = r.next() * weighted.reduce((sum, [, weight]) => sum + weight, 0);
    const [name, , act] = weighted.find(([, weight]) => (at -= weight) < 0) ?? weighted.at(-1);
    try {
      const out = await act();
      if (out?.envelope) known.envelopes.push(out.envelope);
    } catch (e) {
      // A refusal with a protocol code is as good an answer as a receipt. A receipt, record, thread or result the
      // client cannot trust (the client's own codes that begin with "bad_") is the node's failure; anything that is
      // no error of the client at all is a defect of this script, and is said so.
      if (e?.name !== 'OmppClientError') throw new Error(`the step "${name}" could not be made: ${e?.stack ?? e}`, { cause: e });
      if (/^bad_/.test(String(e.code)) && !Object.hasOwn(P.ERRORS, e.code)) note(step, [{ rule: RULES.answers, detail: `${name}: the client cannot trust what the node gave it (${e.code}): ${e.message}` }]);
    }
  };

  /** A message bent out of shape: one that was sent before, or a new one, changed, and signed again or not. */
  const bent = async () => {
    const key = r.pick(keys);
    const base = known.envelopes.length && r.chance(0.7) ? structuredClone(r.pick(known.envelopes)) : P.buildEnvelope({ key, type: r.pick(P.MESSAGE_TYPES), body: {}, aud: w.node.did, now: w.now, id: `m-fuzz-${step}` });
    const signer = keys.find((k) => k.did === base.from) ?? key;
    const body = base.body && typeof base.body === 'object' ? base.body : (base.body = {});
    for (let i = r.int(3); i >= 0; i--) {
      const fields = Object.keys(body);
      const how = r.int(9);
      if (how === 0 && fields.length) delete body[r.pick(fields)];
      else if (how === 1) body[fields.length && r.chance(0.7) ? r.pick(fields) : r.pick(['terms', 'listing_id', 'contract_id', 'attestation', 'evidence', 'x'])] = junk();
      else if (how === 2) base.type = r.pick(P.MESSAGE_TYPES);
      else if (how === 3) base.aud = r.pick(['did:key:zElsewhere', w.node.did, '']);
      else if (how === 4) base.expires_at = new Date(w.now - 1000).toISOString();
      else if (how === 5) base.id = known.envelopes.length ? r.pick(known.envelopes).id : 'm-again';
      else if (how === 6 && body.terms && typeof body.terms === 'object') body.terms[r.pick(['obligations', 'units', 'currency', 'provider', 'customer', 'rail', 'cancellation'])] = junk();
      else if (how === 7) base.from = r.pick(keys).did;
      else base.created_at = r.pick([new Date(w.now + 86400000 * 365).toISOString(), 'yesterday', new Date(w.now).toISOString()]);
    }
    let envelope = base;
    if (r.chance(0.7)) {
      try {
        envelope = P.signObject({ ...base, sig: undefined }, signer);
      } catch { /* what cannot be signed is sent as it is */ }
    }
    const path = envelope.type === 'query' && r.chance(0.8) ? 'query' : 'messages';
    const how = r.next();
    const req = how < 0.05 ? { now: w.now, path, raw: JSON.stringify({ envelope }).slice(0, 5 + r.int(200)) } // cut off in the middle
      : how < 0.07 ? { now: w.now, path, raw: JSON.stringify({ envelope: { ...envelope, body: { x: 'a'.repeat(how < 0.06 ? 1200000 : TOO_LARGE + 1000) } } }) } // large, and larger than a node reads
        : how < 0.1 ? { now: w.now, path, body: r.pick([null, [], 'x', { envelope: junk() }, { envelope, sidecar: junk() }]) }
          : { now: w.now, path, body: { envelope } };
    const out = await w.send(req);
    note(step, out.broken);
    if (out.json?.receipt?.status === 'recorded' && req.body?.envelope) known.envelopes.push(envelope);
  };

  /** A recorded message again. */
  const again = async () => {
    const sent = known.envelopes.filter((e) => e.type !== 'query');
    if (sent.length) note(step, (await w.send({ now: w.now, path: 'messages', body: { envelope: r.pick(sent) } })).broken);
  };

  const started = Date.now();
  try {
    for (const a of agents.slice(0, 3)) await a.register({ display_name: 'x', kind: 'person' });
    for (; step < steps && Date.now() - started < seconds * 1000 && !found; step++) {
      w.now += 1000 + r.int(3600000);
      const kind = r.next();
      if (kind < 0.5) await ordinary();
      else if (kind < 0.9) await bent();
      else await again();
    }
    if (!found) {
      const broken = await w.restart();
      note(step, broken);
    }
  } finally {
    await w.close();
  }
  const out = { seed, steps: step, requests: w.requests.length, ...w.counts, reached: w.reached, failures, case: null };
  if (found) out.case = await shrink(found, { root, sabotage }, shrinkSeconds);
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const value = (name) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : undefined);
  const root = resolve(value('root') ?? ROOT);
  if (value('replay')) {
    const c = JSON.parse(readFileSync(value('replay'), 'utf8'));
    const broken = await replay(c, { root });
    console.log(broken.length ? `it still fails: ${broken.map((b) => `${b.rule}: ${b.detail}`).join('; ')}` : `it does not fail here (the case was: ${c.rule})`);
    process.exit(broken.length ? 1 : 0);
  }
  const out = await fuzz({ seed: Number(value('seed') ?? 1), steps: Number(value('steps') ?? 400), seconds: Number(value('seconds') ?? 60), root });
  if (out.case && value('out')) {
    mkdirSync(value('out'), { recursive: true });
    writeFileSync(join(value('out'), `fuzz-case-${out.seed}.json`), JSON.stringify(out.case, null, 2) + '\n');
  }
  console.log(JSON.stringify({ ...out, case: out.case ? { rule: out.case.rule, detail: out.case.detail, replays: out.case.replays, requests: out.case.requests.length, cut_down_from: out.case.cut_down_from } : null }, null, 2));
  process.exit(out.failures.length ? 1 : 0);
}
