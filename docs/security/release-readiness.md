# Release-readiness review (security, privacy, provenance)

Date: 2026-12-23, cut down on 2026-12-28 to what this repository holds: the core. A bounded,
local review before any publication. **Nothing is published, and anything public waits for
the project owner.**

This is an engineering review. It is **not** a legal assessment and makes **no claim of
compliance** with data-protection, consumer, professional or any other law. Operating a node
with real people's data needs that assessment done separately.

"Verified" below means: there is an automated test in this repository that passes, named in
the last column. "Gap" means: not done; do not rely on it.

## Checklist

| # | Topic | Verified | Gap, to close before production use | Evidence |
|---|---|---|---|---|
| 1 | **Private payloads** | Private sections and documents never appear in listing endpoints, feed, peer index (also on disk) or search; access denied before grant and after revocation; content checked against commitment and hash; relay stores no documents | The host can read everything it hosts; a relay can read what it forwards and keeps queued messages in its journal permanently. No end-to-end encryption | `federation.test.js` AT-09 |
| 2 | **Access scope** | Only parties read threads and contracts; only owners manage listings and grants; existence of private objects is not revealed; agents confined to scopes, categories, nodes, limits | Budget total and revocation are per node. A grant covers all revisions of a listing | `protocol-authz.test.js` AT-05, AT-06; `composition.test.js` |
| 3 | **Signed authentication** | Every message and query is signed; any change breaks the signature; wrong signer, wrong object kind, wrong audience, widened mandate all refused; an independent implementation agrees on every byte | Keys are not bound to legal identity. Query answers are not signed as a whole | `unit-core.test.js`, `protocol-authz.test.js` AT-04, `schemas.test.js`, wire client |
| 4 | **Replay** | Same message returns the stored receipt, also after restart and after expiry; id reuse with other content refused; a message cannot be processed by another node | Queries can be replayed within their lifetime (SDK: 120 s). Message ids are kept forever, which costs memory | `protocol-authz.test.js` AT-07, `persistence.test.js` |
| 5 | **Rate and resource limits** | Request body capped at 3 MB; documents capped; every string and list in the schemas is bounded | **No rate limiting, no per-sender quota, no cap on journal or memory growth, open registration by default, default HTTP timeouts, no cap on the size of a peer's answer.** Not fit for the open internet as is | `security.test.js` (limits) |
| 6 | **Hostile cross-node input** | Forged, altered, stolen and mis-attributed feed entries dropped with reasons; impossible times refused; peer key pinning enforced; relay only for registered participants and only to pinned peers; receipts from relays verified against the host's key; a node never fetches an address taken from a message | First contact with a peer configured by URL only trusts that URL. Peers are assumed to be chosen by the operator | `federation.test.js` AT-11b/c, `security.test.js` (outbound requests), `protocol-authz.test.js` |
| 7 | **Secrets and real data** | No e-mail addresses, PEM keys, tokens or home paths in any source, doc or example; the only seeds in the repository are published test vectors (this project's and RFC 8032's); demo persona keys are derived from public strings and labelled as such; all people, firms, addresses, register numbers and documents are synthetic | Scan again, history included, before anything becomes public | `security.test.js` (hygiene) |
| 8 | **Key rotation and revocation** | Mandates expire and can be revoked per node; a revoked mandate's open proposals cannot be accepted; a node refuses a peer whose key changed | **No rotation or recovery for participant or node keys.** A lost key is a lost identity; a stolen key cannot be disowned. Node key in a plain file (owner-readable only) | `protocol-authz.test.js` AT-06, `federation.test.js` AT-11c |
| 9 | **Immutable journal versus deletion** | Minimisation that exists: public records carry no private data; regions are coarse; documents live outside the journal; a relay stores no documents | **The journal cannot forget.** Display names, keys, private sections, proposals and evidence text stay in it for as long as the file exists; deleting an entry breaks the chain. No retention period, no erasure, no export per person. See below | design review only |
| 10 | **Dependencies and licences** | No dependency of the product (`sbom.cdx.json`); development tools pinned with checksums and checked against a licence list; nothing vendored; MIT throughout; provenance of every idea and standard recorded | The optional cross-check uses the system's Python `jsonschema` package, which is not shipped | `security.test.js` (hygiene), [related-work.md](../related-work.md) |
| 11 | **Disclosure process** | `SECURITY.md` describes how to report and what to expect, through the private vulnerability reporting of the repository's host, and names no personal address | **The channel is not switched on**: it can only be, and has to be checked, on the day a public repository exists. Until then there is no supported private way to report | `SECURITY.md` |
| 12 | **Adapters** | Not in this repository: the adapter for agents and the demonstration console are kept apart from the core, with their tests | Nothing here says anything about them | |
| 13 | **Tamper evidence** | Altered, removed, reordered or re-hashed journal entries stop the node from starting, settlement records and relayed messages included; a torn final write is discarded | Tamper-evident locally, not a public transparency log | `unit-core.test.js`, `persistence.test.js` AT-10 |

## The journal and personal data

The design choice that makes the node simple and verifiable (ADR-04: an append-only,
hash-chained record that is replayed) is in direct tension with deletion and retention
duties. Honest status: **unsolved in v0.1**. Options, none implemented:

1. **Keep payloads out of the journal.** Journal only hashes; store private sections, display
   names and free text in a separate store keyed by hash that can be deleted. Replay then
   needs a rule for "payload gone". This is the most promising direction and matches how
   documents are already handled.
2. **Checkpoints.** Periodically sign a state snapshot, keep it, and discard the journal
   before it. Loses the ability to re-verify old history.
3. **Per-record encryption with deletable keys.** Entries stay, become unreadable.

Also open: who is responsible for which data when a relay, a host and an index are run by
different operators; what a participant can demand from each; how long receipts must be kept
to remain useful as evidence. These are legal questions as much as technical ones.

## Before anything becomes public

- [x] Licence holder line: stays "Open Marketplace Protocol contributors" (decided 2026-12-23).
- [x] Commits written by the AI agent carry a clearly marked agent identity, never a person's.
- [x] Name: "Open Marketplace Protocol", short form **OMPP** (decided 2026-12-23). The first
      short form, "OMP", was dropped after a check found it in use by several projects, among
      them an "Open Market Protocol (OMP)" for marketplaces (Particl) and
      an "Open Memory Protocol (OMP)". For "OMPP" no marketplace or protocol project was found;
      the GitHub name `ompp`, the PyPI package `ompp` and the domain `ompp.org` are held by
      others, and the microsimulation platform OpenM++ also abbreviates itself "ompp". The long
      name was in use neither on npm nor on PyPI.
      Trade mark registers were not searched.
- [x] Repository layout: the core in a repository of its own, `ompp-core`, holding no profile; profiles in `ompp-profiles`; what is built on the protocol in others (decided 2026-12-28).
- [x] The domain behind the identifiers (`https://openmarketplaceprotocol.org`) is registered for the project: the owner
      verified that with the registrar on 2026-12-28. On 2026-12-23 it had been registered by nobody. The identifiers
      are names and are never fetched; should the base ever change, `node scripts/rebase-ids.js <base>` moves them all.
- [ ] Switch on private vulnerability reporting for the public repository and check that it works (`SECURITY.md` names no personal address, by decision of 2026-12-28).
- [ ] Re-run `npm run check` and `npm run mutate` on the state that will become public; the secret scan covers its history.
- [x] The GitHub organisation `openmarketplaceprotocol` is the project's.
- [x] The simulation and the research roadmap are not in this repository (decided 2026-12-28).
- [ ] State prominently that the reference node is not hardened (items 5, 8, 9 above).
- [ ] An audit by an outside party of the specification and, ideally, of the signature and
      canonical form code. The independent reviews so far are reviews by reviewers that did
      not write what they reviewed; none of them is an audit.
- [ ] Legal review if anything beyond synthetic data is ever to be processed.
