#!/usr/bin/env node
// The quality gate in one command:
//
//   npm run check              everything, offline
//   npm run check -- --online  also asks the npm registry about known vulnerabilities
//
// CI runs exactly this. The product has no dependencies; ESLint and TypeScript are pinned
// development tools (package-lock.json) and take no part in running it.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, cpSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { untried } from './untried.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const online = process.argv.includes('--online');
const node = process.execPath;
const run = (cmd, args, { cwd = ROOT, ms = 180_000, env = process.env } = {}) => new Promise((resolve) => {
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const timer = setTimeout(() => child.kill('SIGKILL'), ms);
  child.once('error', (e) => resolve({ code: -1, out: String(e) }));
  child.once('exit', (code) => {
    clearTimeout(timer);
    resolve({ code, out });
  });
});
const fail = (text) => {
  throw new Error(text);
};
const ok = async (cmd, args, o) => {
  const r = await run(cmd, args, o);
  return r.code === 0 ? r.out : fail(`${[cmd, ...args].join(' ').slice(0, 90)} exited with ${r.code}\n${r.out.slice(-2500)}`);
};

/** What would be published: tracked files and new ones that are not ignored. */
const files = (await ok('git', ['ls-files', '-co', '--exclude-standard'])).split('\n').filter((f) => f && existsSync(join(ROOT, f)));
const text = files.filter((f) => /\.(js|json|md|py|html|css|svg|yml|txt)$|^LICENSE$|^\.gitignore$/.test(f));
const read = (f) => readFileSync(join(ROOT, f), 'utf8');

/** The published test vectors contain the seeds of keys made for them, on purpose. */
const SEEDS = 'spec/test-vectors/vectors.json';

const checks = {
  async format() {
    const bad = [];
    for (const f of text) {
      const s = read(f);
      if (s.includes('\r')) bad.push(`${f}: carriage return`);
      if (!s.endsWith('\n')) bad.push(`${f}: no newline at the end`);
      if (/[ \t]\n/.test(s)) bad.push(`${f}: space at the end of a line`);
      if (/\.(js|css|html)$/.test(f) && /^\t/m.test(s)) bad.push(`${f}: tab`);
      if (f.endsWith('.json')) JSON.parse(s);
    }
    return bad.length ? fail(bad.join('\n')) : `${text.length} files`;
  },
  lint: async () => (await ok(node, ['node_modules/eslint/bin/eslint.js', '.']), 'ESLint: no finding'),
  types: async () => (await ok(node, ['node_modules/typescript/bin/tsc', '-p', '.']), 'TypeScript over JSDoc: no finding'),

  /** The whole test suite, once, with coverage held against the floors in quality.json. */
  async 'tests and coverage'() {
    const tests = files.filter((f) => /^test\/.*\.test\.js$/.test(f)).sort((a, b) => read(b).length - read(a).length);
    const v8 = mkdtempSync(join(tmpdir(), 'ompp-v8-'));
    process.once('exit', () => rmSync(v8, { recursive: true, force: true }));
    const once = () => run(node, ['--max-old-space-size=256', '--test', '--experimental-test-coverage', '--test-coverage-include=src/**', '--test-concurrency=2', '--test-force-exit', '--test-timeout=120000', '--test-reporter=tap', ...tests], { env: { ...process.env, NODE_V8_COVERAGE: v8 } });
    // Told to end as soon as the tests are done, the runner now and then ends before it has written its summary and
    // the coverage table: every test passed, it says so with its exit code, and its output stops after the last test
    // (seen on Node 24, on a busy machine). That is no result, neither a good one nor a bad one. The run is made once
    // more; a second time without a report fails, and says what happened.
    const unfinished = (r) => r.code === 0 && !/^# end of coverage report$/m.test(r.out);
    let ran = await once();
    if (unfinished(ran)) ran = await once();
    if (unfinished(ran)) fail('the test runner ended twice before it had written its report: the tests passed, but there is no summary and no coverage to hold against the floors');
    const { code, out } = ran;
    if (code !== 0) fail([...out.matchAll(/^not ok \d+ - (.*)\n(?:(?!not ok).*\n){0,8}?\s+error: (.*(?:\n.*){0,6})/gm)].map((m) => `${m[1]}\n  ${m[2]}`).join('\n') || out.slice(-1500));
    // A check that quietly does not run is worse than one that fails. Without Python three tests skip.
    const skipped = Number(/^# skipped (\d+)$/m.exec(out)?.[1] ?? 0);
    if (skipped && !process.argv.includes('--allow-skips')) fail(`${skipped} test(s) skipped; install what they need (python3), or pass --allow-skips`);
    const count = Number(/^# pass (\d+)$/m.exec(out)?.[1]);
    const table = {};
    const path = [];
    for (const m of out.matchAll(/^# ( *)([\w. ]+?) *\| *([\d.]*) *\| *([\d.]*) *\| *([\d.]*) *\|/gm)) {
      const depth = m[1].length;
      path.length = depth;
      path[depth] = m[2];
      if (m[3]) table[m[2] === 'all files' ? 'all' : path.join('/')] = { lines: Number(m[3]), branches: Number(m[4]) };
    }
    const { coverage_floors: floors, critical, measured_with } = JSON.parse(read('quality.json'));
    const low = [];
    for (const f of files.filter((x) => /^src\/.*\.js$/.test(x))) if (!floors[f]) low.push(`${f}: has no floor in quality.json`);
    // Node's report loses a branch now and then when it adds up several processes; for these files the exact measurement decides.
    for (const [f, pieces] of untried(v8, critical)) for (const x of pieces ?? [{ line: 1, code: 'never loaded' }]) low.push(`${f}:${x.line}: no test runs this: ${x.code}`);
    if (Number(process.versions.node.split('.')[0]) !== measured_with) return low.length ? fail(low.join('\n')) : `${count} tests pass; coverage is compared on Node ${measured_with} only`;
    for (const [f, floor] of Object.entries(floors)) {
      const got = table[f];
      if (!got) low.push(`${f}: not measured`);
      else for (const k of ['lines', 'branches']) if (got[k] < floor[k]) low.push(`${f}: ${k} ${got[k]} %, floor ${floor[k]} %`);
    }
    if (process.env.OMPP_COVERAGE_OUT) writeFileSync(process.env.OMPP_COVERAGE_OUT, JSON.stringify(table, null, 2) + '\n');
    return low.length ? fail(low.join('\n')) : `${count} tests pass; ${table.all.lines} % of lines, ${table.all.branches} % of branches; every floor held`;
  },

  async 'dependencies, licences, SBOM'() {
    const pkg = JSON.parse(read('package.json'));
    if (Object.keys(pkg.dependencies ?? {}).length) fail('the product must have no dependencies');
    const allowed = new Set(['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BlueOak-1.0.0', 'Python-2.0', '0BSD', 'CC0-1.0']);
    const lock = Object.entries(JSON.parse(read('package-lock.json')).packages).filter(([p]) => p);
    const odd = lock.filter(([, p]) => !p.dev || !p.integrity || !allowed.has(p.license)).map(([n, p]) => `${n}: dev=${Boolean(p.dev)} licence=${p.license} integrity=${Boolean(p.integrity)}`);
    if (odd.length) fail('unexpected in package-lock.json:\n' + odd.join('\n'));
    // imports of the product: Node's own modules and files of this repository, nothing else
    for (const f of files.filter((x) => /^(src|scripts)\/.*\.js$/.test(x))) for (const m of read(f).matchAll(/^import .*?from '([^']+)'/gms)) if (!/^(node:|\.)/.test(m[1])) fail(`${f} imports ${m[1]}`);
    const sbom = { bomFormat: 'CycloneDX', specVersion: '1.6', version: 1, metadata: { component: { type: 'application', name: pkg.name, version: pkg.version, licenses: [{ license: { id: pkg.license } }] } }, components: [] };
    if (JSON.stringify(JSON.parse(read('sbom.cdx.json'))) !== JSON.stringify(sbom)) fail('sbom.cdx.json does not describe this version');
    return `product: no dependency (sbom.cdx.json). ${lock.length} development packages, all pinned with a checksum, licences: ${[...new Set(lock.map(([, p]) => p.license))].sort().join(', ')}`;
  },

  async secrets() {
    const keyFiles = files.filter((f) => /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx)|id_(rsa|ed25519))$/.test(f));
    if (keyFiles.length) fail('files that hold keys by their name: ' + keyFiles.join(', '));
    const patterns = { 'GitHub token': /\bgh[pousr]_[A-Za-z0-9]{20,}/, 'npm token': /\bnpm_[A-Za-z0-9]{30,}/, 'AWS key': /\bAKIA[0-9A-Z]{16}\b/, 'Slack token': /\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'Google key': /\bAIza[0-9A-Za-z_-]{35}\b/, 'API key': /\bsk-[A-Za-z0-9_-]{20,}/, 'private key': /-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'OMPP key': /"seed(_hex)?"\s*:\s*"[A-Za-z0-9_-]{43,64}"/, 'JSON web token': /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./ };
    const hits = [];
    const history = await run('git', ['log', '-p', '--all', '--no-color']);
    for (const [name, re] of Object.entries(patterns)) {
      for (const f of files) if (f !== 'package-lock.json' && f !== SEEDS && re.test(read(f))) hits.push(`${f}: ${name}`);
      if (history.code === 0 && name !== 'OMPP key' && re.test(history.out)) hits.push(`git history: ${name}`);
    }
    return hits.length ? fail(hits.join('\n')) : `${files.length} files and ${history.code === 0 && history.out ? 'the history' : 'an empty history'}: nothing that looks like a secret`;
  },

  /** A copy of what would be published, without node_modules: every documented command has to work there. */
  async 'clean copy'() {
    const dir = mkdtempSync(join(tmpdir(), 'ompp-clean-'));
    try {
      for (const f of files) {
        mkdirSync(join(dir, dirname(f)), { recursive: true });
        cpSync(join(ROOT, f), join(dir, f));
      }
      const o = { cwd: dir };
      await ok(node, ['scripts/make-vectors.js', '--check'], o);
      const py = (await run('python3', ['--version'])).code === 0;
      if (py) await ok('python3', ['-I', 'conformance/wire_client.py', '--vectors', 'spec/test-vectors/vectors.json'], o);
      await ok(node, ['--test', '--test-force-exit', 'test/unit-core.test.js', 'test/addressed.test.js', 'test/adapter-wire.test.js'], o);
      return `vectors${py ? ', Python client on two nodes' : ' (Python not available)'} and a part of the tests run from a fresh copy with nothing installed`;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },

  async 'load and faults'() {
    const out = await ok(node, ['--max-old-space-size=256', 'scripts/load.js']);
    const r = JSON.parse(out.split('\n')[0]);
    return `${r.contracts} contracts, node killed midway: nothing lost, nothing twice; ${r.messages_per_second} messages/s, p95 ${r.latency_ms.p95} ms, replay of ${r.journal_entries} entries ${r.replay_ms} ms`;
  },
};
if (online) checks.vulnerabilities = async () => (await ok('npm', ['audit', '--audit-level=moderate']), 'npm registry: none known');

// The load test measures time, so it runs alone at the end. The others share the machine, three at a time.
const names = Object.keys(checks).filter((n) => n !== 'load and faults');
const results = {};
const one = async (name) => {
  const t0 = Date.now();
  try {
    results[name] = { ok: true, says: await checks[name](), s: (Date.now() - t0) / 1000 };
  } catch (e) {
    results[name] = { ok: false, says: e.message, s: (Date.now() - t0) / 1000 };
  }
  console.log(`${results[name].ok ? 'ok  ' : 'FAIL'} ${name} (${results[name].s.toFixed(1)} s): ${results[name].says}`);
};
const queue = ['tests and coverage', ...names.filter((n) => n !== 'tests and coverage')];
await Promise.all([1, 2, 3].map(async () => {
  while (queue.length) await one(queue.shift());
}));
await one('load and faults');
const bad = Object.values(results).filter((r) => !r.ok).length;
console.log(bad ? `\n${bad} CHECK(S) FAILED` : '\nALL CHECKS PASS');
process.exit(bad ? 1 : 0);
