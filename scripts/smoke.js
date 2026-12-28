#!/usr/bin/env node
// Does a tree of this project start, answer and keep what it was told? And can the version
// before it take over the same data, and hand it back? One run on this machine, a minute or so.
//
// That a node says it is well proves little. So this also looks at what somebody would lose:
// two made-up participants who signed up stay signed up; the order between them stays visible to
// both, in the same state; the message that made it, sent again, makes nothing twice; and a
// service job that was delivered is delivered once, however often the node and the worker are
// stopped and started. All of that after a restart, on the earlier version, and forward again.
//
//   node scripts/smoke.js --tree DIR                       start the node of DIR, ask it, write to it, restart it
//   node scripts/smoke.js --tree DIR --previous DIR        then run the node of the earlier tree on the same data, and the new one again
//   node scripts/smoke.js --tree DIR --previous-ref REF    the same, with the earlier tree taken from a commit of this repository
//
// A tree is a directory with the project's files: this checkout, or an unpacked release of it.
// The data is in a directory of its own, apart from every tree: that is what
// makes going back possible at all.
//
// It listens on this machine only, uses made-up participants, and removes its data when done.
// It deploys nothing and touches nothing that is running.

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { values: a } = parseArgs({ options: { tree: { type: 'string' }, previous: { type: 'string' }, 'previous-ref': { type: 'string' } } });
if (!a.tree || (a.previous && a['previous-ref'])) {
  console.error('usage: node scripts/smoke.js --tree DIR [--previous DIR | --previous-ref REF]');
  process.exit(2);
}
const here = resolve(fileURLToPath(new URL('..', import.meta.url)));
const work = mkdtempSync(join(tmpdir(), 'ompp-smoke-'));
const data = join(work, 'data');
const steps = [];
const step = (what, ok, more = '') => {
  steps.push({ what, ok });
  console.log(`${ok ? 'ok    ' : 'FAILED'} ${what}${more ? `: ${more}` : ''}`);
  if (!ok) throw new Error(what);
};
const freePort = () => new Promise((ok) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => ok(port));
  });
});

/** The node that is running now, if one is: stopped at the end whatever happened, so that a step that fails leaves nothing behind. */
let running = null;

/** The node of a tree, on the shared data. Resolves when it answers that it is well. */
async function start(tree, port) {
  const child = spawn(process.execPath, ['--max-old-space-size=256', 'src/node/cli.js', '--name', 'Smoke', '--port', String(port), '--data', data, ...profiles.flatMap((d) => ['--profile-dir', d])], { cwd: tree, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, HOME: work, TMPDIR: work } });
  let said = '';
  child.stderr.on('data', (d) => (said = (said + d).slice(-800)));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`the node ended at once: ${said}`);
    const r = await fetch(`${url}/healthz`).catch(() => null);
    if (r?.status === 200) {
      const stop = () => new Promise((ok) => {
        running = null;
        if (child.exitCode !== null) return void ok();
        child.once('exit', ok);
        child.kill('SIGTERM');
      });
      running = { stop };
      return { url, health: await r.json(), stop };
    }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  child.kill('SIGKILL');
  throw new Error(`the node did not answer in ten seconds: ${said}`);
}
const sdk = (tree) => import(pathToFileURL(join(tree, 'src/sdk/client.js')).href);
const from = (tree, file) => import(pathToFileURL(join(tree, file)).href);
const found = async (tree, url, key, id) => {
  const { Agent } = await sdk(tree);
  const me = new Agent({ key, home: url, name: 'smoke' });
  return (await me.query('listings.mine')).items.some((l) => l.listing_id === id);
};
/** The profiles the node is started with: those of the new tree's modules, whichever version of the node runs. */
let profiles = [];

/**
 * What two people would lose if a restart or a way back lost it. Asked with the client of `tree`, at the node that runs now.
 * Both are still signed up (their keys are answered), the one order is there for both and in the same state, and the
 * message that accepted it, sent again as it was, is answered as a repeat and makes no second contract.
 */
async function sameOrder(tree, url, order) {
  const { Agent } = await sdk(tree);
  const seller = new Agent({ key: order.seller, home: url, name: 'seller' });
  const buyer = new Agent({ key: order.buyer, home: url, name: 'buyer' });
  const mine = async (who) => (await who.query('contracts.list')).items.filter((c) => c.thread_id === order.thread_id);
  const [s, b] = [await mine(seller), await mine(buyer)];
  const again = await seller.post(order.accepted);
  const after = await mine(seller);
  const seen = await buyer.contract({ contract_id: order.contract_id });
  return s.length === 1 && b.length === 1 && s[0].contract_id === order.contract_id && b[0].contract_id === order.contract_id && seen.status === order.status && seen.terms_hash === order.terms_hash
    && again.duplicate === true && after.length === 1;
}

/** A service job of the new tree's services module, where it has one: ordered and delivered once. Returns what to ask about later. */
async function serviceJob(tree, url) {
  if (!existsSync(join(tree, 'services/src/service.js'))) return null;
  const { Agent, Key } = await sdk(tree);
  const [{ Vault }, { Adapters }, { planModel }, { ServiceRunner }, { Orderer, serviceListing }, { DIMENSIONED, bytesOf }] = await Promise.all(['services/src/vault.js', 'services/src/adapters/index.js', 'services/src/adapters/plan-model.js', 'services/src/runner.js', 'services/src/service.js', 'services/fixtures/plans.js'].map((f) => from(tree, f)));
  const provider = new Agent({ key: Key.generate(), home: url, name: 'provider' });
  const broker = new Agent({ key: Key.generate(), home: url, name: 'broker' });
  await provider.register({ display_name: 'Provider (made up)', kind: 'person' });
  await broker.register({ display_name: 'Broker (made up)', kind: 'person' });
  const today = new Date().toISOString().slice(0, 10);
  const rights = { source: { kind: 'orderer-submitted', publisher: 'Broker (made up)' }, rightsholder: { name: 'Broker (made up)', kind: 'organisation' }, licence: { id: 'own material, used by its owner', grants: { analysis: true, derivatives: true, commercial: true, publication: false }, attribution: null, restrictions: [], revocable: true }, evidence: { kind: 'own-work', reference: 'a made-up plan', captured_on: today }, verified_on: today, personal_data: 'none', retention: { raw: 'keep' } };
  const listing = await provider.publish(serviceListing('bim-model', planModel, { valid_until: new Date(Date.now() + 86_400_000).toISOString(), synthetic: true }));
  const vault = new Vault(join(work, 'broker-vault'));
  const plan = vault.add(bytesOf(DIMENSIONED), { media_type: 'application/json', title: 'Made-up plan', rights, access: { owner: broker.did } });
  const orderer = new Orderer({ agent: broker, vault });
  const card = (await broker.search({ scope: 'local' })).items.find((i) => i.record.listing_id === listing.listing_id);
  const ordered = await orderer.order({ card, inputs: [{ sha256: plan.sha256, role: 'plan-lines' }], consent: { keep_days: 0 } });
  // The worker is made anew every time it is asked: what it knows is in its vault and at the node, as after a stop.
  const worker = () => new ServiceRunner({ agent: provider, adapters: new Adapters().register(planModel), vault: new Vault(join(work, 'provider-vault')) });
  const first = await worker().tick();
  const contract_id = await orderer.contractOf(ordered);
  const deliveries = async () => (await broker.contract({ contract_id })).obligations[0].deliveries.length;
  return { delivered: first.ran.map((r) => r.state), worker, deliveries, orderer, contract_id, broker };
}
/** After a stop: the worker finds nothing to do, and the one delivery is the only one. */
const onceOnly = async (job) => (await job.worker().tick()).ran.length === 0 && await job.deliveries() === 1;

let code = 0;
try {
  const tree = resolve(a.tree);
  let previous = a.previous ? resolve(a.previous) : null;
  if (a['previous-ref']) {
    // The files of an earlier commit, into a directory: no checkout is changed.
    previous = join(work, 'previous');
    const made = spawnSync('sh', ['-c', `mkdir -p "$1" && git -C "$2" archive "$3" | tar -x -C "$1"`, 'sh', previous, here, a['previous-ref']], { encoding: 'utf8' });
    step(`the tree of ${a['previous-ref']}`, made.status === 0 && existsSync(join(previous, 'src/node/cli.js')), made.stderr.slice(0, 200));
  }
  const port = await freePort();
  if (existsSync(join(tree, 'services/profile'))) profiles = [join(tree, 'services/profile')];

  // 1. it starts and says it is well
  let node = await start(tree, port);
  const descriptor = await (await fetch(`${node.url}/.well-known/ompp`)).json();
  step('the new version starts and answers /healthz', node.health.ok === true && typeof node.health.node === 'string', `node ${node.health.node.slice(0, 24)}…`);
  step('it says what it is at /.well-known/ompp', typeof descriptor === 'object' && descriptor !== null && JSON.stringify(descriptor).includes(node.health.node));

  // 2. it takes something in: a made-up participant and one listing
  const { Agent, Key } = await sdk(tree);
  const key = Key.generate();
  const me = new Agent({ key, home: node.url, name: 'smoke' });
  await me.register({ display_name: 'Smoke test (made up)', kind: 'person' });
  const listing = await me.publish({ side: 'offer', category: 'service', title: 'Smoke test (made up)', units_total: 1, valid_until: new Date(Date.now() + 86_400_000).toISOString() });
  step('it takes a participant and a listing', typeof listing.listing_id === 'string');
  // two made-up people sign up and make one order between them
  const { simpleTerms } = await sdk(tree);
  const order = { seller: Key.generate(), buyer: Key.generate() };
  const seller = new Agent({ key: order.seller, home: node.url, name: 'seller' });
  const buyer = new Agent({ key: order.buyer, home: node.url, name: 'buyer' });
  await seller.register({ display_name: 'Seller (made up)', kind: 'person' });
  await buyer.register({ display_name: 'Buyer (made up)', kind: 'person' });
  const offer = await seller.publish({ side: 'offer', category: 'service', title: 'An order to keep (made up)', units_total: 1, valid_until: new Date(Date.now() + 86_400_000).toISOString() });
  const proposal = await buyer.propose({ listing_id: offer.listing_id, listing_hash: offer.listing_hash, terms: simpleTerms({ provider: seller.did, customer: buyer.did, title: 'An order to keep (made up)', amount_minor: 1000 }) });
  const accepted = await seller.accept({ thread_id: proposal.thread_id, proposal_hash: proposal.proposal_hash });
  const made = await buyer.contract({ contract_id: accepted.contract_id });
  Object.assign(order, { thread_id: proposal.thread_id, contract_id: accepted.contract_id, accepted: accepted.envelope, status: made.status, terms_hash: made.terms_hash });
  step('two participants sign up and make one order', typeof order.contract_id === 'string' && await sameOrder(tree, node.url, order), `contract ${order.contract_id}, ${order.status}`);
  const job = await serviceJob(tree, node.url);
  if (job) step('a service job is ordered and delivered', job.delivered.join() === 'delivered' && await job.deliveries() === 1);

  // 3. stopped and started again on the same data: the same node, and the listing is there
  await node.stop();
  node = await start(tree, port);
  step('after a restart it is the same node and still has the listing', node.health.node === descriptor.did || JSON.stringify(descriptor).includes(node.health.node) ? await found(tree, node.url, key, listing.listing_id) : false);
  step('after a restart both are still signed up, the order is the same one, and its message sent again makes nothing twice', await sameOrder(tree, node.url, order));
  if (job) step('after a restart of node and worker the job is not run again: one delivery', await onceOnly(job));
  const identity = node.health.node;
  await node.stop();

  if (previous) {
    // 4. going back: the earlier version on the data the new one wrote
    node = await start(previous, port);
    step('the earlier version starts on the data the new one wrote', node.health.ok === true && node.health.node === identity);
    step('the earlier version has the listing', await found(previous, node.url, key, listing.listing_id));
    step('on the earlier version both are still signed up, the order is the same one, and its message sent again makes nothing twice', await sameOrder(previous, node.url, order));
    if (job) step('on the earlier version the job is not run again: the one delivery is there to read', await onceOnly(job));
    const { Agent: OldAgent } = await sdk(previous);
    const old = new OldAgent({ key, home: node.url, name: 'smoke' });
    const second = await old.publish({ side: 'offer', category: 'service', title: 'Written by the earlier version (made up)', units_total: 1, valid_until: new Date(Date.now() + 86_400_000).toISOString() });
    step('the earlier version takes a listing of its own', typeof second.listing_id === 'string');
    await node.stop();
    // 5. and forward again: the new version on what the earlier one added
    node = await start(tree, port);
    step('the new version starts again on what the earlier one added, and has both listings', node.health.node === identity && await found(tree, node.url, key, listing.listing_id) && await found(tree, node.url, key, second.listing_id));
    step('forward again: both signed up, the same order, nothing twice', await sameOrder(tree, node.url, order));
    if (job) {
      step('forward again: still one delivery', await onceOnly(job));
      // and the orderer can still take the one result in and accept it
      const taken = await job.orderer.takeIn(job.contract_id, { model: 'smoke' });
      await job.orderer.accept(taken);
      step('the result that was delivered once is taken in and accepted after all of that', (await job.broker.contract({ contract_id: job.contract_id })).status === 'complete');
    }
    await node.stop();
  }
  console.log(`\n${steps.length} steps passed${previous ? ', going back and forward included' : ''}. Nothing was deployed.`);
} catch (e) {
  code = 1;
  console.log(`\nstopped: ${String(e.message).slice(0, 400)}`);
} finally {
  if (running) await running.stop();
  rmSync(work, { recursive: true, force: true }); // the data and the earlier tree made above
}
process.exit(code);
