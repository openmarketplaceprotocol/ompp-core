// Tests of the fuzzer: that it finds nothing on the node as it is, that it finds a node broken on
// purpose, that it cuts the failure down to a case, and that the case shows the failure again.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RULES, fuzz, replay } from '../../scripts/maintenance/fuzz.js';
import { signObject } from '../../src/core/envelope.js';

// Cutting a failure down ends when nothing more can be left out; the seconds are only a limit for a machine
// that is much too slow, so that what these tests assert does not depend on how fast this one is.
const shrinkSeconds = 90;

test('the node as it is: nothing found, and the same seed gives the same run', async () => {
  const a = await fuzz({ seed: 5, steps: 120 });
  assert.deepEqual(a.failures, []);
  assert.equal(a.steps, 120);
  assert.ok(a.recorded >= 15 && a.rejected >= 15, `${a.recorded} recorded, ${a.rejected} rejected: both kinds of answer are exercised`);
  assert.ok(a.reached['proposal.submit'] && a.reached['listing.publish'], JSON.stringify(a.reached));
  const b = await fuzz({ seed: 5, steps: 120 });
  assert.deepEqual([b.requests, b.recorded, b.rejected, b.reached], [a.requests, a.recorded, a.rejected, a.reached]);
  const c = await fuzz({ seed: 6, steps: 120 });
  assert.notDeepEqual([c.requests, c.recorded, c.reached], [a.requests, a.recorded, a.reached]);
});

test('a node that fails by itself is found, the failure is cut down, and the case shows it again', async () => {
  // broken on purpose: the second proposal a node sees makes it throw
  const sabotage = (node) => {
    const handle = node.handleMessage.bind(node);
    let seen = 0;
    node.handleMessage = async (input) => {
      if (input?.envelope?.type === 'proposal.submit' && ++seen >= 2) throw new Error('broken on purpose');
      return handle(input);
    };
  };
  const out = await fuzz({ seed: 5, steps: 200, sabotage, shrinkSeconds });
  assert.equal(out.failures[0]?.rule, RULES.answers);
  assert.match(out.failures[0].detail, /HTTP 500, code internal_error/);
  assert.ok(out.steps < 200, 'a run ends with its first failure');
  assert.ok(out.case.requests.length <= 4 && out.case.requests.length < out.case.cut_down_from, `cut down to ${out.case.requests.length} of ${out.case.cut_down_from} requests`);
  assert.equal(out.case.requests.filter((r) => r.body?.envelope?.type === 'proposal.submit').length, 2, 'what is left is what is needed: two proposals');
  const still = await replay(out.case, { sabotage });
  assert.equal(still[0]?.rule, RULES.answers);
  assert.deepEqual(await replay(out.case), [], 'on the node as it is the case shows nothing');
});

test('a node that answers a repeated message as if it were new is found', async () => {
  const sabotage = (node) => {
    const handle = node.handleMessage.bind(node);
    node.handleMessage = async (input) => {
      const out = await handle(input);
      if (out.body?.duplicate) delete out.body.duplicate;
      return out;
    };
  };
  const out = await fuzz({ seed: 7, steps: 300, sabotage, shrinkSeconds });
  assert.equal(out.failures[0]?.rule, RULES.again);
  const left = out.case.requests;
  assert.ok(left.length <= 6 && left.length < out.case.cut_down_from, `cut down to ${left.length} of ${out.case.cut_down_from} requests`);
  assert.ok(left.slice(0, -1).some((r) => JSON.stringify(r.body) === JSON.stringify(left.at(-1).body)), 'what is left ends with a message that was sent before');
  assert.equal((await replay(out.case, { sabotage }))[0]?.rule, RULES.again);
});

test('a defect of the fuzzer itself is never reported as a failure of the node', async () => {
  // a request that cannot be written down: the run has to end with an error, not with a finding
  const circle = {};
  circle.self = circle;
  await assert.rejects(replay({ seed: 1, rule: RULES.answers, requests: [{ now: Date.parse('2027-03-01T09:00:00Z'), path: 'messages', body: { envelope: circle } }] }), /circular/i);
  // and what is put into one message never shows up in another: a long run over many seeds writes every request down
  for (const seed of [202652106, 202652107]) {
    const out = await fuzz({ seed, steps: 350 });
    assert.deepEqual(out.failures, [], `seed ${seed}`);
  }
});

test('the other rules: a rejected message that leaves a trace, an unsigned message that is recorded, a journal that does not give the state back', async () => {
  // a rejection that changes the state
  const trace = (node) => {
    const handle = node.handleMessage.bind(node);
    const digest = node.engine.digest.bind(node.engine);
    let traces = 0;
    node.engine.digest = () => `${digest()}+${traces}`;
    node.handleMessage = async (input) => {
      const out = await handle(input);
      if (out.body?.receipt?.status === 'rejected') traces++;
      return out;
    };
  };
  const a = await fuzz({ seed: 3, steps: 200, sabotage: trace, shrinkSeconds });
  assert.equal(a.failures[0]?.rule, RULES.trace);
  assert.equal(a.case.requests.length, 1, 'one rejected request is enough to show it');
  assert.equal(a.case.replays, true);

  // a message whose signature does not hold, answered with a validly signed "recorded"
  const signed = (node) => {
    const handle = node.handleMessage.bind(node);
    node.handleMessage = async (input) => {
      const out = await handle(input);
      const r = out.body?.receipt;
      if (r?.error?.code !== 'bad_signature') return out;
      const recorded = { ...r, status: 'recorded', result: {} };
      delete recorded.error;
      delete recorded.sig;
      return { http: 200, body: { receipt: signObject(recorded, node.key) } };
    };
  };
  const b = await fuzz({ seed: 3, steps: 300, sabotage: signed, shrinkSeconds });
  assert.ok(b.failures.some((f) => f.rule === RULES.signed), JSON.stringify(b.failures));

  // a node whose state after a restart is another, and one that does not open again at all
  let opened = 0;
  const other = (node) => {
    if (++opened === 2) node.engine.digest = () => 'another state';
  };
  const c = await fuzz({ seed: 3, steps: 30, sabotage: other, shrinkSeconds: 0 });
  assert.deepEqual(c.failures.map((f) => [f.rule, f.detail]), [[RULES.restart, 'the digest of the state differs after the restart']]);
  opened = 0;
  const shut = () => {
    if (++opened === 2) throw new Error('the journal cannot be replayed');
  };
  const d = await fuzz({ seed: 3, steps: 30, sabotage: shut, shrinkSeconds: 0 });
  assert.deepEqual(d.failures.map((f) => [f.rule, f.detail]), [[RULES.restart, 'the node does not open again from its journal: the journal cannot be replayed']]);
});

test('a failure only the client saw is a finding that says how to see it: by its seed', async () => {
  // a node that shows a contract whose record its own client cannot trust
  const sabotage = (node) => {
    const query = node.handleQuery.bind(node);
    node.handleQuery = async (input) => {
      const out = await query(input);
      const c = out.body?.result;
      if (input?.envelope?.body?.q === 'contract.get' && c?.terms_hash) c.terms_hash = 'sha256:' + '0'.repeat(64);
      return out;
    };
  };
  const out = await fuzz({ seed: 5, steps: 400, sabotage, shrinkSeconds });
  assert.equal(out.failures[0]?.rule, RULES.answers);
  assert.match(out.failures[0].detail, /the client cannot trust what the node gave it \(bad_/);
  assert.equal(out.case.replays, false, 'sending the requests alone again does not show what only the client saw');
  assert.equal(out.case.requests.length, out.case.cut_down_from);
});
