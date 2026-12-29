// Signed objects: messages, mandates, receipts, node descriptors (spec §4–§6).
//
// One rule for all of them: the signature is Ed25519 over the UTF-8 bytes of
// the canonical JSON of the object without its "sig" member. Every signed
// object carries "ompp" and "object", so a signature made for one kind of
// object can never be presented as another kind.

import { randomUUID } from 'node:crypto';
import { canonicalize, hashOf, unsigned } from './canonical.js';
import { b64u, fromB64u, verifyBytes } from './keys.js';

export const OMPP_VERSION = '0.1';

export const MESSAGE_TYPES = [
  'participant.register', 'inquiry.send', 'listing.publish', 'listing.withdraw', 'blob.put', 'access.request', 'access.grant',
  'access.revoke', 'proposal.submit', 'proposal.withdraw', 'proposal.decline', 'proposal.accept', 'contract.cancel', 'contract.notice',
  'delivery.submit', 'delivery.accept', 'delivery.reject', 'delivery.lapse', 'settlement.instruct', 'mandate.revoke', 'query',
];

/**
 * Scope an agent's mandate must contain per message type. null = principal only, never
 * delegable; an array = any one of these. Amendments need "contract:amend" in addition
 * (checked where the proposal is known to be one, spec §6.3). "mechanism:award" alone covers
 * only the acceptance a mechanism of the listing decides (spec §10.7).
 */
export const REQUIRED_SCOPE = {
  'participant.register': null,
  'mandate.revoke': null,
  'inquiry.send': 'inquiry:write',
  'listing.publish': 'listing:write',
  'listing.withdraw': 'listing:write',
  'blob.put': ['listing:write', 'delivery:submit'],
  'access.request': 'access:request',
  'access.grant': 'access:grant',
  'access.revoke': 'access:grant',
  'proposal.submit': 'proposal:write',
  'proposal.withdraw': 'proposal:write',
  'proposal.decline': 'proposal:write',
  'proposal.accept': ['proposal:accept', 'mechanism:award'],
  'contract.cancel': 'contract:cancel',
  'contract.notice': 'contract:notice',
  'delivery.submit': 'delivery:submit',
  'delivery.accept': 'delivery:review',
  'delivery.reject': 'delivery:review',
  'delivery.lapse': 'delivery:submit',
  'settlement.instruct': 'settlement:instruct',
  query: 'read',
};

export const isoNow = (ms = Date.now()) => new Date(ms).toISOString();

const TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

/**
 * Milliseconds since the epoch for an OMPP time string, or null if the string
 * is not a real instant. "2027-02-30T00:00:00Z" and "2027-13-01T00:00:00Z"
 * match the schema pattern but name no point in time; runtimes disagree on
 * what to do with them, so OMPP rejects them (spec §5.1).
 */
export function parseTime(iso) {
  const m = typeof iso === 'string' ? TIME.exec(iso) : null;
  if (!m) return null;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
  const t = Date.UTC(y, mo - 1, d, h, mi, sec, m[7] ? Number(m[7].padEnd(3, '0')) : 0);
  const b = new Date(t);
  const real = y >= 1970 && b.getUTCFullYear() === y && b.getUTCMonth() === mo - 1 && b.getUTCDate() === d && b.getUTCHours() === h && b.getUTCMinutes() === mi && b.getUTCSeconds() === sec;
  return real ? t : null;
}

/** Path of the first string inside `value` that has the shape of a time but is not a real instant; null if there is none. */
export function findImpossibleTime(value, path = '$') {
  if (typeof value === 'string') return TIME.test(value) && parseTime(value) === null ? path : null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const p = findImpossibleTime(value[i], `${path}[${i}]`);
      if (p) return p;
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const p = findImpossibleTime(v, `${path}.${k}`);
      if (p) return p;
    }
  }
  return null;
}

/** Bytes that are signed for a given object. */
export function signingBytes(obj) {
  return Buffer.from(canonicalize(unsigned(obj)), 'utf8');
}

/** Returns a copy of `obj` with a signature by `key`. */
export function signObject(obj, key) {
  const body = unsigned(obj);
  return { ...body, sig: { alg: 'ed25519', value: b64u(key.sign(signingBytes(body))) } };
}

/** True if `obj.sig` is a valid signature by `did` over the rest of `obj`. */
export function verifyObject(obj, did) {
  if (!obj || typeof obj !== 'object' || !obj.sig || obj.sig.alg !== 'ed25519' || typeof obj.sig.value !== 'string') return false;
  let bytes;
  try {
    bytes = signingBytes(obj);
  } catch {
    return false;
  }
  return verifyBytes(did, bytes, fromB64u(obj.sig.value));
}

/** Content hash of a signed object: hash of what was signed (signature excluded). */
export function contentHash(obj) {
  return hashOf(unsigned(obj));
}

export function newMessageId() {
  return 'm-' + randomUUID();
}

/**
 * Build and sign a message envelope.
 * @param {object} p
 * @param {import('./keys.js').Key} p.key       signer (principal or agent)
 * @param {string} p.type
 * @param {any} p.body
 * @param {string} p.aud                         DID of the node that must process it
 * @param {any} [p.mandate]                   required when acting for another principal
 * @param {number} [p.ttlSeconds=600]
 * @param {number} [p.now]
 * @param {string} [p.id]
 */
export function buildEnvelope({ key, type, body, aud, mandate, ttlSeconds = 600, now = Date.now(), id }) {
  const env = {
    ompp: OMPP_VERSION,
    object: 'message',
    id: id ?? newMessageId(),
    type,
    from: key.did,
    aud,
    created_at: isoNow(now),
    expires_at: isoNow(now + ttlSeconds * 1000),
    body,
  };
  if (mandate) {
    env.on_behalf_of = mandate.principal;
    env.mandate = mandate;
  }
  return signObject(env, key);
}

/** Build and sign a mandate. `principalKey` signs; `agent` is the agent's DID. */
export function buildMandate({ principalKey, agent, scopes, limits, constraints, notBefore = Date.now(), expiresAt, note }) {
  const m = {
    ompp: OMPP_VERSION,
    object: 'mandate',
    principal: principalKey.did,
    agent,
    scopes,
    not_before: isoNow(notBefore),
    expires_at: isoNow(expiresAt),
  };
  if (limits) m.limits = limits;
  if (constraints) m.constraints = constraints;
  if (note) m.note = note;
  return signObject(m, principalKey);
}

/** A mandate is identified by its content hash. */
export const mandateId = (mandate) => contentHash(mandate);

/** Terms are identified by their content hash. */
export const termsHash = (terms) => hashOf(terms);

export const SKEW = 300_000; // clocks may differ by this much (spec §5.2 row 9)

/** What a mandate can be seen to lack for the message it came with, without asking the host (spec §6.3). */
export function authorityProblems(env) {
  const m = env.mandate;
  const out = [];
  const scope = REQUIRED_SCOPE[env.type];
  if (scope === null) out.push(`only the principal can send ${env.type}`);
  else if (![scope].flat().some((s) => m.scopes?.includes(s))) out.push(`the mandate lacks the scope for ${env.type}`);
  if (env.body?.terms?.amends && !m.scopes?.includes('contract:amend')) out.push('the mandate lacks the scope contract:amend');
  if (m.constraints?.nodes && !m.constraints.nodes.includes(env.aud)) out.push('the mandate is not valid at this node');
  // The host judged by the time of receipt. What can be seen here: the two validity windows never met.
  if (!(parseTime(env.created_at) - SKEW < parseTime(m.expires_at) && parseTime(env.expires_at) > parseTime(m.not_before))) out.push('the mandate was not valid when the message was');
  return out;
}

/** Whether two base URLs are the same address. A node's descriptor names its own (spec §14.1). */
export function sameAddress(a, b) {
  try {
    const norm = (x) => new URL(x).href.replace(/\/+$/, '');
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}
