// Runner for conformance case files (format "ompp-cases/0.1", described in
// conformance/README.md). A case file is data: actors, a setup, and cases made
// of messages with the outcome a conforming node must give. This runner plays
// them against a node over HTTP. conformance/wire_client.py contains a second
// runner, written independently, for the same files.

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Key } from '../src/core/keys.js';
import { buildEnvelope, buildMandate, verifyObject, contentHash, sameAddress } from '../src/core/envelope.js';

const MANDATE_DAYS = 30; // the lifetime the format gives every mandate: proposals in case files ask for days
const WAIT_MS = 10_000; // how long a query with "wait" is repeated
const WAIT_STEP_MS = 250;

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** One step of a path: a member of an object or an element of a list; undefined if there is none. */
const child = (v, k) => {
  if (Array.isArray(v)) return Number.isInteger(k) && k >= 0 && k < v.length ? v[k] : undefined;
  return isObject(v) && typeof k === 'string' && Object.hasOwn(v, k) ? v[k] : undefined;
};

class Run {
  constructor(file, url, node) {
    Object.assign(this, { file, url, node, vars: {}, actors: {} });
    const now = Date.now();
    for (const name of Object.keys(file.actors)) this.actors[name] = { key: Key.generate(), mandate: null };
    for (const [name, spec] of Object.entries(file.actors)) {
      if (!spec.agent_of) continue;
      this.actors[name].mandate = buildMandate({
        principalKey: this.actors[spec.agent_of].key, agent: this.actors[name].key.did, scopes: spec.scopes, limits: spec.limits,
        notBefore: now - 5000, expiresAt: now + MANDATE_DAYS * 86400_000,
      });
    }
  }

  text(name) {
    const v = this.file.define?.[name];
    if (typeof v !== 'string') throw new Error(`"${name}" is not a defined text`);
    return v;
  }

  expr(e) {
    const [fn, arg] = e.includes(':') ? [e.slice(0, e.indexOf(':')), e.slice(e.indexOf(':') + 1)] : [e, null];
    if (arg !== null) {
      if (fn === 'did') return this.actors[arg].key.did;
      if (fn === 'in') {
        const m = /^(\d+)([dhs])$/.exec(arg);
        if (!m) throw new Error(`\${in:${arg}} is not a number of days, hours or seconds`);
        return new Date(Date.now() + Number(m[1]) * { d: 86400_000, h: 3600_000, s: 1000 }[m[2]]).toISOString();
      }
      if (fn === 'sha256') return 'sha256:' + createHash('sha256').update(this.text(arg), 'utf8').digest('hex');
      if (fn === 'size') return Buffer.byteLength(this.text(arg), 'utf8');
      if (fn === 'b64') return Buffer.from(this.text(arg), 'utf8').toString('base64');
    }
    if (e === 'node') return this.node;
    if (Object.hasOwn(this.vars, e)) return this.vars[e];
    if (this.file.define && Object.hasOwn(this.file.define, e)) return this.resolve(this.file.define[e]);
    throw new Error(`unknown placeholder \${${e}}`);
  }

  resolve(v) {
    if (typeof v === 'string') {
      const whole = /^\$\{([^}]*)\}$/.exec(v);
      if (whole) return clone(this.expr(whole[1]));
      return v.replace(/\$\{([^}]*)\}/g, (_, e) => {
        const x = this.expr(e);
        if (typeof x !== 'string' && typeof x !== 'number') throw new Error('only a text or a number can be inserted into a longer string');
        return String(x);
      });
    }
    if (Array.isArray(v)) return v.map((x) => this.resolve(x));
    if (v && typeof v === 'object') {
      if (Object.hasOwn(v, '$use')) {
        const base = clone(this.expr(v.$use)); // a variable, otherwise the definition: never changed in place
        for (const [path, value] of v.$set ?? []) this.set(base, path, this.resolve(value));
        for (const path of v.$unset ?? []) this.unset(base, path);
        return base;
      }
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [this.resolve(k), this.resolve(x)]));
    }
    return v;
  }

  /** The value that holds the last element of a path, and that element. */
  holder(root, path) {
    const keys = path.map((k) => this.resolve(k));
    let o = root;
    for (const k of keys.slice(0, -1)) {
      o = child(o, k);
      if (o === undefined || o === null) throw new Error(`path ${JSON.stringify(keys)} does not exist`);
    }
    return [o, keys.at(-1), keys];
  }

  set(root, path, value) {
    const [o, k, keys] = this.holder(root, path);
    // a member of an object is set or added; an element of a list can only be replaced
    if (Array.isArray(o) ? child(o, k) === undefined : !(isObject(o) && typeof k === 'string')) throw new Error(`$set: nothing can be set at ${JSON.stringify(keys)}`);
    o[k] = value;
  }

  unset(root, path) {
    const [o, k, keys] = this.holder(root, path);
    if (!isObject(o) || !Object.hasOwn(o, k)) throw new Error(`$unset: no member at ${JSON.stringify(keys)}`);
    delete o[k];
  }

  /** Compare values at paths in `root`; returns the first difference as text, or null. */
  differs(root, checks) {
    for (const [path, wanted] of checks ?? []) {
      let v = root;
      for (const step of path) {
        const k = this.resolve(step);
        if (isObject(k)) v = Array.isArray(v) ? v.find((x) => isObject(x) && Object.entries(k).every(([m, w]) => Object.hasOwn(x, m) && isDeepStrictEqual(x[m], w))) : undefined;
        else v = child(v, k);
        if (v === undefined) break;
      }
      const want = this.resolve(wanted);
      if (!isDeepStrictEqual(v, want)) return `${JSON.stringify(path)} is ${JSON.stringify(v)}, expected ${JSON.stringify(want)}`;
    }
    return null;
  }

  async post(path, payload) {
    const res = await fetch(this.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    return res.json();
  }

  envelope(actor, type, body) {
    const a = this.actors[actor];
    if (!a) throw new Error(`unknown actor "${actor}"`);
    return buildEnvelope({ key: a.key, type, body, aud: this.node, mandate: a.mandate ?? undefined });
  }

  async step(s) {
    if (s.run) {
      const steps = this.file.define?.[s.run];
      if (!Array.isArray(steps)) throw new Error(`"${s.run}" is not a defined list of steps`);
      for (const [name, value] of Object.entries(s.with ?? {})) this.vars[name] = this.resolve(value);
      for (const sub of steps) await this.step(sub);
      return;
    }
    const expect = s.expect ?? 'recorded';
    if (s.query) {
      const who = `${s.as} query ${s.query}`;
      for (const until = Date.now() + WAIT_MS; ;) {
        const out = await this.post('/ompp/v0/query', { envelope: this.envelope(s.as, 'query', { q: s.query, params: this.resolve(s.params ?? {}) }) });
        const got = out.error ? out.error.code : 'recorded';
        const difference = got !== expect ? `expected ${expect}, got ${got}` : got === 'recorded' ? this.differs(out.result, s.check) : null;
        if (!difference) return;
        // "wait": the outcome and the checks describe what the host reaches by itself or with time,
        // such as the report of a rail or the close of an auction
        if (!s.wait || Date.now() >= until) throw new Error(`${who}: ${difference}`);
        await sleep(WAIT_STEP_MS);
      }
    }
    const who = `${s.as} ${s.send}`;
    const envelope = this.envelope(s.as, s.send, this.resolve(s.body));
    const payload = s.sidecar ? { envelope, sidecar: this.resolve(s.sidecar) } : { envelope };
    const { receipt } = await this.post('/ompp/v0/messages', payload);
    if (!receipt || receipt.node !== this.node || !verifyObject(receipt, this.node)) throw new Error(`${who}: no receipt signed by the node`);
    const got = receipt.status === 'recorded' ? 'recorded' : receipt.error.code;
    if (got !== expect) throw new Error(`${who}: expected ${expect}, got ${got}${receipt.error ? ' (' + receipt.error.message + ')' : ''}`);
    if (got !== 'recorded') {
      if (s.save || s.check) throw new Error(`${who}: "save" and "check" need a recorded message`);
      return;
    }
    if (receipt.message_hash !== contentHash(envelope)) throw new Error(`${who}: receipt is for another message`);
    const difference = this.differs(receipt.result, s.check);
    if (difference) throw new Error(`${who}: result ${difference}`);
    for (const [name, member] of Object.entries(s.save ?? {})) {
      if (!Object.hasOwn(receipt.result, member)) throw new Error(`${who}: the result has no "${member}" to save`);
      this.vars[name] = receipt.result[member];
    }
  }
}

/**
 * Play one case file against a node.
 * @returns {Promise<{about: string, skipped?: string, results: Array<{id: string, ok: boolean, error?: string}>}>}
 */
export async function runCaseFile(file, url) {
  if (file.format !== 'ompp-cases/0.1') throw new Error(`unsupported case format ${file.format}`);
  const descriptor = await (await fetch(url + '/.well-known/ompp')).json();
  if (!verifyObject(descriptor, descriptor.node) || !sameAddress(descriptor.url, url)) throw new Error('node descriptor does not verify');
  const missing = [...(file.requires?.profiles ?? []).filter((p) => !descriptor.profiles.includes(p)), ...(file.requires?.rails ?? []).filter((r) => !descriptor.rails.includes(r))];
  if (missing.length) return { about: file.about, skipped: `node does not offer ${missing.join(', ')}`, results: [] };
  const results = [];
  for (const c of file.cases) {
    const run = new Run(file, url, descriptor.node); // fresh keys for every case: cases cannot influence each other
    try {
      for (const s of [...(file.setup ?? []), ...c.steps]) await run.step(s);
      results.push({ id: c.id, ok: true });
    } catch (e) {
      results.push({ id: c.id, ok: false, error: e.message });
    }
  }
  return { about: file.about, results };
}
