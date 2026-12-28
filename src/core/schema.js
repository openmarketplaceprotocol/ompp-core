// A small JSON Schema validator for the keyword subset OMPP's schemas use
// (spec §12): type, enum, const, properties, required, additionalProperties,
// propertyNames, items, minItems, maxItems, uniqueItems, minLength, maxLength,
// pattern, minimum, maximum, allOf, anyOf, oneOf, $ref, $defs.
//
// Annotations (title, description, $schema, $id) are ignored. Any other
// keyword makes loading fail, so a schema can never be silently under-checked.
// The same schemas are valid JSON Schema 2020-12; tools/crosscheck.py runs
// them through a standard validator and compares verdicts.

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize } from './canonical.js';

const KNOWN = new Set([
  '$schema', '$id', '$defs', '$ref', 'title', 'description', 'type', 'enum', 'const', 'properties', 'required',
  'additionalProperties', 'propertyNames', 'items', 'minItems', 'maxItems', 'uniqueItems', 'minLength', 'maxLength',
  'pattern', 'minimum', 'maximum', 'allOf', 'anyOf', 'oneOf',
]);

export class SchemaRegistry {
  constructor() {
    this.byId = new Map();
    this.regex = new Map();
  }

  add(schema) {
    if (!schema.$id) throw new Error('schema needs $id');
    assertKnownKeywords(schema, schema.$id);
    this.byId.set(schema.$id, schema);
    return this;
  }

  addDir(dir) {
    for (const f of readdirSync(dir).sort()) {
      if (f.endsWith('.schema.json')) this.add(JSON.parse(readFileSync(join(dir, f), 'utf8')));
    }
    return this;
  }

  has(ref) {
    try {
      this.#resolve(ref, null);
      return true;
    } catch {
      return false;
    }
  }

  /** Returns a list of error strings; empty means valid. `ref` is "$id" or "$id#/json/pointer". */
  validate(ref, data) {
    const { schema, base } = this.#resolve(ref, null);
    const errors = [];
    this.#check(schema, data, '$', base, errors);
    return errors;
  }

  #resolve(ref, base) {
    const hashAt = ref.indexOf('#');
    const id = hashAt === -1 ? ref : ref.slice(0, hashAt);
    const pointer = hashAt === -1 ? '' : ref.slice(hashAt + 1);
    const rootId = id || base;
    let node = this.byId.get(rootId);
    if (!node) throw new Error(`unknown schema ${rootId}`);
    if (pointer) {
      for (const part of pointer.split('/').slice(1)) {
        const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
        node = node?.[key];
        if (node === undefined) throw new Error(`unresolvable $ref ${ref}`);
      }
    }
    return { schema: node, base: rootId };
  }

  #re(pattern) {
    let r = this.regex.get(pattern);
    if (!r) this.regex.set(pattern, (r = new RegExp(pattern, 'u')));
    return r;
  }

  #check(s, v, path, base, errors) {
    if (s === true) return;
    if (s === false) return void errors.push(`${path}: not allowed`);
    if (s.$ref) {
      const r = this.#resolve(s.$ref, base);
      this.#check(r.schema, v, path, r.base, errors);
    }
    if (s.type !== undefined) {
      const types = Array.isArray(s.type) ? s.type : [s.type];
      if (!types.some((t) => TYPES[t](v))) return void errors.push(`${path}: expected ${types.join('|')}, got ${typeName(v)}`);
    }
    if (s.const !== undefined && !deepEqual(v, s.const)) errors.push(`${path}: must equal ${JSON.stringify(s.const)}`);
    if (s.enum && !s.enum.some((e) => deepEqual(v, e))) errors.push(`${path}: must be one of ${JSON.stringify(s.enum)}`);

    if (typeof v === 'string') {
      const len = [...v].length;
      if (s.minLength !== undefined && len < s.minLength) errors.push(`${path}: shorter than ${s.minLength}`);
      if (s.maxLength !== undefined && len > s.maxLength) errors.push(`${path}: longer than ${s.maxLength}`);
      if (s.pattern !== undefined && !this.#re(s.pattern).test(v)) errors.push(`${path}: does not match ${s.pattern}`);
    } else if (typeof v === 'number') {
      if (s.minimum !== undefined && v < s.minimum) errors.push(`${path}: less than ${s.minimum}`);
      if (s.maximum !== undefined && v > s.maximum) errors.push(`${path}: greater than ${s.maximum}`);
    } else if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems) errors.push(`${path}: fewer than ${s.minItems} items`);
      if (s.maxItems !== undefined && v.length > s.maxItems) errors.push(`${path}: more than ${s.maxItems} items`);
      if (s.uniqueItems) {
        const seen = new Set();
        for (const item of v) {
          const k = stable(item);
          if (seen.has(k)) {
            errors.push(`${path}: items are not unique`);
            break;
          }
          seen.add(k);
        }
      }
      if (s.items !== undefined) v.forEach((item, i) => this.#check(s.items, item, `${path}[${i}]`, base, errors));
    } else if (v !== null && typeof v === 'object') {
      for (const k of s.required ?? []) {
        if (!Object.hasOwn(v, k)) errors.push(`${path}: missing required property "${k}"`);
      }
      const props = s.properties ?? {};
      for (const [k, val] of Object.entries(v)) {
        if (s.propertyNames) this.#check(s.propertyNames, k, `${path}{${k}}`, base, errors);
        if (Object.hasOwn(props, k)) this.#check(props[k], val, `${path}.${k}`, base, errors);
        else if (s.additionalProperties !== undefined) {
          if (s.additionalProperties === false) errors.push(`${path}: unknown property "${k}"`);
          else this.#check(s.additionalProperties, val, `${path}.${k}`, base, errors);
        }
      }
    }

    if (s.allOf) for (const sub of s.allOf) this.#check(sub, v, path, base, errors);
    if (s.anyOf) {
      const ok = s.anyOf.some((sub) => this.#passes(sub, v, base));
      if (!ok) errors.push(`${path}: matches none of anyOf`);
    }
    if (s.oneOf) {
      const n = s.oneOf.filter((sub) => this.#passes(sub, v, base)).length;
      if (n !== 1) errors.push(`${path}: matches ${n} of oneOf, expected exactly 1`);
    }
  }

  #passes(s, v, base) {
    const e = [];
    this.#check(s, v, '$', base, e);
    return e.length === 0;
  }
}

function assertKnownKeywords(s, where) {
  if (typeof s !== 'object' || s === null) return;
  if (Array.isArray(s)) throw new Error(`schema ${where}: a list where a schema belongs`);
  for (const [k, v] of Object.entries(s)) {
    if (!KNOWN.has(k)) throw new Error(`schema ${where}: unsupported keyword "${k}"`);
    // Without this, a misspelt type would load and then refuse every value.
    if (k === 'type') for (const t of [v].flat()) if (!Object.hasOwn(TYPES, t)) throw new Error(`schema ${where}: unknown type "${t}"`);
    if (k === 'properties' || k === '$defs') {
      for (const [name, sub] of Object.entries(v)) assertKnownKeywords(sub, `${where}/${k}/${name}`);
    } else if (['items', 'additionalProperties', 'propertyNames'].includes(k)) {
      assertKnownKeywords(v, `${where}/${k}`);
    } else if (['allOf', 'anyOf', 'oneOf'].includes(k)) {
      v.forEach((sub, i) => assertKnownKeywords(sub, `${where}/${k}/${i}`));
    }
  }
}

const TYPES = {
  null: (v) => v === null,
  boolean: (v) => typeof v === 'boolean',
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
  array: (v) => Array.isArray(v),
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
};
const typeName = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const stable = (v) => {
  try {
    return canonicalize(v);
  } catch {
    return JSON.stringify(v);
  }
};
const deepEqual = (a, b) => stable(a) === stable(b);

const here = dirname(fileURLToPath(import.meta.url));
export const SPEC_DIR = join(here, '..', '..', 'spec');

/** Registry preloaded with the core schemas. Profiles are added by src/profiles/index.js. */
export function loadSpecSchemas() {
  return new SchemaRegistry().addDir(join(SPEC_DIR, 'schemas'));
}
