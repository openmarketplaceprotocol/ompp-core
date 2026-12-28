#!/usr/bin/env node
// Move every schema, profile and rail identifier to another base address.
//
//   node scripts/rebase-ids.js https://example.org
//
// The identifiers are names under one base (src/core/ids.js). Until the
// project controls that domain, the base is provisional; this script makes
// changing it one command. It rewrites all text files and regenerates the
// test vectors. Run `npm test` afterwards.

import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './lib.js';
import { ID_BASE } from '../src/core/ids.js';

const next = (process.argv[2] ?? '').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9.-]+(\/[\x21-\x7e]*)?$/.test(next)) {
  console.error('usage: node scripts/rebase-ids.js https://<domain>[/<path>]');
  process.exit(2);
}
if (next === ID_BASE) {
  console.log('the base is already ' + ID_BASE);
  process.exit(0);
}
const skip = new Set(['.git', '.data', 'node_modules', 'evidence', 'test-vectors']);
let changed = 0;
const walk = (dir) => {
  for (const f of readdirSync(dir)) {
    if (skip.has(f)) continue;
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(js|json|md|py|html|css)$/.test(f)) {
      const text = readFileSync(p, 'utf8');
      if (!text.includes(ID_BASE)) continue;
      writeFileSync(p, text.split(ID_BASE).join(next));
      changed++;
    }
  }
};
walk(ROOT);
const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'make-vectors.js')], { stdio: 'inherit' });
console.log(`${changed} files rewritten from ${ID_BASE} to ${next}; test vectors regenerated. Now run: npm test`);
process.exit(r.status ?? 1);
