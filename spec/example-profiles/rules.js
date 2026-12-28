// The rule code of the example profiles in this directory, written against the interface
// `ompp-rules/1` exactly as code outside this repository is: it imports what it needs by the
// name of the package, and exports one object that says which interface it is for.
//
// A node is handed this file by its operator and by nobody else:
//   node src/node/cli.js ... --profile-dir spec/example-profiles --rules spec/example-profiles/rules.js
// What a rule may read of the node, and what each hook is given, is in docs/profile-interface.md.

import { fail, parseTime } from 'ompp-core/rules';

const BASE = 'https://openmarketplaceprotocol.org/example-profiles';
const sorted = (list) => [...list].sort();

// ───────────────────────────── stated/0.1: a profile with rules ─────────────────────────────

const stated = {
  rules: ['R1', 'R2', 'R3'],

  onProposal({ terms, data, contract }) {
    if (contract) return undefined; // R1 is about new contracts
    const named = terms.obligations.find((o) => o.id === data.statement_obligation);
    if (!named || named.kind !== 'deliver' || named.debtor !== 'provider') {
      fail('terms_invalid', 'statement_obligation must name a deliver obligation owed by the provider', { statement_obligation: data.statement_obligation }); // R1
    }
    return [{ check: 'statement', result: 'named', obligation: named.id }];
  },

  onDelivery({ obligation, termsData, data }) {
    if (obligation.id !== termsData.statement_obligation) {
      if (data !== undefined) fail('schema_invalid', 'only the delivery for the statement obligation carries a statement', { statement_obligation: termsData.statement_obligation }); // R2
      return;
    }
    if (data === undefined) fail('schema_invalid', 'the delivery for the statement obligation must carry the statement', { statement_obligation: termsData.statement_obligation }); // R2
    const [expected, stated_] = [sorted(termsData.documents.map((d) => d.hash)), sorted(data.statement.documents)];
    if (expected.length !== stated_.length || expected.some((h, i) => h !== stated_[i])) {
      fail('subject_mismatch', 'the statement must name exactly the documents the terms name', { expected, stated: stated_ }); // R3
    }
  },
};

// ───────────────────────────── stated-briefly/0.1: a profile that restricts stated/0.1 ─────────────────────────────

const statedBriefly = {
  rules: ['R1'],

  /** `data` is the delivery data of the profile this one restricts: a restricting profile has none of its own. */
  onDelivery({ data }) {
    if (data !== undefined && data.statement.note.length > 100) fail('terms_invalid', 'under this profile the note of a statement has at most 100 characters', { length: data.statement.note.length }); // R1
  },
};

// ───────────────────────────── first-recorded/0.1: a mechanism ─────────────────────────────

/** The proposals of a listing that stand, in the order they were recorded. */
const standing = (engine, listing) => [...engine.state.threads.values()].filter((t) => t.listing_id === listing.id).map((t) => t.proposals.at(-1))
  .filter((p) => p.status === 'live' || p.status === 'accepted').map((p) => ({ proposal_hash: p.hash, recorded_seq: p.recorded_seq })).sort((a, b) => a.recorded_seq - b.recorded_seq);

const firstRecorded = {
  rules: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9'],
  decides: true, // which proposal can be accepted follows from the rule alone

  onListing({ engine, body, data, existing, now }) {
    if (existing && [...engine.state.threads.values()].some((t) => t.listing_id === existing.id)) fail('invalid_state', 'a proposal is on record: the listing cannot change any more'); // R2
    const closes = parseTime(data.closes_at);
    if (!(closes > now && closes <= parseTime(body.valid_until))) fail('terms_invalid', 'the listing closes in the future, and not after it ends', { closes_at: data.closes_at }); // R1
  },

  onBid({ listing, data, ctx, now, contract }) {
    if (contract) return undefined; // an amendment of a contract that was formed from the listing: the mechanism has had its say
    if (ctx.principal === listing.owner) fail('forbidden', 'the owner of the listing makes no proposal on it: the rule decides'); // R3
    if (now >= parseTime(data.closes_at)) fail('invalid_state', `the listing closed at ${data.closes_at}`, { closes_at: data.closes_at }); // R4
    return [{ check: 'received', result: 'before-close' }];
  },

  sealedUntil({ data, thread, reader, now }) {
    return now < parseTime(data.closes_at) && reader !== thread.counterparty ? data.closes_at : null; // R5
  },

  onAward({ engine, listing, proposal }) {
    // Before the close the thread is sealed from everybody who could accept (R5), so no acceptance gets here.
    if (standing(engine, listing)[0].proposal_hash !== proposal.hash) fail('forbidden', 'only the proposal recorded first can be accepted'); // R6
    return [{ check: 'award', result: 'first-recorded' }];
  },

  onRetract({ engine, listing, data, proposal, now, kind }) {
    if (kind === 'withdraw' && now >= parseTime(data.closes_at)) fail('invalid_state', 'after the close a proposal is not withdrawn', { closes_at: data.closes_at }); // R7
    // Before the close the thread is sealed from the owner (R5), so a decline gets here only after it.
    if (kind === 'decline' && standing(engine, listing)[0].proposal_hash === proposal.hash) fail('forbidden', 'the proposal recorded first is not declined: the rule decides'); // R9
  },

  result({ engine, listing, data, now }) {
    if (now < parseTime(data.closes_at)) fail('invalid_state', `there is no result before the close at ${data.closes_at}`, { closes_at: data.closes_at }); // R8
    const proposals = standing(engine, listing);
    return { closes_at: data.closes_at, proposals, first: proposals[0]?.proposal_hash ?? null };
  },
};

export const omppRules = {
  interface: 'ompp-rules/1',
  profiles: {
    [`${BASE}/stated/0.1`]: stated,
    [`${BASE}/stated-briefly/0.1`]: statedBriefly,
    [`${BASE}/first-recorded/0.1`]: firstRecorded,
  },
};
