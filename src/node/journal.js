// Append-only, hash-chained journal: a node's only durable source of truth.
//
// One JSON object per line. Each entry carries its sequence number, the hash
// of the previous entry and its own hash, so removing, reordering or editing
// a line is detected when the file is loaded. A line is written and fsynced
// before the node answers, so an acknowledged message survives a crash.

import { openSync, closeSync, writeSync, fsyncSync, readFileSync, existsSync, truncateSync, mkdirSync, fstatSync, ftruncateSync } from 'node:fs';
import { dirname } from 'node:path';
import { hashOf } from '../core/canonical.js';

export class JournalError extends Error {}

export class Journal {
  constructor(file, genesis) {
    this.file = file;
    this.genesis = hashOf({ ompp_journal: 1, genesis });
    this.seq = 0;
    this.head = this.genesis;
    this.fd = null;
    this.stopped = null;
  }

  /** Read and verify all entries. A torn final line (crash mid-write) is cut off. */
  load() {
    mkdirSync(dirname(this.file), { recursive: true });
    const entries = [];
    let recovered = 0;
    if (existsSync(this.file)) {
      const buf = readFileSync(this.file);
      const end = buf.lastIndexOf(0x0a) + 1; // bytes after the last newline are an unfinished write
      if (end !== buf.length) {
        recovered = buf.length - end;
        truncateSync(this.file, end);
      }
      const text = buf.subarray(0, end).toString('utf8');
      let lineNo = 0;
      for (const line of text.split('\n')) {
        if (!line) continue;
        lineNo++;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          throw new JournalError(`journal line ${lineNo} is not valid JSON; refusing to start from a damaged journal`);
        }
        const { hash, ...core } = entry;
        if (entry.seq !== this.seq + 1) throw new JournalError(`journal line ${lineNo}: expected seq ${this.seq + 1}, found ${entry.seq}`);
        if (entry.prev !== this.head) throw new JournalError(`journal line ${lineNo}: chain broken (prev does not match the previous entry)`);
        if (hashOf(core) !== hash) throw new JournalError(`journal line ${lineNo}: entry hash mismatch; the entry was altered`);
        this.seq = entry.seq;
        this.head = hash;
        entries.push(entry);
      }
    }
    this.fd = openSync(this.file, 'a');
    return { entries, recovered };
  }

  /** One write, which may write less than asked. A method so that a test can stand in for a full disk. */
  write(fd, bytes, from) {
    return writeSync(fd, bytes, from);
  }

  truncate(fd, length) {
    ftruncateSync(fd, length);
  }

  /** What is on file or in memory can no longer be vouched for: record nothing more. A restart rebuilds the state from the file. */
  stop(reason) {
    this.stopped ??= reason;
  }

  get nextSeq() {
    return this.seq + 1;
  }

  /** Append one entry durably. `core` must not contain seq, prev or hash. */
  append(core) {
    if (this.stopped) throw new JournalError(`this node records nothing until it is restarted: ${this.stopped}`);
    const entry = { seq: this.seq + 1, prev: this.head, ...core };
    const hash = hashOf(entry);
    const line = JSON.stringify({ ...entry, hash }) + '\n';
    // All of it or nothing: a full disk writes a part, or fails. What was not written completely is
    // taken back, so that the next start finds a sound file, and the caller answers no receipt.
    const start = fstatSync(this.fd).size;
    const bytes = Buffer.from(line, 'utf8');
    try {
      for (let done = 0; done < bytes.length;) {
        const n = this.write(this.fd, bytes, done);
        if (n <= 0) throw new Error('nothing was written');
        done += n;
      }
      fsyncSync(this.fd);
    } catch (e) {
      try {
        this.truncate(this.fd, start);
      } catch (f) {
        this.stop(`an unfinished entry could not be taken back (${f.message})`);
      }
      throw new JournalError(`the journal could not be written: ${e.message}`);
    }
    this.seq = entry.seq;
    this.head = hash;
    return { ...entry, hash };
  }

  close() {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }
}
