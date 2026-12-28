// Shared parts of the recurring maintenance checks: running a command with a limit, telling a
// failure from a run that never got to a verdict, a time budget, a guard for a busy machine,
// and the report.
//
// One rule runs through all of it: a check that was stopped, ran out of time or memory, could
// not start, or was skipped, is NOT MEASURED. It is never counted as passed and never as failed,
// and the report says so by name.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, freemem, loadavg } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/**
 * What a run of a command says. `r` is what `spawnSync` gave back.
 *   ok        it ended by itself with status 0
 *   failed    it ended by itself with another status: the command's own verdict
 *   abnormal  it did not start, was stopped by a signal, or ran out of time: no verdict
 * @returns {'ok'|'failed'|'abnormal'}
 */
export function outcomeOfCommand(r) {
  if (!r || r.error || r.signal || typeof r.status !== 'number') return 'abnormal';
  return r.status === 0 ? 'ok' : 'failed';
}

/**
 * What one run of one test file says. The file is run directly (`node --test-reporter=tap <file>`), so that the
 * process that is watched is the one the tests run in: a file that cannot load ends without a summary, and one
 * that is killed ends with a signal. (Under `node --test` the runner would print both as a failing test.)
 *   passed    status 0, and its summary says: some tests, none failed, none cancelled, all passed
 *   failed    its summary says that at least one test failed, and it ended with the status of a test failure
 *   abnormal  anything else: stopped, out of time or memory, no summary (the file could not load), a test
 *             cancelled at its time limit and none failed, no test at all, an entry of the runner about a
 *             process (its exit status) instead of a test
 * @returns {'passed'|'failed'|'abnormal'}
 */
export function outcomeOfTest(r) {
  if (!r || r.error || r.signal || typeof r.status !== 'number') return 'abnormal';
  const stdout = String(r.stdout ?? '');
  const count = (name) => {
    const m = new RegExp(`^# ${name} (\\d+)$`, 'm').exec(stdout);
    return m ? Number(m[1]) : null;
  };
  const [tests, pass, fail, cancelled] = ['tests', 'pass', 'fail', 'cancelled'].map(count);
  if (tests === null || pass === null || fail === null || cancelled === null) return 'abnormal';
  if (/^ {2}exitCode: /m.test(stdout)) return 'abnormal'; // the runner's word about a process, not a test's about the code
  if (fail > 0 && r.status === 1) return 'failed';
  return r.status === 0 && fail === 0 && cancelled === 0 && tests > 0 && pass === tests ? 'passed' : 'abnormal';
}

/** Run a command, at most `timeoutMs`, one process, memory bounded for node. Never throws. */
export function command(cmd, args, { cwd = ROOT, timeoutMs = 600000, env = process.env } = {}) {
  const started = Date.now();
  const r = spawnSync(cmd, args, { cwd, env, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const text = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { outcome: outcomeOfCommand(r), status: r.status, signal: r.signal ?? null, error: r.error ? String(/** @type {any} */ (r.error).code ?? r.error.message) : null, ms: Date.now() - started, tail: text.slice(-1500), stdout: r.stdout ?? '' };
}

/**
 * Run one test file once, directly, ended by force when its tests are through (some leave a server open),
 * each test with a time limit of its own below the limit of the whole file.
 */
export function testFile(file, { cwd = ROOT, timeoutMs = 300000 } = {}) {
  const started = Date.now();
  const args = ['--max-old-space-size=256', '--test-force-exit', '--test-timeout=120000', '--test-reporter=tap', file];
  const r = spawnSync(process.execPath, args, { cwd, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const failing = [...String(r.stdout ?? '').matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1].slice(0, 160));
  const tests = Number(/^# tests (\d+)$/m.exec(String(r.stdout ?? ''))?.[1] ?? 0);
  return { file, outcome: outcomeOfTest(r), ms: Date.now() - started, tests, failing: [...new Set(failing)] };
}

/** Minutes a tier may use, and what is left of them. A task that does not fit is skipped and named, never squeezed in. */
export class Budget {
  constructor(minutes, clock = Date.now) {
    this.limitMs = minutes * 60000;
    this.clock = clock;
    this.started = clock();
  }

  usedMs() {
    return this.clock() - this.started;
  }

  leftMs() {
    return this.limitMs - this.usedMs();
  }

  fits(estimateSeconds) {
    return estimateSeconds * 1000 <= this.leftMs();
  }
}

/**
 * Whether this machine is busy with other work: a reason, or null. Used for runs on a shared machine
 * (`--local`), where a heavy check waits for a quiet moment instead of competing. Not used on a CI runner,
 * which is the job's own.
 */
export function busy({ load = loadavg()[0], cores = cpus().length, freeMb = freemem() / 1048576, others = otherTestRuns() } = {}) {
  if (others > 0) return `${others} other test or check run(s) are going on`;
  if (load > cores * 0.75) return `the load is ${load.toFixed(2)} on ${cores} core(s)`;
  if (freeMb < 600) return `${Math.round(freeMb)} MB of memory are free`;
  return null;
}

function otherTestRuns() {
  const r = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
  if (r.status !== 0) return 0;
  return r.stdout.split('\n').filter((l) => /node .*(--test|scripts\/check\.js|mutate\.js|scripts\/maintenance\/run\.js)/.test(l) && !l.includes(` ${process.pid} `) && Number(l.trim().split(' ')[0]) !== process.pid && Number(l.trim().split(' ')[0]) !== process.ppid).length;
}

const SEVERITY = ['high', 'medium', 'low', 'info'];

/** A name for a finding that is the same in every run that finds the same thing: to tell a new finding from one that is still there. */
export const findingId = (task, what) => 'F-' + createHash('sha256').update(`${task}|${what}`).digest('hex').slice(0, 8);

/** What a run found, what it measured, and what it did not get to. */
export class Report {
  /** @param {{tier: string, root: string, seed?: number|string, now?: () => number, dry?: boolean}} o */
  constructor({ tier, root, seed = null, now = Date.now, dry = false }) {
    this.dry = dry; // a dry run measures nothing on purpose and says so; it is not a failed run
    this.tier = tier;
    this.root = root;
    this.seed = seed;
    this.now = now;
    this.started = now();
    /** @type {{name: string, status: string, seconds: number, note: string}[]} */
    this.tasks = [];
    /** @type {{id: string, severity: string, title: string, evidence: string, repro: string, task: string}[]} */
    this.findings = [];
  }

  /** A task and how it went: "ok", "findings", "skipped" (with the reason) or "not measured" (with the reason). */
  task(name, status, { seconds = 0, note = '' } = {}) {
    this.tasks.push({ name, status, seconds: Math.round(seconds), note: String(note).slice(0, 600) });
  }

  /**
   * Something for a person or an agent to look at. `repro` is the exact command that shows it again.
   * @param {{id: string, severity: 'high'|'medium'|'low'|'info', title: string, evidence: string, repro: string, task: string}} f
   */
  finding(f) {
    if (!SEVERITY.includes(f.severity)) throw new Error(`unknown severity ${f.severity}`);
    this.findings.push({ ...f, evidence: String(f.evidence).slice(0, 2000) });
  }

  /**
   * 0: everything measured, nothing found. 1: findings. 2: something was not measured, or was skipped, and nothing
   * was found in what was measured. A skipped task is not a measured one, whoever asked for the skipping.
   */
  exitCode() {
    if (this.findings.some((f) => f.severity !== 'info')) return 1;
    return !this.dry && this.tasks.some((t) => t.status === 'not measured' || t.status === 'skipped') ? 2 : 0;
  }

  /** The result in a sentence, with the numbers. */
  headline() {
    const n = (status) => this.tasks.filter((t) => t.status === status).length;
    const found = this.findings.filter((f) => f.severity !== 'info').length;
    const gaps = [n('not measured') && `${n('not measured')} task(s) not measured`, n('skipped') && `${n('skipped')} skipped`].filter(Boolean).join(', ');
    if (this.dry) return 'a dry run: nothing was measured';
    if (found) return `${found} finding(s)${gaps ? `; ${gaps}` : ''}`;
    return gaps ? `nothing found in what was measured, but not everything was: ${gaps}` : 'everything measured, nothing found';
  }

  toJSON() {
    const { tier, seed, tasks, findings } = this;
    return { maintenance: 1, tier, seed, started_at: new Date(this.started).toISOString(), seconds: Math.round((this.now() - this.started) / 1000), exit: this.exitCode(), result: this.headline(), tasks, findings };
  }

  /** For a person, and as a handoff to whoever investigates: each finding with what was seen and the command that shows it again. */
  toMarkdown() {
    const j = this.toJSON();
    const lines = [`# Maintenance report: ${j.tier}`, '', `Started ${j.started_at}, ${j.seconds} s${j.seed === null ? '' : `, seed ${j.seed}`}. Result: ${j.result}.`, '', '| Task | Result | Seconds | Note |', '|---|---|---|---|'];
    for (const t of j.tasks) lines.push(`| ${t.name} | ${t.status} | ${t.seconds} | ${t.note.replace(/\|/g, '/').replace(/\n/g, ' ')} |`);
    if (j.findings.length) lines.push('', '## Findings', '');
    for (const f of j.findings) {
      lines.push(`### ${f.id}: ${f.title}`, '', `- Severity: ${f.severity}`, `- Found by: ${f.task}`, `- Show it again: \`${f.repro}\``, '', '```', f.evidence, '```', '');
    }
    if (j.findings.length) lines.push('## Handoff', '', 'For each finding: reproduce it with the command given, on a branch of its own; find the cause before changing anything; do not weaken or delete a test to make a run pass; put the change before an independent reviewer; changes to the protocol, to schemas or to security behaviour wait for the owner\'s decision.', '');
    return lines.join('\n');
  }

  write(dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `maintenance-${this.tier}.json`), JSON.stringify(this.toJSON(), null, 2) + '\n');
    writeFileSync(join(dir, `maintenance-${this.tier}.md`), this.toMarkdown() + '\n');
  }
}

/** A small, fast generator of numbers that gives the same numbers for the same seed, everywhere. */
export function prng(seed) {
  let a = (Number(seed) >>> 0) || 1;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n) => Math.floor(next() * n), pick: (list) => list[Math.floor(next() * list.length)], chance: (p) => next() < p };
}
