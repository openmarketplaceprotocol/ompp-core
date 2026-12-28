// Which pieces of a source file no test ran.
//
// Node's own coverage report adds up what several processes ran, and when it does so it sometimes
// loses a branch nobody took: the same tests give 99.7 % once and 100 % the next time. For the
// files where every branch has to be tried this reads what V8 wrote down in each process
// (NODE_V8_COVERAGE) and counts a character as run only if some process ran it.
//
//   NODE_V8_COVERAGE=/tmp/v8 node --test test/*.test.js; node scripts/untried.js /tmp/v8 src/node/engine.js

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** @returns {Map<string, { line: number, code: string }[] | null>} per file its untried pieces; null if no process loaded it */
export function untried(dir, files) {
  const ran = new Map(files.map((f) => [pathToFileURL(resolve(f)).href, { f, src: readFileSync(f, 'utf8'), seen: null }]));
  for (const name of readdirSync(dir).filter((n) => /^coverage-.*\.json$/.test(n))) {
    for (const script of JSON.parse(readFileSync(join(dir, name), 'utf8')).result) {
      const file = ran.get(script.url);
      if (!file) continue;
      // Ranges nest. Painted from the widest to the narrowest, the innermost one decides.
      const here = new Uint8Array(file.src.length);
      const ranges = script.functions.flatMap((fn) => fn.ranges);
      ranges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
      for (const r of ranges) here.fill(r.count > 0 ? 1 : 0, r.startOffset, r.endOffset);
      file.seen ??= new Uint8Array(file.src.length);
      here.forEach((v, i) => { if (v) file.seen[i] = 1; });
    }
  }
  const out = new Map();
  for (const { f, src, seen } of ran.values()) {
    if (!seen) { out.set(f, null); continue; }
    const pieces = [];
    for (let i = 0; i < src.length; i++) {
      if (seen[i]) continue;
      const start = i;
      while (i < src.length && !seen[i]) i++;
      const code = src.slice(start, i);
      // what is left between a return and the closing brace is no code
      const first = code.search(/[^\s{};]/);
      if (first >= 0) pieces.push({ line: src.slice(0, start + first).split('\n').length, code: code.trim().replace(/\s+/g, ' ').slice(0, 120) });
    }
    out.set(f, pieces);
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [f, pieces] of untried(process.argv[2], process.argv.slice(3))) {
    console.log(`${f}: ${pieces ? pieces.length : 'not loaded'}`);
    for (const p of pieces ?? []) console.log(`  ${p.line}: ${p.code}`);
  }
}
