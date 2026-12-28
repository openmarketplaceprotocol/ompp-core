#!/usr/bin/env node
// Everything that is checked before a commit is called a candidate, in one command: the repository's own check, and
// the smoke check of a node that starts, answers, takes something in and is the same node after a restart. It runs on
// this machine, deploys nothing and publishes nothing.
//
//   npm run release:check
//   npm run release:check -- --previous DIR         also: the version before, unpacked in DIR, takes over the same data and hands it back
//   npm run release:check -- --previous-ref REF     the same, with the version before taken from a commit of this repository
//
// A first version has no version before it: then there is nothing to go back to, and the smoke check says how many
// steps it made without one.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const { values: a } = parseArgs({ options: { previous: { type: 'string' }, 'previous-ref': { type: 'string' } } });
const before = a.previous ? ['--previous', a.previous] : a['previous-ref'] ? ['--previous-ref', a['previous-ref']] : [];
const steps = [
  ['the repository\'s check', 'npm', ['run', 'check']],
  [`start, answer, restart${before.length ? `, and back to ${before[1]} and forward again` : ''}`, process.execPath, ['scripts/smoke.js', '--tree', '.', ...before]],
];
let failed = 0;
for (const [what, command, args] of steps) {
  const t = Date.now();
  const r = spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: 1_500_000 });
  const ok = r.status === 0;
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok    ' : 'FAILED'} ${what} (${Math.round((Date.now() - t) / 1000)} s)${ok ? '' : `\n${`${r.stdout}${r.stderr}`.slice(-1500)}`}`);
}
console.log(failed ? `\n${failed} of ${steps.length} failed. This commit is no candidate.` : `\nAll ${steps.length} passed. What is left before a candidate is a person's decision.`);
process.exit(failed ? 1 : 0);
