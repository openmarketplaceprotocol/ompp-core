// Canonical JSON for OMPP 0.1 (spec §3).
//
// This is RFC 8785 (JCS) restricted to a profile that every language can
// reproduce without a number-formatting library:
//   - numbers MUST be integers with |n| <= 2^53 - 1 (no fractions, no exponents)
//   - object keys are sorted by UTF-16 code unit, as JCS requires
//   - strings are serialised exactly as ECMAScript JSON.stringify does
//   - strings MUST be well-formed Unicode (no lone surrogates)
// Within that profile the output is byte-identical to JCS.

import { createHash } from 'node:crypto';

export function canonicalize(value) {
  const out = [];
  write(value, out, '$');
  return out.join('');
}

function write(v, out, path) {
  if (v === null) return void out.push('null');
  switch (typeof v) {
    case 'boolean':
      return void out.push(v ? 'true' : 'false');
    case 'number':
      if (!Number.isSafeInteger(v)) {
        throw new TypeError(`canonical JSON: ${path} is not a safe integer (${v}); OMPP forbids fractional numbers in signed data`);
      }
      return void out.push(Object.is(v, -0) ? '0' : String(v));
    case 'string':
      if (!v.isWellFormed()) throw new TypeError(`canonical JSON: ${path} contains a lone surrogate`);
      return void out.push(JSON.stringify(v));
    case 'object': {
      if (Array.isArray(v)) {
        out.push('[');
        for (let i = 0; i < v.length; i++) {
          if (i) out.push(',');
          if (v[i] === undefined) throw new TypeError(`canonical JSON: ${path}[${i}] is undefined`);
          write(v[i], out, `${path}[${i}]`);
        }
        return void out.push(']');
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError(`canonical JSON: ${path} is not a plain object`);
      }
      // Default JS sort compares UTF-16 code units, which is what JCS specifies.
      const keys = Object.keys(v).sort();
      out.push('{');
      let first = true;
      for (const k of keys) {
        if (v[k] === undefined) continue; // absent, as in JSON.stringify
        if (!k.isWellFormed()) throw new TypeError(`canonical JSON: key at ${path} contains a lone surrogate`);
        if (!first) out.push(',');
        first = false;
        out.push(JSON.stringify(k), ':');
        write(v[k], out, `${path}.${k}`);
      }
      return void out.push('}');
    }
    default:
      throw new TypeError(`canonical JSON: ${path} has unsupported type ${typeof v}`);
  }
}

/** sha256 of raw bytes or a string, formatted as OMPP hash "sha256:<hex>". */
export function sha256(data) {
  return 'sha256:' + createHash('sha256').update(data).digest('hex');
}

/** OMPP content hash of a JSON value: sha256 over its canonical form. */
export function hashOf(value) {
  return sha256(Buffer.from(canonicalize(value), 'utf8'));
}

/** Copy of a signed object without its signature: the bytes that are signed and hashed. */
export function unsigned(obj) {
  const { sig, ...rest } = obj; // eslint-disable-line no-unused-vars
  return rest;
}
