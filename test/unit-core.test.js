// Unit tests for the parts every implementation must reproduce exactly:
// canonical JSON, hashes, did:key, signatures, and the schema validator.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, hashOf, sha256 } from '../src/core/canonical.js';
import { Key, base58Encode, base58Decode, didFromPublicKey, publicKeyFromDid, verifyBytes } from '../src/core/keys.js';
import { buildEnvelope, buildMandate, signObject, verifyObject, contentHash, mandateId, MESSAGE_TYPES, REQUIRED_SCOPE, parseTime, findImpossibleTime } from '../src/core/envelope.js';
import { SchemaRegistry, loadSpecSchemas } from '../src/core/schema.js';
import { Journal, JournalError } from '../src/node/journal.js';

test('canonical JSON: sorted keys, no whitespace, JSON string escaping', () => {
  assert.equal(canonicalize({ b: 1, a: [true, null, '€\n"'], é: { z: 0, y: -5 } }), '{"a":[true,null,"€\\n\\""],"b":1,"é":{"y":-5,"z":0}}');
  assert.equal(canonicalize({}), '{}');
  assert.equal(canonicalize([]), '[]');
  assert.equal(canonicalize('\u0000\u001f'), '"\\u0000\\u001f"');
  assert.equal(canonicalize(-0), '0');
  assert.equal(canonicalize({ a: undefined, b: 1 }), '{"b":1}');
});

test('canonical JSON: keys sort by UTF-16 code unit, not code point (RFC 8785)', () => {
  // U+1F600 is encoded as D83D DE00, which sorts before U+FF5E in UTF-16 order
  // but after it in code point order.
  assert.equal(canonicalize({ '\uff5e': 1, '\u{1f600}': 2 }), '{"\u{1f600}":2,"\uff5e":1}');
});

test('canonical JSON: refuses what cannot be reproduced across languages', () => {
  for (const bad of [1.5, NaN, Infinity, 2 ** 53, { a: 0.1 }, [undefined], new Date(), '\ud800', { '\udc00': 1 }, () => 1, 10n]) {
    assert.throws(() => canonicalize(bad), TypeError);
  }
});

test('hashes: sha256 over canonical bytes', () => {
  assert.equal(sha256(''), 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(hashOf({ b: 1, a: 2 }), hashOf({ a: 2, b: 1 }));
  assert.equal(hashOf({ a: 2, b: 1 }), sha256('{"a":2,"b":1}'));
});

test('base58btc: known vector and round trip with leading zeros', () => {
  assert.equal(base58Encode(Buffer.from('Hello World!')), '2NEpo7TZRRrLZSi2U');
  const bytes = Buffer.from([0, 0, 1, 2, 3, 255]);
  assert.deepEqual(base58Decode(base58Encode(bytes)), bytes);
  assert.throws(() => base58Decode('0OIl'));
});

test('Ed25519: RFC 8032 section 7.1 test vector 1', () => {
  const key = new Key(Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex'));
  assert.equal(publicKeyFromDid(key.did).toString('hex'), 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  const sig = key.sign(Buffer.alloc(0));
  assert.equal(sig.toString('hex'), 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b');
  assert.ok(verifyBytes(key.did, Buffer.alloc(0), sig));
  assert.ok(!verifyBytes(key.did, Buffer.from('x'), sig));
});

test('did:key: multicodec ed25519-pub, multibase z, round trip', () => {
  const key = Key.generate();
  assert.match(key.did, /^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$/);
  assert.equal(didFromPublicKey(publicKeyFromDid(key.did)), key.did);
  assert.equal(Key.fromJSON(key.exportSecret()).did, key.did);
  assert.ok(!JSON.stringify({ wallet: key }).includes(key.exportSecret().seed), 'serialising a key by accident does not reveal the seed');
  assert.throws(() => publicKeyFromDid('did:web:example.com'));
  // secp256k1 multicodec prefix (0xe7 0x01) must be refused
  assert.throws(() => publicKeyFromDid('did:key:z' + base58Encode(Buffer.concat([Buffer.from([0xe7, 0x01]), Buffer.alloc(32)]))));
  assert.throws(() => Key.fromJSON({ ...key.exportSecret(), did: Key.generate().did }));
});

test('signed objects: any change to any member breaks the signature', () => {
  const key = Key.generate();
  const node = Key.generate().did;
  const env = buildEnvelope({ key, type: 'listing.withdraw', body: { listing_id: 'lst_0123456789' }, aud: node });
  assert.ok(verifyObject(env, key.did));
  assert.ok(!verifyObject(env, Key.generate().did));
  for (const [k, v] of Object.entries({ id: 'm-other-id', type: 'listing.publish', aud: key.did, created_at: '2020-01-01T00:00:00Z', body: { listing_id: 'lst_9999999999' }, ompp: '0.2' })) {
    assert.ok(!verifyObject({ ...env, [k]: v }, key.did), `changing ${k} must break the signature`);
  }
  assert.ok(!verifyObject({ ...env, extra: 1 }, key.did), 'adding a member must break the signature');
  assert.ok(!verifyObject({ ...env, sig: { alg: 'none', value: env.sig.value } }, key.did));
  assert.ok(!verifyObject({ ...env, sig: undefined }, key.did));
  // The content hash ignores the signature and is stable under key order.
  const reordered = Object.fromEntries(Object.entries(env).reverse());
  assert.equal(contentHash(reordered), contentHash(env));
});

test('signed objects: a mandate cannot be passed off as a message', () => {
  const principal = Key.generate();
  const agent = Key.generate();
  const m = buildMandate({ principalKey: principal, agent: agent.did, scopes: ['read'], expiresAt: Date.now() + 1000 });
  assert.ok(verifyObject(m, principal.did));
  assert.equal(m.object, 'mandate');
  assert.match(mandateId(m), /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(mandateId(m), mandateId(signObject({ ...m, scopes: ['read', 'proposal:write'] }, principal)));
  const reg = loadSpecSchemas();
  assert.ok(reg.validate('https://openmarketplaceprotocol.org/schemas/0.1/envelope.schema.json', m).length > 0);
});

test('every message type has a body schema and a scope rule', () => {
  const reg = loadSpecSchemas();
  for (const type of MESSAGE_TYPES) {
    assert.ok(reg.has(`https://openmarketplaceprotocol.org/schemas/0.1/bodies.schema.json#/$defs/${type}`), `no body schema for ${type}`);
    assert.ok(type in REQUIRED_SCOPE, `no scope rule for ${type}`);
  }
});

test('schema validator: keyword subset behaves as JSON Schema 2020-12', () => {
  const reg = new SchemaRegistry().add({
    $id: 'urn:t:base',
    $defs: { pos: { type: 'integer', minimum: 1 }, name: { type: 'string', minLength: 2, maxLength: 4, pattern: '^[a-z]+$' } },
  }).add({
    $id: 'urn:t:obj',
    type: 'object',
    required: ['n'],
    additionalProperties: false,
    properties: {
      n: { $ref: 'urn:t:base#/$defs/pos' },
      name: { $ref: 'urn:t:base#/$defs/name' },
      tags: { type: 'array', items: { enum: ['a', 'b'] }, minItems: 1, maxItems: 2, uniqueItems: true },
      opt: { anyOf: [{ type: 'null' }, { const: 'x' }] },
      one: { oneOf: [{ type: 'integer' }, { type: 'number', minimum: 10 }] },
      all: { allOf: [{ type: 'integer' }, { maximum: 5 }] },
      map: { type: 'object', propertyNames: { pattern: '^k' }, additionalProperties: { type: 'boolean' } },
      self: { $ref: '#/properties/n' },
    },
  });
  const ok = (d) => assert.deepEqual(reg.validate('urn:t:obj', d), []);
  const bad = (d) => assert.ok(reg.validate('urn:t:obj', d).length > 0, JSON.stringify(d));
  ok({ n: 1 });
  ok({ n: 3, name: 'abc', tags: ['a', 'b'], opt: null, one: 3, all: 5, map: { k1: true }, self: 2 });
  bad({});
  bad({ n: 0 });
  bad({ n: 1.5 });
  bad({ n: '1' });
  bad({ n: 1, extra: true });
  bad({ n: 1, name: 'a' });
  bad({ n: 1, name: 'abcde' });
  bad({ n: 1, name: 'AB' });
  bad({ n: 1, tags: [] });
  bad({ n: 1, tags: ['a', 'a'] });
  bad({ n: 1, tags: ['a', 'b', 'a'] });
  bad({ n: 1, tags: ['c'] });
  bad({ n: 1, opt: 'y' });
  bad({ n: 1, one: 12 }); // matches both branches
  bad({ n: 1, all: 6 });
  bad({ n: 1, map: { x: true } });
  bad({ n: 1, map: { k: 1 } });
  bad({ n: 1, self: 0 });
  bad([]);
  bad(null);
});

test('schema validator: refuses to load a schema with a keyword it does not implement', () => {
  assert.throws(() => new SchemaRegistry().add({ $id: 'urn:t:x', type: 'object', if: {}, then: {} }), /unsupported keyword "if"/);
  assert.throws(() => new SchemaRegistry().add({ $id: 'urn:t:y', properties: { a: { format: 'date' } } }), /unsupported keyword "format"/);
});

test('journal: append, reload, and continue the chain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ompp-journal-'));
  try {
    const file = join(dir, 'journal.jsonl');
    const j = new Journal(file, 'node-a');
    assert.deepEqual(j.load().entries, []);
    const e1 = j.append({ at: '2026-01-01T00:00:00.000Z', kind: 'internal', internal: { n: 1 } });
    const e2 = j.append({ at: '2026-01-01T00:00:01.000Z', kind: 'internal', internal: { n: 2 } });
    assert.equal(e1.seq, 1);
    assert.equal(e2.prev, e1.hash);
    j.close();
    const j2 = new Journal(file, 'node-a');
    const loaded = j2.load();
    assert.equal(loaded.entries.length, 2);
    assert.equal(j2.head, e2.hash);
    assert.equal(j2.append({ at: 'x', kind: 'internal', internal: {} }).seq, 3);
    j2.close();
    // A journal belongs to one node: another genesis does not accept it.
    assert.throws(() => new Journal(file, 'node-b').load(), JournalError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('journal: a torn final write is discarded, damage elsewhere is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ompp-journal-'));
  try {
    const file = join(dir, 'journal.jsonl');
    const j = new Journal(file, 'n');
    j.load();
    for (let i = 0; i < 3; i++) j.append({ at: 't', kind: 'internal', internal: { i } });
    j.close();
    const intact = readFileSync(file, 'utf8');

    // crash in the middle of writing entry 4
    appendFileSync(file, '{"seq":4,"prev":"sha256:abc","kind":"inter');
    const j2 = new Journal(file, 'n');
    const r = j2.load();
    assert.equal(r.entries.length, 3);
    assert.ok(r.recovered > 0);
    j2.close();
    assert.equal(readFileSync(file, 'utf8'), intact);

    const lines = intact.trimEnd().split('\n');
    const variants = {
      'edited entry': [lines[0], lines[1].replace('"i":1', '"i":9'), lines[2]],
      'removed entry': [lines[0], lines[2]],
      'reordered entries': [lines[1], lines[0], lines[2]],
      'garbage line': [lines[0], 'not json', lines[2]],
    };
    for (const [what, ls] of Object.entries(variants)) {
      writeFileSync(file, ls.join('\n') + '\n');
      assert.throws(() => new Journal(file, 'n').load(), JournalError, what);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('times: only real instants are accepted', () => {
  assert.equal(parseTime('2027-01-15T09:00:00Z'), Date.UTC(2027, 0, 15, 9));
  assert.equal(parseTime('2027-01-15T09:00:00.5Z'), Date.UTC(2027, 0, 15, 9, 0, 0, 500));
  assert.equal(parseTime('2028-02-29T23:59:59.999Z'), Date.UTC(2028, 1, 29, 23, 59, 59, 999));
  for (const bad of ['2027-02-29T00:00:00Z', '2027-02-30T00:00:00Z', '2027-13-01T00:00:00Z', '2027-00-10T00:00:00Z', '2027-01-01T24:00:00Z', '2027-01-01T23:60:00Z', '2027-01-01T23:59:60Z',
    '1969-12-31T23:59:59Z', '0001-01-01T00:00:00Z', '2027-01-15T09:00:00+01:00', '2027-01-15 09:00:00Z', '2027-01-15T09:00:00', 1, null]) {
    assert.equal(parseTime(bad), null, String(bad));
  }
  assert.equal(findImpossibleTime({ a: [{ t: '2027-01-15T09:00:00Z' }], note: 'not a time' }), null);
  assert.equal(findImpossibleTime({ a: [{ t: '2027-01-15T09:00:00Z' }, { t: '2027-02-30T00:00:00Z' }] }), '$.a[1].t');
});
