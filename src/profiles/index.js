// Layer 2: profiles (spec §10). A profile is a directory
//   <root>/<name>/<version>/{profile.json, schema.json, README.md, cases.json}
// holding a manifest, a JSON Schema, the normative text and conformance cases.
//
// The core holds no profile and knows none by name. A node offers the profiles its operator
// names, and nothing else:
//   - the directories to read profiles from (`profileDirs`, `--profile-dir`);
//   - for a profile whose manifest declares rules, the code of those rules (`rules`, `--rules`).
// A profile without rules is pure vocabulary: its directory is enough. A profile with rules is
// offered only if the operator handed the node code that implements every rule it declares.
//
// Rule code is a module that says which interface it was written for (docs/profile-interface.md):
//   export const omppRules = { interface: 'ompp-rules/1', profiles: { '<profile id>': { rules: ['R1', ...], onProposal() {...}, ... } } };
// It runs inside the node, with everything the node can do. Only the operator names it; no
// message, listing or peer can make a node load code.

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SPEC_DIR, loadSpecSchemas } from '../core/schema.js';
import { schemaId } from '../core/ids.js';

/** The interface between this node and rule code. A module written for another one is refused. */
export const RULE_INTERFACE = 'ompp-rules/1';

/** What rule code can bring (spec §10.3, §10.7). */
export const HOOKS = ['onProposal', 'onDelivery', 'onListing', 'onBid', 'onAward', 'onRetract', 'sealedUntil', 'result'];

/** Example profiles that exist to show and to test the mechanism. No node offers them unless it is told to. */
export const EXAMPLE_PROFILES = join(SPEC_DIR, 'example-profiles');
const PARTS = ['listing', 'terms', 'delivery'];

/** Every profile directory under the given roots, as { dir, manifest, schema }. */
export function findProfiles(roots) {
  const found = [];
  for (const root of roots) {
    for (const name of readdirSync(root).sort()) {
      if (!statSync(join(root, name)).isDirectory()) continue;
      for (const version of readdirSync(join(root, name)).sort()) {
        const dir = join(root, name, version);
        if (!existsSync(join(dir, 'profile.json'))) continue;
        found.push({ dir, manifest: JSON.parse(readFileSync(join(dir, 'profile.json'), 'utf8')), schema: JSON.parse(readFileSync(join(dir, 'schema.json'), 'utf8')) });
      }
    }
  }
  return found;
}

/**
 * The rule code an operator handed over, checked and put together: profile id -> implementation.
 * Each set says the interface it was written for. Anything that is not what the interface names
 * is refused: a hook under a name the node never calls would be a rule that is silently not applied.
 * @param {Array<{interface: string, profiles: Record<string, any>}>} [sets]
 * @returns {Map<string, any>}
 */
export function ruleSet(sets = []) {
  const rules = new Map();
  for (const set of sets) {
    if (set?.interface !== RULE_INTERFACE) throw new Error(`rule code was written for the interface ${JSON.stringify(set?.interface ?? null)}; this node has ${RULE_INTERFACE}`);
    for (const [id, impl] of Object.entries(set.profiles ?? {})) {
      if (rules.has(id)) throw new Error(`rule code for profile ${id} was handed over twice`);
      const names = Array.isArray(impl?.rules) && impl.rules.every((r) => typeof r === 'string') ? Object.keys(impl).filter((k) => k !== 'rules') : null;
      const odd = names?.filter((k) => (k === 'decides' ? typeof impl[k] !== 'boolean' : !HOOKS.includes(k) || typeof impl[k] !== 'function'));
      if (!names || odd.length) throw new Error(`rule code for profile ${id} is not what the interface ${RULE_INTERFACE} names${odd?.length ? `: ${odd.join(', ')}` : ': it lists no rules'}`);
      rules.set(id, impl);
    }
  }
  return rules;
}

/**
 * Rule code from the files an operator names: each is a module that exports `omppRules`.
 * @param {string[]} files
 */
export async function importRules(files) {
  const sets = [];
  for (const file of files) {
    const { omppRules } = await import(pathToFileURL(resolve(file)).href);
    if (!omppRules) throw new Error(`${file} exports no omppRules`);
    sets.push(omppRules);
  }
  return sets;
}

/**
 * Load profiles into a schema registry and return the ones this node can offer.
 * A malformed profile stops the node; a profile whose rules this node was given no code for
 * is skipped and reported, because offering it would be a false claim.
 * @param {any} registry
 * @param {string[]} [roots]
 * @param {(message: string) => void} [log]
 * @param {Map<string, any>} [rules]   rule code by profile id, as `ruleSet` gives it
 * @returns {Map<string, any>}
 */
export function loadProfiles(registry, roots = [], log = () => {}, rules = new Map()) {
  const profiles = new Map();
  for (const { dir, manifest: m, schema } of findProfiles(roots)) {
    const errors = registry.validate(schemaId('profile-manifest'), m);
    if (errors.length) throw new Error(`profile manifest ${dir}: ${errors.join('; ')}`);
    if (schema.$id !== m.id) throw new Error(`profile ${dir}: schema $id differs from the manifest id`);
    const parts = PARTS.filter((p) => schema.$defs?.[p]);
    if (parts.join() !== PARTS.filter((p) => m.parts.includes(p)).join()) throw new Error(`profile ${m.id}: manifest parts differ from the parts its schema defines`);
    if (m.kind === 'jurisdiction' && !m.restricts) throw new Error(`profile ${m.id}: a jurisdiction profile must restrict a base profile and may add nothing`);
    if (profiles.has(m.id)) throw new Error(`profile ${m.id} is defined twice`);
    const impl = rules.get(m.id);
    const declared = m.rules.map((r) => r.id).sort().join();
    if (declared !== [...(impl?.rules ?? [])].sort().join()) {
      log(`profile ${m.id}: this node has no code for its rules (${declared || 'none'}); not offering it`);
      continue;
    }
    registry.add(schema);
    profiles.set(m.id, { id: m.id, name: m.name, version: m.version, kind: m.kind, status: m.status, restricts: m.restricts ?? null, parts, rules: m.rules, dir, decides: impl?.decides === true, ...Object.fromEntries(HOOKS.map((h) => [h, impl?.[h]])) });
  }
  for (const p of [...profiles.values()]) {
    if (!p.restricts) continue;
    const base = profiles.get(p.restricts);
    if (!base) {
      log(`profile ${p.id}: its base ${p.restricts} is not offered here; not offering it`);
      profiles.delete(p.id);
    } else if (base.restricts) throw new Error(`profile ${p.id}: a restricting profile cannot restrict another restricting profile`);
  }
  return profiles;
}

/** Core schemas plus the profiles of the given directories, for tools and tests that need no node. */
export function loadAll(roots = [], rules = new Map()) {
  const registry = loadSpecSchemas();
  return { registry, profiles: loadProfiles(registry, roots, () => {}, rules) };
}
