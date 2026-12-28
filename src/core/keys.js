// Ed25519 keys as did:key identifiers (spec §2). Node built-ins only.

import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify, randomBytes } from 'node:crypto';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B58_INDEX = new Map([...B58].map((c, i) => [c, i]));
// multicodec ed25519-pub (0xed) as unsigned varint
const ED25519_PUB = Buffer.from([0xed, 0x01]);
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function base58Encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = '1' + s;
  }
  return s;
}

export function base58Decode(str) {
  let n = 0n;
  for (const c of str) {
    const v = B58_INDEX.get(c);
    if (v === undefined) throw new Error('invalid base58 character');
    n = n * 58n + BigInt(v);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of str) {
    if (c !== '1') break;
    bytes.unshift(0);
  }
  return Buffer.from(bytes);
}

export const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const fromB64u = (s) => Buffer.from(s, 'base64url');

export function didFromPublicKey(raw32) {
  if (raw32.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
  return 'did:key:z' + base58Encode(Buffer.concat([ED25519_PUB, raw32]));
}

export function publicKeyFromDid(did) {
  if (typeof did !== 'string' || !did.startsWith('did:key:z')) throw new Error('not a did:key');
  const bytes = base58Decode(did.slice('did:key:z'.length));
  if (bytes.length !== 34 || bytes[0] !== 0xed || bytes[1] !== 0x01) throw new Error('did:key is not an Ed25519 key');
  return bytes.subarray(2);
}

const keyCache = new Map();
function publicKeyObject(did) {
  let k = keyCache.get(did);
  if (!k) {
    k = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, publicKeyFromDid(did)]), format: 'der', type: 'spki' });
    if (keyCache.size > 5000) keyCache.clear();
    keyCache.set(did, k);
  }
  return k;
}

/** A key pair held by its owner. `seed` is the 32-byte Ed25519 private seed. */
export class Key {
  /** @type {Buffer} */ seed; // both redefined below as non-enumerable
  /** @type {import('node:crypto').KeyObject} */ privateKey;

  constructor(seed) {
    if (!Buffer.isBuffer(seed) || seed.length !== 32) throw new Error('seed must be 32 bytes');
    // Not enumerable: the secret does not show up when a key is spread, logged or inspected.
    Object.defineProperty(this, 'seed', { value: seed, enumerable: false, writable: false, configurable: false });
    Object.defineProperty(this, 'privateKey', { value: createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' }), enumerable: false, writable: false, configurable: false });
    const raw = fromB64u(createPublicKey(this.privateKey).export({ format: 'jwk' }).x);
    this.did = didFromPublicKey(raw);
  }
  static generate() {
    return new Key(randomBytes(32));
  }
  static fromJSON(j) {
    const k = new Key(fromB64u(j.seed));
    if (j.did && j.did !== k.did) throw new Error('key file: did does not match seed');
    return k;
  }
  /** The secret, for writing a key file. Deliberately not called toJSON. */
  exportSecret() {
    return { did: this.did, alg: 'ed25519', seed: b64u(this.seed) };
  }
  /** Serialising a key by accident (logs, API answers) must never reveal the seed. */
  toJSON() {
    return { did: this.did, alg: 'ed25519' };
  }
  /** Raw Ed25519 signature (64 bytes) over bytes. */
  sign(bytes) {
    return edSign(null, bytes, this.privateKey);
  }
}

export function verifyBytes(did, bytes, signature) {
  try {
    return signature.length === 64 && edVerify(null, bytes, publicKeyObject(did), signature);
  } catch {
    return false;
  }
}
