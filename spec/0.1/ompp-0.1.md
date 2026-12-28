# Open Marketplace Protocol (OMPP), version 0.1

**Status:** draft, implemented by the reference node in this repository and exercised by its
test suite and by an independent client (`conformance/wire_client.py`).
**Licence:** MIT. **Wire version string:** `0.1`. **Date:** 2026-12-23.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are to be read as in RFC 2119.

This document is the source of truth. The JSON Schemas in `spec/schemas/` are normative for
the shape of data, and the schema of a profile for the shape of that profile's data; where
prose and schema disagree, that is a defect to report. `spec/openapi.json` describes the HTTP
binding. `spec/test-vectors/` holds vectors any implementation can check itself against.

## 1. Model

OMPP lets independent **nodes** host **listings**, and lets **participants** negotiate, contract,
deliver and settle on them with signed messages. Nothing is shared between nodes except what
they publish.

| Term | Meaning |
|---|---|
| **Node** | A server with its own key and its own durable state. A marketplace. |
| **Host** | The node a listing was published to. It alone decides every state change of that listing and of the negotiations and contracts that derive from it. |
| **Participant** | Whoever holds a key. A person, an organisation, or software. |
| **Principal** | The participant on whose behalf a message is sent, and who is bound by it. |
| **Agent** | A key that acts for a principal under a **mandate** signed by that principal. |
| **Listing** | A statement of supply (`side: offer`) or demand (`side: request`): public, or addressed to named parties (§7.7). |
| **Thread** | The negotiation between a listing's owner and one counterparty. |
| **Proposal** | Complete terms put forward by one party in a thread, valid until a stated time. |
| **Contract** | The record formed when the other party accepts a proposal: terms plus both signed messages. Terms change only by an **amendment**, which is again a proposal that the other party accepts. |
| **Obligation** | One thing one party owes the other under a contract: a delivery or a payment. Its **debtor** owes it, the other party is its **creditor**. |
| **Delivery** | The debtor's signed statement that a deliver obligation is performed, with evidence. |
| **Settlement** | The outcome a payment rail reports for one pay obligation. v0.1 has one rail and it moves no money. |
| **Inquiry** | A signed question or answer between two parties that binds nobody (§7.8). |
| **Notice** | A signed statement one party puts on record about a contract. It changes nothing. |
| **Receipt** | A node's signed answer to one message. |
| **Profile** | A named, versioned extension that adds domain data and rules. |
| **Relay** | A node forwarding its own participant's message to the host. |
| **Index** | A node's verified copy of other nodes' public listings. |

The two parties of a contract are always called **provider** and **customer**, whatever the
domain calls them: on an offer the listing's owner is the provider, on a request the owner is
the customer. Who owes what is said by the obligations. Usually the provider delivers and the
customer pays, but a customer can owe a delivery (documents, access) and a provider a payment
(a deposit returned, a refund).

### 1.1 Acknowledgements that MUST NOT be confused

A message passing through the system collects several different acknowledgements. Each is a
separate signed object, signed by a specific party, and means only what is stated here.

| Acknowledgement | Object | Signed by | Means | Does not mean |
|---|---|---|---|---|
| Relay acknowledgement | `relay` member of an HTTP answer (unsigned) | — | A relay took the message, or handed it to the host | That the host recorded it |
| **Transport receipt** | receipt, `status: recorded` | the host node | The host validated the message and recorded it | That any other party agreed to anything, or read it |
| **Commercial acceptance** | message `proposal.accept` | the accepting party | That party agreed to exactly the cited terms, as a new contract or as an amendment of one | That anything was delivered |
| **Professional statement** | message `delivery.submit` carrying a profile attestation | the professional's own key | The professional states a result about exactly the cited document hashes | A licence, a seal under any professional regulation, or the creditor's acceptance |
| **Deliverable acceptance** | message `delivery.accept` | the creditor of the obligation | The creditor treats exactly the cited delivery as performance of that obligation, so that what depends on it can proceed | That the work is professionally correct, that money moved, or an acceptance in any particular legal sense: that is for the words of the terms |
| **Acceptance by lapse** | message `delivery.lapse` | the debtor who delivered | The review period both parties agreed in the terms passed without the creditor accepting or rejecting | That the creditor looked at the delivery or approved it |
| **Inquiry** | message `inquiry.send` | its sender | The sender said or asked this | An offer, an acceptance, or that the other party read it |
| **Notice** | message `contract.notice` | its sender | The sender said this, and the host recorded it at that time | That the other party read it or agrees, or that anything is defective, overdue or in dispute |

A further object, the **settlement record**, is signed by the host and reports what the rail
did for one pay obligation. On a rail that pays out across countries and assets it carries a
**provider receipt**, signed by the provider behind the rail (§9.6): the provider's word that
it paid out, to whom, where and how much. It is not the payee's word that the money arrived,
and a receipt marked `simulated` says that nothing was paid at all. A **mechanism result**
(§10.7) is the host's statement of what a rule of a listing has come to; it is no acceptance
and binds nobody. Implementations and user interfaces MUST NOT present a transport
receipt, a relay acknowledgement, an inquiry, a notice, or the completion of any carrying protocol (an
HTTP 200, an MCP tool result, an A2A task reaching a final state) as a commercial acceptance,
a professional statement or a deliverable acceptance, and MUST show an acceptance by lapse as
what it is. This is why the receipt status is called `recorded` and not "accepted".

## 2. Identity

A participant or node is identified by an Ed25519 public key written as a `did:key` identifier
(W3C did:key method): `did:key:z` followed by the base58btc encoding of the two bytes `0xed
0x01` and the 32-byte public key. Such identifiers match
`^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{44}$`.

The identifier is the key. No registry, account or resolver is involved, and the same
identifier is valid on every node. Consequences an implementer must accept in v0.1: a key
cannot be rotated without changing identity, and a lost key cannot be recovered. Other DID
methods are reserved for later versions; a v0.1 implementation MUST reject them.

## 3. Canonical form and hashes

Everything that is signed or hashed is first put into canonical form:

1. The JSON Canonicalization Scheme of RFC 8785, with one restriction:
2. numbers MUST be integers in the range −(2^53 − 1) … 2^53 − 1. A value containing any other
   number has no canonical form and MUST be rejected.

Thus: object members sorted by key, compared as sequences of UTF-16 code units; no
insignificant whitespace; strings serialised as ECMAScript `JSON.stringify` does (`\"`, `\\`,
`\b`, `\f`, `\n`, `\r`, `\t`, `\u00XX` in lower-case hex for other control characters, every
other character literally); strings MUST NOT contain lone surrogates. The canonical form is
encoded as UTF-8.

Quantities that need fractions are carried as strings or scaled integers. **Money** is always
`{ "currency": <ISO 4217 code>, "amount_minor": <integer> }` in the currency's minor unit.

A **hash** is the lower-case hexadecimal SHA-256 of bytes, prefixed `sha256:`. The **hash of a
JSON value** is the hash of its canonical form.

## 4. Signed objects

Six kinds of object are signed: `message`, `mandate`, `receipt`, `node`, `listing-status` and
`settlement`. Every one of them has the members `"ompp": "0.1"`, `"object": <kind>` and

```json
"sig": { "alg": "ed25519", "value": "<base64url without padding, 64 bytes>" }
```

- **Signing input:** the canonical form of the object without its `sig` member.
- **Signature:** Ed25519 (RFC 8032) over those bytes.
- **Content hash:** the hash of the object without its `sig` member. Messages, mandates and
  terms are referred to by content hash everywhere in the protocol.

Because `object` is inside the signed bytes, a signature made for one kind can never be
presented as another kind. A verifier MUST check `object` against the kind it expects.

## 5. Messages

### 5.1 Envelope

Every state change and every private read is one message (`spec/schemas/envelope.schema.json`):

| Member | Req. | Meaning |
|---|---|---|
| `ompp` | yes | `"0.1"` |
| `object` | yes | `"message"` |
| `id` | yes | Chosen by the sender, unique per sender. 8–64 characters of `A–Z a–z 0–9 _ . -`. |
| `type` | yes | Message type (§5.4). |
| `from` | yes | DID of the key that signs. |
| `on_behalf_of` | with mandate | DID of the principal, when `from` is an agent. |
| `mandate` | with agent | The complete mandate (§6). |
| `aud` | yes | DID of the node that must process the message. |
| `created_at`, `expires_at` | yes | UTC times, `YYYY-MM-DDThh:mm:ss[.sss]Z`; `expires_at` is later than `created_at` (`schema_invalid`). |
| `body` | yes | Object; shape depends on `type` (`spec/schemas/bodies.schema.json`). |
| `sig` | yes | Signature by `from`. |

The **principal** of a message is `mandate.principal` if a mandate is present, else `from`.

Every time in a message, including those inside the mandate and the body, MUST name a real
instant not before 1970. Strings such as `2027-02-30T00:00:00Z` or `2027-13-01T00:00:00Z` have
the right shape but name none; a node MUST reject the message (`schema_invalid`) and MUST NOT
let a runtime library reinterpret them.

### 5.2 Processing order

A node receiving a message addressed to it MUST apply these checks in this order and stop at
the first failure. A rejected message MUST leave no trace in the node's state.

| # | Check | Error |
|---|---|---|
| 1 | `ompp` is a version the node speaks | `unsupported_version` |
| 2 | Envelope matches the schema | `schema_invalid` |
| 3 | `type` is known | `unsupported_type` |
| 4 | `sig` verifies against `from` | `bad_signature` |
| 5 | If `on_behalf_of` differs from `from`, a mandate is present | `mandate_required` |
| 6 | Mandate: `agent` = `from`, `principal` = `on_behalf_of`, principal ≠ agent, mandate signature verifies against its principal | `mandate_invalid` |
| 7 | `aud` is this node (otherwise §14.4) | `wrong_audience` |
| 8 | Idempotency (§5.3) | `id_reuse_conflict` |
| 9 | Time: `created_at` ≤ now + 300 s; `expires_at` > now; lifetime ≤ the node's `max_ttl_seconds` | `clock_skew`, `message_expired`, `ttl_too_long` |
| 10 | Authorisation (§6.3) | `principal_required`, `mandate_expired`, `mandate_revoked`, `scope_missing`, `constraint_violation` |
| 11 | Body matches the schema for `type` | `schema_invalid` |
| 12 | The rules of §7–§10 for that type | various |

Steps 1–6 depend on nothing but the message; a relay performs them too. Rules 6 to 8 of §6.3
read the body and the state of the node; a host applies them within step 12. Among the rules
of step 12 the order is fixed only where a section says so, as §9.1 does: a message that
breaks several of them may get the error of any one.

### 5.3 Idempotency and replay

A node MUST remember every recorded message by the pair (`from`, `id`) together with its
content hash and receipt.

- The same (`from`, `id`) with the **same** content hash: the node MUST return the stored
  receipt unchanged and MUST NOT process the message again. This holds even after
  `expires_at`. The HTTP binding marks such an answer with `"duplicate": true`.
- The same (`from`, `id`) with a **different** content hash: `id_reuse_conflict`.

A sender that got no answer simply sends the identical envelope again. Because `aud` is
signed, a message recorded by one node cannot be processed by another.

### 5.4 Message types and required scope

| Type | Sender | Scope an agent needs |
|---|---|---|
| `participant.register` | anyone | principal only |
| `listing.publish`, `listing.withdraw` | owner | `listing:write` |
| `inquiry.send` | anyone | `inquiry:write` |
| `blob.put` | registered participant or party to a thread | `listing:write` or `delivery:submit` |
| `access.request` | anyone but the owner | `access:request` |
| `access.grant`, `access.revoke` | owner | `access:grant` |
| `proposal.submit` | a party | `proposal:write`; for an amendment also `contract:amend` |
| `proposal.withdraw` | the proposal's author | `proposal:write` |
| `proposal.decline` | the other party | `proposal:write` |
| `proposal.accept` | the other party | `proposal:accept`, or `mechanism:award` for what a mechanism decides (§6.3 rule 10); for an amendment `proposal:accept` and `contract:amend` |
| `contract.cancel` | a party the terms permit | `contract:cancel` |
| `contract.notice` | either party | `contract:notice` |
| `delivery.submit` | the debtor of the obligation | `delivery:submit` |
| `delivery.lapse` | the debtor who delivered | `delivery:submit` |
| `delivery.accept`, `delivery.reject` | the creditor of the obligation | `delivery:review` |
| `settlement.instruct` | the debtor of the pay obligation | `settlement:instruct` |
| `mandate.revoke` | principal | principal only |
| `query` | anyone | `read` |

"Principal only" means the message MUST be signed by the principal's own key; with a mandate
it is rejected with `principal_required`. An amendment that accepts deliveries (§9.8) is, for
those deliveries, also the act of their creditor: whichever of the two messages is the
creditor's needs `delivery:review` as well.

## 6. Mandates

### 6.1 Object

A mandate (`spec/schemas/mandate.schema.json`) is signed by the principal:

| Member | Meaning |
|---|---|
| `principal`, `agent` | DIDs. |
| `scopes` | Non-empty set from §5.4. |
| `limits` | Optional `{ currency, max_per_contract_minor, max_total_minor, max_unsecured_minor? }`. Without it the agent cannot commit money. `max_unsecured_minor`, when absent, is 0 (§6.2). |
| `constraints.nodes` | Optional list of node DIDs the mandate is valid at. |
| `constraints.categories` | Optional list; the listing's category must equal an entry or start with it followed by a dot. |
| `not_before`, `expires_at` | Validity window. |
| `note` | Free text for humans. |

A mandate's identifier is its content hash. The agent sends the whole mandate inside every
envelope; nodes store no mandates in advance.

### 6.2 Spending rules

Definitions, for terms *T* and a party *S* (provider or customer):

- **What S owes** in *T*: the sum of `amount_minor`, or `up_to_minor`, over the pay
  obligations of *T* whose debtor is *S*.
- A pay obligation is **unsecured** unless its `after` names a deliver obligation owed by the
  other party. An unsecured payment is one the debtor would have to make before the other side
  has delivered anything for it.
- **Increases and decreases** in what a party owes are the larger of the change in that sum and
  the change in its fixed amounts alone (`amount_minor`). Turning a ceiling into an amount
  makes it payable, turning an amount into a ceiling makes it unpayable; both count although
  the sum stays the same.
- The **contribution** of a contract to a mandate *M* whose principal is party *S* is the
  larger of (a) and (b), plus (c):
  (a) the increases in what *S* owes that *S* agreed to under *M*, summed over the contract's
  revisions, but not more than *S* owes under the current terms;
  (b) the sum of *S*'s pay obligations that were instructed under *M* and are settling or settled;
  (c) the decreases in what the other party owes that *S* agreed to under *M*, summed over
  the revisions.
  A cancelled contract contributes nothing.
- A live proposal **reserves** under the mandate it was submitted with: a proposal for a new
  contract what its author owes, an amendment proposal the amount by which its acceptance
  would raise the contract's contribution. It reserves as long as it could **still** be
  accepted, now or later: until its `valid_until`, the revocation of its mandate, the
  withdrawal of the listing, or, for an amendment, until it is stale (§9.8). A listing that is
  closed or expired can open again, and a withdrawn invitation can be renewed, so neither ends
  a reservation.
- **Committed** under *M* is the sum of all contributions and reservations at this node.

Checks. A failure is `budget_exceeded`; a sum that is not an exact integer fails.

| Message under mandate *M* | Checked when | Checks |
|---|---|---|
| `proposal.submit`, `proposal.accept` for a new contract | the sender's principal owes *a* > 0 | *M* has `limits` in the currency of the terms; *a* ≤ `max_per_contract_minor`; committed + *a* ≤ `max_total_minor`; the unsecured part of *a* ≤ `max_unsecured_minor` |
| `proposal.submit`, `proposal.accept` for an amendment | the contribution would rise from *c* to *c′* > *c* | `limits` in the currency; *c′* ≤ `max_per_contract_minor`; committed − *c* + *c′* ≤ `max_total_minor` |
| the same | the amendment adds an unsecured pay obligation of the principal | `limits` in the currency; **all** unsecured pay obligations of the principal in the amended terms, paid ones included, ≤ `max_unsecured_minor` |
| `settlement.instruct` | counting this obligation as instructed under *M* would raise the contribution from *c* to *c′* > *c* | `limits` in the currency; *c′* ≤ `max_per_contract_minor`; committed − *c* + *c′* ≤ `max_total_minor` |

In every check a proposal that the message supersedes is left out of *committed*. A party
that owes nothing and gives nothing up needs no limits: a selling agent needs only scopes.

What this gives a principal: an agent cannot make it owe more than the limits, cannot release
more than the limits on contracts the principal signed itself, cannot waive more of what the
principal is owed than the limits, and, unless `max_unsecured_minor` says otherwise, cannot
agree to pay before the other side has delivered, in one step or in several. What money cannot
measure, such as giving up a delivery by amendment, is controlled by the scope
`contract:amend`.

A payment instruction and a live amendment proposal of the same agent on the same contract
are held against the limits together: the check for `settlement.instruct` uses the larger of
the contribution after the instruction and the contribution after the instruction **and** the
amendment.

The unsecured rule looks at the form of the terms, not at their worth: a payment that follows
a delivery counts as secured however little that delivery is. The limits bound the amount;
whether terms are worth agreeing to remains for the agent and its principal to judge.

The total is enforced **per node**: a mandate valid at several nodes can commit up to its
total at each of them. Principals SHOULD use `constraints.nodes` or separate mandates per
node. (Cross-node budget is an open problem, §17.)

### 6.3 Authorisation of a message sent with a mandate

1. The type is not principal-only (`principal_required`).
2. `not_before` ≤ now < `expires_at` (`mandate_expired`).
3. The mandate has not been revoked at this node (`mandate_revoked`).
4. `scopes` contains the scope the type needs (`scope_missing`).
5. `constraints.nodes`, if present, contains this node (`constraint_violation`).
6. For `listing.publish`, `proposal.submit` and `proposal.accept`, `constraints.categories`
   covers the listing's category (`constraint_violation`): for a revision the old and the new
   one, for an acceptance or an amendment that of the listing as the first proposal cited it.
7. A `proposal.submit` MUST NOT have a `valid_until` later than the mandate's `expires_at`
   (`constraint_violation`).
8. A proposal that amends a contract, and its acceptance, need the scope `contract:amend` in
   addition (`scope_missing`). Without it an agent can conclude new contracts but cannot touch
   existing ones.
9. An agent whose own key is the other party of a thread or contract can do nothing there for
   its principal: not propose, accept, decline, withdraw, cancel, deliver, review, pay or send
   a notice (`conflict_of_interest`). Whoever collects bids for somebody must not award the
   work to itself. Nor can one key sign both sides of an agreement or of a delivery and its
   review, even with a mandate from each party. This stops the plain cases. An agent can use a
   second key, or decline the bids of others, and no host can see why; a principal who fears
   that keeps the scopes `proposal:write` and `proposal:accept`.
10. A mandate with `mechanism:award` and without `proposal:accept` covers one thing: the
    acceptance of a proposal for a new contract on a listing whose mechanism profile decides
    which proposal can be accepted (§10.7). Everything else such an agent tries to accept is
    refused (`scope_missing`). It is the principal's standing order to award what the rule
    decides, within the limits of the mandate, and it gives the agent no choice.

### 6.4 Revocation

`mandate.revoke { mandate_id }`, signed by the principal, takes effect at the node it is sent
to and only for mandates of that principal. From then on messages under that mandate are
rejected with `mandate_revoked`, and proposals submitted under it can no longer be accepted
(`proposal_not_live`). Contracts and amendments already agreed stay valid. There is no network-wide
revocation in v0.1; short validity windows are the safeguard.

## 7. Listings

### 7.1 `listing.publish`

The principal MUST be registered at the node (`participant.register`), otherwise
`registration_required`. The body:

| Member | Req. | Meaning |
|---|---|---|
| `listing_id` | for revisions | Absent on first publication. |
| `revision` | yes | 1 on first publication; then exactly the current revision plus one (`revision_conflict`). |
| `side` | yes | `offer` (the owner is the provider) or `request` (the owner is the customer). Cannot change. |
| `category` | yes | Lower-case tokens joined by `.` or `-`, for example `service.planning`. No registry; prefixes are matched at dots. |
| `title`, `summary` | title | Public text. |
| `price` | no | `{ currency, amount_minor, kind, per? }`, `kind` one of `fixed`, `asking`, `ceiling`. An indication; only proposal terms bind. It includes taxes and charges; a listing that means something else says so in `summary`. If present, proposals MUST use its currency. |
| `units_total`, `unit` | units | How many units can be contracted in total. |
| `region` | no | `{ country, area? }`, deliberately coarse. |
| `valid_until` | yes | After this time the listing counts as expired. |
| `profiles`, `critical` | no | §10. |
| `links` | no | §7.4. |
| `private_commitment` | no | §7.3. |
| `visibility` | no | `public` (the default) or `addressed` (§7.7). Cannot change. |

On first publication the node assigns `listing_id = "lst_" +` the first 24 hexadecimal digits
of the content hash of the publishing message. The content hash of the latest publishing
message is the **listing hash**; it identifies the revision.

Only the owner can revise (`forbidden`). A withdrawn listing cannot be revised, `side` and
`visibility` cannot change, and `units_total` cannot go below the units already contracted
(`invalid_state`).

### 7.2 Status and units

| Status | Meaning |
|---|---|
| `open` | Proposals and acceptances are possible. |
| `closed` | All units are contracted. Reopens if units return (a contract is cancelled, or an amendment lowers the units it holds) or `units_total` is raised. |
| `withdrawn` | Ended by `listing.withdraw`. Final. |
| `expired` | `valid_until` has passed. Computed from the clock, not stored. |

`units_available` = `units_total` − the units held by all contracts on the listing that are
not cancelled. A contract holds the `units` of its current terms, which an amendment can lower.

### 7.3 Private section

Material that must not be public is never part of the signed listing. The owner builds a
**private section** (`bodies.schema.json#/$defs/listing.private`): an object with a random
`salt` (at least 16 bytes, base64url), optional `details`, optional `documents` (hash, title,
media type, size), and any further members. The listing carries only
`private_commitment` = the hash of that object. The section itself travels next to the
message, outside the signed envelope (in the HTTP binding: `sidecar.private`).

The node MUST verify that the section hashes to the commitment and MUST reject a mismatch, a
commitment without section, or a section without commitment (`commitment_mismatch`). It then
discloses the section only to the owner and to principals holding a grant (§7.5). A grantee
MUST recompute the hash and compare it with the commitment in the owner-signed listing, which
the host returns with the section (§13.3): the host cannot swap the content unnoticed.

Because the published record is exactly the signed listing, nothing private can reach the feed
or an index, however those are implemented.

### 7.4 Links

`links` (in a listing or in terms) is a list of
`{ "rel": <relation>, "target": { "kind": "contract" | "listing", "host": <DID>, "id": <id>, "hash"?: <hash> } }`.
Relations defined here: `follow-up-of` (this work continues that contract) and `part-of`
(this work is a package of that contract). Other relations use a URI-like name with a colon.

For each link whose `target.host` is the processing node:

- kind `contract`: the principal MUST be a party to that contract. A contract that does not
  exist and a contract the principal is not party to get the same answer, `forbidden`. If
  `hash` is given it MUST equal the contract's terms hash (`terms_invalid`).
- kind `listing`: the listing MUST exist and be visible to the principal (`not_found`); a given `hash` MUST equal its current
  listing hash (`terms_invalid`).

The node records the result per link in the listing status record as `verified`. A link to
another node cannot be checked and is recorded as `unverified-remote`; a consumer MUST NOT
treat it as verified.

Links are how work composes: a planning contract, an independent review of its result, the
execution, and the purchase of materials for it are four ordinary contracts between different
pairs of parties, joined by links. There is no project object and no multi-party contract in
v0.1 (§17).

### 7.5 Documents and access

`blob.put { hash, size, media_type, title? }` stores a document at the node; its bytes travel
outside the envelope (`sidecar.content_b64`). The node MUST check length and hash
(`blob_mismatch`) and its size limit (`too_large`). Only registered participants and parties
to a thread on the node may store documents (`forbidden`).

A principal may read a stored document (query `blob.get`) if and only if it

- stored it, or
- is a party to a contract in which a delivery or a notice cites its hash as stored evidence, or
- is a party to a thread or contract in which a proposal names it in `terms.documents`, or
- is a party to a contract whose record holds a private section that lists it (§9.2), if the
  listing's owner stored the document or was entitled to it, without that listing, when the
  first proposal was made, or
- owns, or holds a grant for, a listing whose private section lists its hash, **and** the
  listing's owner is itself entitled to the document under one of the rules above, or
- sent or received an inquiry that cites its hash as stored evidence (§7.8 rule 8).

An evidence item with `stored: true`, and every entry of `terms.documents`, MUST cite a
document stored at the host that the sender may read already (in an inquiry: §7.8 rule 8); otherwise the answer is `not_found`, the same as for a document that does not exist. Naming
a hash, in a private section, a delivery or a notice, therefore never gives access to the
document behind it and does not reveal whether the host stores it.

`title` and `media_type` are the words of whoever stored the document. If several parties
stored the same bytes, a reader gets its own, otherwise those of the party through which it
may read the document, and never those of an unrelated party.

`access.request { listing_id, note? }` tells the owner someone asks. `access.grant
{ listing_id, grantee }` and `access.revoke { listing_id, grantee }` are sent by the owner. A
grant covers the private section of the listing and the documents it lists, for all revisions,
until revoked.

### 7.6 `listing.withdraw`

Owner only. Proposals on a withdrawn listing can no longer be accepted (`listing_closed`).
Contracts already formed are unaffected.

### 7.7 Addressed listings

A listing with `visibility: "addressed"` is for named parties only: a direct commission to one
architect, a tender among five invited firms, an offer to one customer. Its owner names them
with `access.grant` (§7.5). On an addressed listing a grant is the **invitation**: it lets the
grantee see the listing, read its private section, and negotiate on it.

1. An addressed listing MUST NOT appear in anything that is not addressed to one principal:
   not in public search, not under `GET /ompp/v0/listings/{id}` (404), not in the feed. An
   index MUST NOT take one from a peer's feed.
2. To every principal other than the owner and the current grantees the host answers as if the
   listing did not exist: every message and every link that names it gets the answer for an
   unknown listing (`not_found`; queries `forbidden`).
3. A grantee finds it with the query `listings.addressed` at the host, and the grant is an
   event for it. **No node is told of an addressed listing by federation**: a client asks the
   hosts it knows, for instance the peers of its home node (`peers.list`). A party on a
   marketplace the home node does not know has to be told where to look.
4. The listing does not say who else was invited, and the host MUST NOT tell a grantee, not
   even how many there are. The owner and the host know.
5. `access.revoke` withdraws the invitation. The party can no longer see the listing, propose
   on it, or accept the owner's proposal for a new contract (`forbidden`). It keeps its thread
   with the proposals both sides made, but the thread no longer says anything about the
   listing: title, hash and status are `null`, and it is told of no further event of it. Contracts it already
   has are not affected (§9.8 applies to them unchanged). The owner can still accept a live
   proposal the party made while it was invited.
6. Everything else is as for any listing: units, terms, mandates, profiles. A request
   addressed to one party is a direct commission, one addressed to several an invited tender.
   Nobody is obliged to answer, and an invitation binds nobody.

`access.request` is of no use here: whoever could send it has the grant already.

### 7.8 Inquiries

`inquiry.send { recipient, text, in_reply_to?, listing?, claim?, about?, outcome?, evidence? }`
is a question or an answer between two parties: whether somebody is interested, what a thing
would roughly cost, where a listing waits, whether something both work with can be clarified or
changed. **It binds nobody.** No rule of this document depends on one, and an interface
MUST NOT present one as an offer or an acceptance. What is to bind is a proposal.

1. It is sent to a node where the recipient can be reached, usually the recipient's home node.
   The sender needs no account there and can post it directly (§14.3), so it reaches a party
   on a marketplace the sender's own does not know.
2. The recipient MUST be registered there and take inquiries (`participant.register` with
   `accepts_inquiries: false` ends that; the default is `true`), or have written to the sender
   there before. Otherwise the answer is `not_found`, without saying which it was.
3. A host limits how many a sender can send to one recipient without an answer
   (`max_unanswered_inquiries` in its descriptor, at least 1): `limit_exceeded`. The first
   outcome of each request (rule 7) was asked for and does not count.
4. Only the two parties can read them (query `inquiries.list`); the event carries no text.
5. `listing: { host, listing_id, url? }` says where a listing waits, for instance one addressed
   to the recipient (§7.7) on a node the recipient's marketplace does not know. It is the
   sender's word. A **node** MUST NOT contact that address. A client contacts it only if its
   user or agent decides to, and checks that the node there has the key `host`.
6. `claim` is a self-asserted claim (§10.5). The signature proves that the sender holds the
   key. Whether the key belongs to a given person has to be known from elsewhere, for example
   from the place where that person publishes it.
7. `about: { scope?, artifact, revision, hash? }` makes the inquiry a **request** about one
   revision of one thing: `scope` (the shared work), `artifact` and `revision` are the names the
   parties use, `hash` is the content of exactly that revision. A host does not interpret or
   check them: the thing may be kept anywhere. The party asked answers with `in_reply_to`. It
   MAY state an `outcome`: `declined`, or `resolved`, where `evidence` can name what replaces
   the revision. An outcome MUST reply to a request of the **other** party (`invalid_state`),
   and a message carries `about` or `outcome`, not both (`schema_invalid`). A request is open
   until an outcome is stated; if there are several, the last one on record counts.
8. `evidence` has the shape it has in a notice (§9.9), without the kind `attestation`
   (`schema_invalid`): a professional statement is made in a delivery. `stored: true` lets the
   recipient read the document (§7.5), for good. The sender MUST be entitled to it without the
   help of a listing or of another inquiry (`not_found`), and an agent needs the scope
   `access:grant` as well (`scope_missing`). Who wants to be able to end the access grants it
   through a listing and names only the hash here.
9. A request and its outcome change nothing else: no contract, obligation, price or date, no
   listing, no document. `resolved` is no delivery and accepts none. The parties need no contract
   with each other, and MAY have contracts with others at other hosts. If they agree that work,
   price or dates are to change, the parties to that contract sign an amendment (§9.8).

**Asking one party directly**, from a marketplace that does not know theirs: learn the key and
node address from the party; send an inquiry to that node; on interest, publish an addressed
listing at home, grant access, and name it in a second inquiry; the other side goes to that
host directly and proposes, counters, or answers that it declines.

## 8. Negotiation

### 8.1 Threads and chains

There is exactly one thread per (listing, counterparty). Its identifier is `"thr_" +` the first
24 hexadecimal digits of SHA-256 over the UTF-8 string `<listing_id>|<counterparty DID>`. A
counterparty's first proposal opens it. The owner can only write into an existing thread and
MUST name `thread_id`. Nobody else can read or write it (`forbidden`).

Proposals form **chains**. A thread has one chain of proposals for new contracts. Every
contract has its own chain of proposals that amend it (§9.8). `seq` and `supersedes` of a
proposal refer to its own chain, and each chain has at most one live proposal. A change order
on one contract therefore never displaces an offer for the next contract or a change order on
another.

### 8.2 `proposal.submit`

| Member | New contract | Amendment | Meaning |
|---|---|---|---|
| `listing_id`, `listing_hash` | required | absent | The listing and the revision the sender has seen. A different current hash → `listing_revision_mismatch`. |
| `thread_id` | required for the owner | absent | |
| `seq` | required | required | Number of proposals already in the chain plus one. |
| `supersedes` | required | required | Content hash of the current latest proposal in the chain, or `null` for the first. |
| `terms` | required | required, with `terms.amends` | §8.4. |
| `valid_until` | required | required | The proposal binds its author until this time. |

A body that has `terms.amends` together with `listing_id`, `listing_hash` or `thread_id`, or
that has neither, is rejected with `schema_invalid`. The schema file alone does not express
this rule.

Rules for a proposal for a **new contract**:

1. The listing is open (`listing_closed`, `listing_expired`).
2. `seq` and `supersedes` match the chain's current latest proposal (`sequence_conflict`).
   This is what makes a counter-offer safe: it replaces exactly the proposal its author saw.
3. `terms.provider` and `terms.customer` are the listing owner and the thread's counterparty,
   in the roles `side` implies (`terms_invalid`).
4. `terms.units` is at least 1 (`terms_invalid`) and not more than the units available
   (`insufficient_units`); `terms.currency` is the currency of the listing's price, if it has
   one (`terms_invalid`); `terms.rail` is one the node offers (`unsupported_rail`) and can do what the terms ask of it (`unsupported_payout`, §9.6).
5. `valid_until` is in the future (`proposal_expired`) and within the node's limit
   (`terms_invalid`).
6. The obligations are well-formed (§8.5) and there is at least one (`terms_invalid`).
7. Profiles (§10), links (§7.4), mandate rules (§6).

The rules for an amendment proposal are in §9.8.

The previous latest proposal of the chain, if live, becomes `superseded`. The new one is
`live`. Its identifier is the content hash of its message. Either party may replace the live
proposal: revising one's own or countering the other's is the same message.

A proposal needs nobody's consent to be recorded. A host therefore limits the number of
proposals one party can put into one chain (`max_proposals_per_chain` in its descriptor, at
least 20); beyond it the answer is `limit_exceeded`. The other party's proposals do not count
against it.

### 8.3 Withdraw, decline

`proposal.withdraw { thread_id, proposal_hash }` by the author, `proposal.decline
{ thread_id, proposal_hash, reason? }` by the other party. Both require the cited proposal to
be the latest of its chain (`proposal_stale`) and live (`proposal_not_live`), checked before
who sends it. A proposal past its `valid_until` can still be withdrawn or declined.

### 8.4 Terms

`spec/schemas/terms.schema.json`. Terms are complete and self-contained: a contract is
nothing but accepted terms.

| Member | Req. | Meaning |
|---|---|---|
| `provider`, `customer` | yes | DIDs of the two parties. |
| `title` | yes | What is contracted. |
| `units` | yes | Units of the listing this contract holds. |
| `currency` | yes | ISO 4217 code of every amount in these terms. |
| `rail` | yes | The settlement rail for every payment of the contract. |
| `obligations` | yes | Who owes what, in which order (§8.5). |
| `cancellation` | yes | `{ by, until? }`: who may step back before anything is accepted or paid (§9.7). `by` is `none`, `either`, `provider` or `customer`. There is no default: every contract says it. |
| `amends` | in amendments only | `{ contract_id, terms_hash, accept_deliveries? }` (§9.8). |
| `payout` | no | `{ provider?, customer? }`, each `{ country, asset }`: where and in what that party is paid out, if not simply in `currency` (§9.6). |
| `documents` | no | Documents that are part of what is agreed: drawings, a bill of quantities. Each `{ hash, title, media_type, size }`, stored at the host (§7.5); both parties can read them from the proposal on. |
| `profiles`, `critical`, `links`, `notes` | no | |

The **terms hash** is the hash of the `terms` value. There is no price member: what each
party pays is the sum of its pay obligations, which a host shows as derived totals.

### 8.5 Obligations

An obligation is one thing one party owes the other.

| Member | Kind | Meaning |
|---|---|---|
| `id` | both | 1 to 32 characters of `a–z 0–9 _ -`, starting with a letter or digit. Unique in the contract for its whole life (§9.8). |
| `kind` | both | `deliver` or `pay`. |
| `debtor` | both | `provider` or `customer`: who owes it. The other party is its **creditor**. |
| `what` | deliver: required; pay: optional | What is to be delivered, or what the payment is for ("deposit", "second instalment", "retention"). |
| `amount_minor` | pay | The amount, at least 1, in minor units of `terms.currency`. It is the full sum to be paid, taxes and charges included. |
| `up_to_minor` | pay, instead of `amount_minor` | A **ceiling**: the amount is not agreed yet and will not exceed this. A ceiling cannot be paid; it is billed against by amendment (§9.8). |
| `after` | both, optional | Ids of obligations that must be accepted (deliveries) or settled (payments) before this one can be performed. |
| `due` | both, optional | `{ "by": <time> }` or `{ "within_days": <n> }`: when the parties agreed it is to be performed. |
| `review_days` | deliver, optional | The creditor's period for reviewing a delivery (§9.5). |

The shapes above are schema (`schema_invalid`), including the limit of 200 obligations in one
list. Beyond the schema (`terms_invalid`): ids are unique; every id in `after` names another
obligation of the same terms; the `after` relation has no cycle; for each party the sum of
what it owes fits in an exact integer. The order of the list carries no meaning.

`after` is the only member that affects what can happen. `due` is information for the
parties: `by` is a date, `within_days` counts days of 86 400 seconds from the time the
obligation became open (`open_since` in the contract record, §9.3). A reader computes the
date; a host stores none. **No state ever changes because a date passes.**

The one-delivery, one-payment contract of most purchases is two entries:

```json
"obligations": [
  { "id": "work", "kind": "deliver", "debtor": "provider", "what": "Structural concept" },
  { "id": "payment", "kind": "pay", "debtor": "customer", "amount_minor": 157500, "after": ["work"] }
]
```

Prepayment is a payment without `after` and a delivery `after` it. Instalments are several
payments, each `after` its milestone. A retention is a payment with a later `due`. A deposit
that comes back is a payment by the customer and a later payment by the provider.

## 9. Contracts

### 9.1 `proposal.accept`

Body: `{ thread_id, proposal_hash, terms_hash }`. The acceptor states both hashes so that it
is explicit which message and which terms it binds itself to. Because `amends` is part of the
terms, the terms hash of an amendment differs from that of a new contract with otherwise equal
terms: an acceptance can never land on the wrong kind.

Checks for the acceptance of a proposal for a **new contract**, in order:

| # | Rule | Error |
|---|---|---|
| 1 | Sender is a party of the thread | `forbidden` |
| 2 | A proposal with that hash exists in the thread | `proposal_mismatch` |
| 3 | It has not been accepted already | `already_accepted` (details name the contract) |
| 4 | It is the latest proposal of its chain | `proposal_stale` |
| 5 | It is live | `proposal_not_live` |
| 6 | Sender is not its author | `forbidden` |
| 7 | `terms_hash` equals the hash of its terms | `proposal_mismatch` |
| 8 | now < its `valid_until` | `proposal_expired` |
| 9 | The mandate it was submitted under has not been revoked | `proposal_not_live` |
| 10 | The listing is open and, if addressed, still addressed to the sender | `listing_closed`, `listing_expired`, `forbidden` |
| 11 | Its units ≤ units available | `insufficient_units` |
| 12 | Mandate rules, including the spending rules of §6.2 | §6 |

On success, atomically: the proposal becomes `accepted`; a contract is created with
revision 1; the listing's available units are reduced, and the listing closes if none remain.
The contract identifier is `"ctr_" +` the first 24 hexadecimal digits of the content hash of
the accepting message. Rules 1–9 and 12 apply to the acceptance of an amendment as well; what
replaces rules 10 and 11 is in §9.8.

A node MUST process acceptances one at a time against its durable state. Two acceptances that
cannot both hold are decided by arrival order; the later one fails with rule 3, 10 or 11.
Together with §5.3 this gives: a retried acceptance never creates a second contract, and a
listing never contracts more units than it has.

### 9.2 The contract record

A contract (query `contract.get`, parties only) contains at least:

| Member | Content |
|---|---|
| `id`, `host`, `listing_id`, `thread_id`, `provider`, `customer` | Fixed for the life of the contract. |
| `status` | `active`, `complete` or `cancelled` (§9.3). |
| `revision`, `terms`, `terms_hash` | The current revision. |
| `revisions` | Every revision in order: its number, terms hash, the proposing message, the accepting message, the checks profile rules recorded (§10.3), and when it was recorded. |
| `listing` | The listing as the first proposal cited it: `listing_hash`, `envelope` (the signed revision) and `private`, its private section if the counterparty could read it when that proposal was made, else `null`. Later revisions of the listing and withdrawn grants do not change it, and the documents it lists stay readable for both parties as §7.5 says. |
| `obligations` | Every obligation any revision has had, with its state, `open_since`, the revision that added it, its deliveries (message, state, review or lapse, the revision in force) and its settlement instruction and record. |
| `amendments` | The contract's chain of amendment proposals (§8.1, §9.8) in order, each with its message, author, status, terms hash and checks, whether accepted or not. |
| `notices` | The notices on record (§9.9). |
| `cancellation` | The cancelling message with its sender and time, or `null`. |
| `totals` | Derived: what each party owes in the current terms. |

Member names inside these lists:

| List | Members |
|---|---|
| `revisions[]` | `revision`, `terms_hash`, `proposal_hash`, `proposal`, `acceptance`, `checks`, `at` |
| `obligations[]` | The members of the obligation in the terms, and `state`, `open_since`, `revision_added`, `revision_voided`, `deliveries`, `attempts`, `instruction` (of a payment that is settling or settled), `settlement` (the settled record), `settlement_failures` (a number), `last_failure` (`{ instruction, settlement }` of the last failed attempt, or `null`) |
| `deliveries[]` | `hash`, `at`, `revision`, `status` (`submitted`, `accepted`, `rejected`, `void`), `envelope`, `review`, `lapse`, `accepted_by` (`creditor`, `lapse`, `amendment` or `null`), `amendment` (the proposal hash of the amendment that accepted it) |
| `amendments[]` | `seq`, `proposal_hash`, `terms_hash`, `author`, `status`, `checks`, `totals`, `envelope` |
| `notices[]` | `hash`, `at`, `revision`, `principal`, `envelope` |
| `cancellation` | `by`, `at`, `envelope` |
| `totals` | `currency`, `customer_owes_minor`, `provider_owes_minor` |

`proposal`, `acceptance` and `proposal_hash` at the top level repeat those of the last revision.

A party SHOULD verify a contract without trusting the host. For every revision: both messages
verify against their signers; the two principals are exactly `provider` and `customer` and are
different; the acceptance cites this proposal hash and these terms; the terms hash is the hash
of the proposal's terms. For revision *n* > 1: its `terms.amends` cites this contract and the
terms hash of revision *n* − 1, so the revisions form a chain. The contract id follows from the
acceptance of revision 1, and `listing` is the one its proposal names.

A valid signature is not enough for the other messages: a host could show a rejection where an
acceptance belongs, or a message about another contract. Every delivery, review, lapse,
instruction, notice, amendment proposal and the cancelling message counts only if it is of the
type its place in the record requires, is signed for the party entitled to send it, is
addressed to this host, names this contract, and cites the delivery, obligation, amount or
terms hash it is shown with. A settlement record verifies against the host and cites the hash
of the instruction it is shown with, and one on the simulated rail says so. Where the terms
agree on a payout for the payee, the record carries a provider receipt that passes the
checks of §9.6. A cancellation
comes from a party the terms permit, before `until`, on a contract in which nothing was
accepted or paid. Every delivery an amendment accepts is shown as accepted by it.

A message sent under a mandate also has to be within it, as far as can be seen offline: the
scope for its type (and `contract:amend`, `delivery:review` where §9.8 asks for them), the
node, a validity window that meets that of the message, and, for proposals and acceptances,
the currency and the limit per contract. The total cannot be checked from one contract.

A client also compares what it got with what it asked for: `id` with the contract requested
and `host` with the node addressed. The same holds for threads and private sections.

`status`, `state` and `totals` are the host's derivation from these messages. A verifier
recomputes them. What it cannot check is what only the host knows: when it received something,
and whether it left something out.

Accepted terms never change. A change is a new revision that both parties signed, appended to
the record; nothing is ever altered by one side alone, and nothing recorded is removed.

### 9.3 Obligation states

| Kind | States |
|---|---|
| deliver | `pending` → `open` → `delivered` → `accepted`; a rejected delivery returns it to `open` |
| pay | `pending` → `open` → `settling` → `settled`; a failed settlement returns it to `open` |
| both | → `void`, when an amendment removes it or the contract is cancelled |

An obligation is `pending` until every obligation named in its `after` is `accepted` or
`settled`; then, and from the start if it has no `after`, it is `open`. Only an open
obligation can be performed (`invalid_state` otherwise): nothing is delivered or paid ahead of
the order the parties agreed. A party that wants its readiness on record earlier sends a
notice (§9.9).

Every change of state is caused by exactly one recorded message or rail report. `open_since`
is the time the host received the message, or recorded the rail report, that first made the
obligation open; it is set once and never changes. A void obligation stays in the record with
its history, and its id is never used again.

The **status** of a contract is derived: `cancelled` if a cancellation was recorded;
otherwise `active` if any obligation is `pending`, `open`, `delivered` or `settling`;
otherwise `complete`. Only `cancelled` is final: a complete contract becomes active again if
an amendment adds an obligation, for example a refund after a defect is found.

### 9.4 Delivering and reviewing

| Message | By | Requires | Effect |
|---|---|---|---|
| `delivery.submit { contract_id, obligation, evidence, statement?, profiles? }` | the debtor | a deliver obligation that is `open` | `delivered` |
| `delivery.accept { contract_id, delivery_hash, note? }` | the creditor | the delivery is the one awaiting review on its obligation | `accepted` |
| `delivery.reject { contract_id, delivery_hash, reason }` | the creditor | the same | `open` |

A message from the wrong party is rejected with `forbidden`, in the wrong state with
`invalid_state`, and one that names an obligation or a delivery the contract does not have, or
an obligation of the other kind, with `not_found`, checked before who sends it (this holds for
§9.5 and §9.6 too).

A party that delivered the wrong thing cannot replace the delivery while it awaits review. It
sends a notice and asks for a rejection, then delivers again; a review period starts anew with
every delivery. A delivery is identified by the content hash of its message; that hash also
identifies the obligation, which is why accepting and rejecting name only the delivery. An
evidence item with `stored: true` MUST cite a document stored at the host that the sender may
read (`not_found`, §7.5). `note` lets a creditor accept with reservations in its own words. Every key of
`profiles` MUST be a profile of the contract's terms (`schema_invalid`): data for any other
would be recorded without anybody having checked it.

Acting again on an obligation that returned to `open` needs a new message with a new id. A
receipt reports what its message did, not the present state; the receipts for
`delivery.submit` and `settlement.instruct` carry the number of the attempt.

### 9.5 Acceptance by lapse

A party that does nothing must not be able to freeze a contract in which the other side has
performed. The terms can therefore give a deliver obligation a `review_days`.

`delivery.lapse { contract_id, delivery_hash }`, sent by the debtor who delivered, is recorded
if the delivery is still awaiting review and at least `review_days` × 86 400 seconds have
passed, by the host's clock, since the host received it (`invalid_state` otherwise, also when
the obligation has no `review_days`). The obligation becomes `accepted`, recorded as accepted
**by lapse**, and what depends on it can proceed. A later `delivery.reject` is refused.

Nothing happens by itself: the period only makes a message admissible, as `valid_until` does
for an acceptance. Both parties agreed to the period when they signed the terms. Without
`review_days` there is no lapse, and a creditor's silence leaves the delivery awaiting review.

### 9.6 Paying

`settlement.instruct { contract_id, obligation, amount }` is sent by the debtor of a pay
obligation (`forbidden`) that is `open` and has an `amount_minor` (`invalid_state`; a ceiling
cannot be paid). `amount` MUST state exactly that amount in `terms.currency`
(`amount_mismatch`); it pins what the payer releases. The spending rules of §6.2 apply.

The obligation becomes `settling`. The host records, with the instruction, the terms hash in
force, payer, payee, amount and rail, and hands exactly these to the adapter of the rail,
with the content hash of the instruction as idempotency key, on the first call and on every
repetition after a restart. While an adapter gives no outcome the obligation stays `settling`;
a host that keeps running MAY repeat the call, and MUST after a restart. An adapter MUST end every instruction with `settled` or `failed`.
The host records the outcome as a signed settlement record
(`spec/schemas/settlement.schema.json`): contract, obligation, instruction hash, terms hash,
amount, payer, payee, rail, `simulated`, reference, status. `settled` makes the obligation
`settled`; `failed` returns it to `open`, and a new instruction may follow. A node MUST NOT
create a settlement record without a report from the rail, and MUST complete an interrupted
settlement after a restart.

The rails of v0.1 are **`https://openmarketplaceprotocol.org/rails/simulated`** and
**`https://openmarketplaceprotocol.org/rails/mock-psp`**. Neither contacts anybody or moves
anything; their records carry `"simulated": true`. A node MUST NOT label a record from them
otherwise. The second is a mock of a payment provider and exists to exercise what follows.

**Price and payout.** Every amount of a contract is in `terms.currency`, an ISO 4217 code:
what is owed, what an instruction names, what a mandate's limits count. In what, and where, a
party is *paid out* is a different matter, and the terms can say it: `payout.provider` and
`payout.customer`, each `{ country, asset }`. `country` is an ISO 3166-1 alpha-2 code.
`asset` is `iso4217:<code>` for a state currency; anything else is named by its CAIP-19
identifier, for example `bip122:000000000019d6689c085ae165831e93/slip44:0`. **The protocol
has no asset of its own**, and a contract is never denominated in anything but a state
currency. Both parties sign the terms, so both agree to it. An amendment cannot change a
payout that was agreed; it can add one for a party that had none (`terms_invalid`).

**What a rail can do.** A rail MAY state its capabilities, and the host publishes them in its
descriptor (`rail_capabilities`, §14.1): the country of the operator, the currencies it
charges (`denominations`), the key of the provider behind it, and `corridors`: per country of
a payee, the assets it pays out there. For such a rail a host MUST refuse, before a proposal
is recorded and again before it is accepted (`unsupported_payout`): a `currency` that is not
among the denominations; terms that do not state a payout for every party to whom a payment is
owed; a payout whose country has no corridor, or whose asset is not among those of that
corridor. A rail that states no capabilities pays out in the contract's currency only: terms
on it MUST NOT carry `payout` (`unsupported_payout`). Capabilities say what the operator's
account at the provider can do. They are the operator's word: a host does not check a party's
country or identity, and whether a payment to a given person is lawful is for the provider
and the operator.

**The provider's receipt.** A rail with capabilities ends an instruction with a **provider
receipt** (`spec/schemas/provider-receipt.schema.json`), signed with the provider's key:
`rail`, `reference`, `instruction`, `status` (`paid` or `failed`), `simulated`, `charged`,
`payee`, and for `paid` also `payout { country, asset, amount_minor }`, `fees[]`
(`kind`, `amount_minor`, in minor units of the asset paid out), and `fx { num, den, source,
quoted_at }` unless the asset paid out is the contract's currency. The numbers are exact:

    payout.amount_minor = floor(charged.amount_minor × fx.num / fx.den) − sum of fees

with `fx.num / fx.den = 1` where nothing is converted. Conversion and fees are the payee's:
the debtor owes, and is charged, the amount of the obligation and nothing else.

Before it records anything, the host MUST check that the receipt is signed by the provider
the rail names; is about this rail and this instruction; names the amount instructed and the
payee; pays out in the country and asset the payee agreed to; says `simulated` as the rail
does; satisfies the equation; and that no payment on this rail is on record as settled under
the same `reference`. `paid` then gives a settlement record with status `settled`, `failed`
one with `failed`; both carry the receipt as `provider_receipt`. **If a check fails there is
no report**: the host records nothing, neither `settled` nor `failed`, because money may have
moved, and the obligation stays `settling` until a sound receipt arrives. A client checks the
same from the contract record (§9.2), and compares the provider's key with the host's
descriptor where it has it.

The provider holds the money and decides whom it pays. A host passes on an instruction and
records a report; it never holds funds, and neither does this protocol.

**Paying outside the protocol**, for example by bank transfer, is not a pay obligation: there
is no rail that could report it, and a simulated one would record what did not happen. It can
be written as a **delivery owed by the payer** ("transfer of 1,000.00 EUR to the account named
in the documents"), delivered with a reference as evidence and accepted by the payee when the
money has arrived. What it says is what the two parties say; no host has seen money. Such an
obligation is not an amount: it does not appear in the totals and **no mandate limit counts
it**. A principal whose agent is not to agree to such terms does not give it `proposal:accept`.

### 9.7 Cancellation

`terms.cancellation` says who may step back before anything has been accepted or paid:
`{ "by": "none" | "either" | "provider" | "customer", "until"?: <time> }`.

`contract.cancel { contract_id, terms_hash, reason }` is recorded if

1. the sender is a party and `by` permits its role (`forbidden`);
2. `terms_hash` is the contract's current terms hash, so that a cancellation signed before an
   amendment cannot act on the terms after it (`invalid_state`);
3. the contract is `active`, `until`, if given, has not passed, and no obligation is
   `accepted`, `settled` or `settling` (`invalid_state`).

Then every obligation becomes `void`, including deliveries still awaiting review, the units
return to the listing, and the contract is `cancelled` for good.

This is a right to withdraw before performance, not a right to end a running contract: it
ends with the first accepted delivery or settled payment of either side. Until then a
creditor can read a submitted delivery and still cancel; parties who must not lose work that
way put a payment first in the order of obligations, or agree `by: "none"`. Every other
ending is an amendment (§9.8).

### 9.8 Amendments

Change orders, new dates, bills against a ceiling, agreed price reductions, refunds, agreed
endings: every change to a contract is made the way the contract was made. One party proposes
complete new terms, the other accepts them. There is no separate message type.

A `proposal.submit` whose terms carry `amends: { contract_id, terms_hash, accept_deliveries? }`
is an amendment proposal. It belongs to the chain of that contract (§8.1). It is recorded if

1. the sender is a party to the contract (`forbidden`, also if the contract does not exist),
   and, under a mandate, has the scope `contract:amend`;
2. the contract is not cancelled (`invalid_state`) and `amends.terms_hash` is its current
   terms hash (`proposal_stale`);
3. `seq`, `supersedes` and `valid_until` are right for the chain, as for any proposal;
4. `provider`, `customer`, `title`, `currency`, `rail`, `profiles`, `critical` and `links`
   are identical to the current terms (`terms_invalid`). Only `obligations`, `units`,
   `cancellation`, `documents` and `notes` can differ;
5. `units` is not higher than before (`terms_invalid`); it may be lower, down to 0;
6. the obligations are well-formed (§8.5); the list may be empty; and each obligation is
   **kept**, **removed** or **added**:
   - *kept*: its id is in the current terms, and its content is identical except that `due`
     may differ (`terms_invalid`). An id means one thing for the life of the contract;
   - *removed*: an obligation of the current terms that the new terms leave out. Only
     obligations that are `pending` or `open` can be removed (`invalid_state`);
   - *added*: its id has never been used by any revision of this contract, and the contract
     has had at most 200 obligations over its whole life, void ones included (`terms_invalid`);
7. every hash in `accept_deliveries` is a delivery that awaits review on a kept obligation
   (`invalid_state`);
8. profile rules and the spending rules of §6.2 hold.

To change what is owed, an obligation is removed and another added under a new id; only a date
can change in place. Listing status, listing revision and available units play no part.

`proposal.accept` of an amendment proposal applies rules 1–9 of §9.1, then these, then rule 12:

| # | Rule | Error |
|---|---|---|
| A0 | Under a mandate: scope `contract:amend` | `scope_missing` |
| A1 | The contract is not cancelled, and `amends.terms_hash` is still its current terms hash | `proposal_stale` |
| A2 | Every obligation the amendment removes is still `pending` or `open`, and nothing was recorded for it after the proposal: no delivery, review, lapse, instruction or rail report | `proposal_stale` |
| A3 | Every delivery in `accept_deliveries` still awaits review | `proposal_stale` |
| A4 | Under a mandate: `delivery:review` if the sender is the creditor of a delivery in `accept_deliveries` | `scope_missing` |

Once a proposal is stale by A2 or A3 it stays stale. On success, atomically:

- the proposal becomes `accepted`, and the contract gets the next revision: the new terms,
  their hash, and both signed messages are appended to `revisions`. The contract id stays;
- kept obligations keep their state, deliveries, instructions, settlement records and
  `open_since`. No kept obligation moves anywhere;
- removed obligations become `void`;
- added obligations start `pending`, or `open` if their `after` is already satisfied;
- every delivery in `accept_deliveries` is accepted by this step, as if its creditor had sent
  `delivery.accept`. This lets the parties agree in one step, for example, "accepted as it is,
  for a lower price";
- if `units` is lower, the difference returns to the listing.

Typical uses:

| Purpose | Amendment |
|---|---|
| Change order | Add a delivery and a payment. |
| New date | Keep the obligation, change its `due`. |
| Billing by effort | Terms hold a ceiling (`up_to_minor`). To bill, remove the ceiling and add a payment of the agreed amount, plus a new ceiling for the rest if work continues. Both parties sign the amount. |
| Price reduction after a defect | Remove the open payment, add a lower one, and accept the delivery in the same step. |
| Refund after completion | Add a payment owed by the provider. The contract is active again until it is settled. |
| Agreed ending | Remove what is still open; lower `units` to free the listing. |

### 9.9 Notices

`contract.notice { contract_id, obligation?, delivery_hash?, text, evidence? }` puts a
statement of one party on the record of a contract: a defect notice, a reminder, a notice of
readiness or of delay, a declaration that it considers the contract ended. Either party may
send it, in every status of the contract (`forbidden` for anyone else). `obligation`, if
given, is an id some revision of the contract has used, and `delivery_hash` a delivery of the
contract (`not_found`). `text` has at most 2000 characters.

A notice changes no state, and nothing in the protocol depends on notices: a host MUST NOT
derive a status such as "disputed" from them, and profile rules MUST NOT refer to them. The
receipt proves that the host recorded the notice at that time. It is made available to the
other party as an event that carries no text. A host limits the number of notices per sender
and contract (`max_notices_per_contract` in its descriptor, at least 20); beyond it the answer
is `limit_exceeded`.

The protocol decides no dispute. If the parties agree on an outcome, they record it as an
amendment. If they do not, the decision of a court, an arbitrator or anyone else is outside
v0.1, and the contract record with every signed message and receipt is the evidence.

## 10. Profiles

Profiles are the second of three layers. The core in this document is the same on every node.
Profiles are open, versioned and reusable; a node chooses which to offer. A marketplace
instance adds its own policy, catalogue and governance on top.

### 10.1 What a profile is

A profile is identified by a URI in a namespace its maintainer controls. Those this project
maintains are `https://openmarketplaceprotocol.org/profiles/<name>/<version>`; they are published apart from this
specification (§10.6). A profile consists of four things, kept together in one directory:

| File | Content |
|---|---|
| `profile.json` | The **manifest** (`spec/schemas/profile-manifest.schema.json`): id, name, version, kind, status, the parts it defines, the rules it declares, and optionally the profile it restricts |
| `schema.json` | A JSON Schema with up to three **parts**: `listing` (data in `listing.publish`), `terms` (data in `terms.profiles`), `delivery` (data in `delivery.submit`) |
| `README.md` | The normative text of the vocabulary and of every rule |
| `cases.json` | Conformance cases (§18) that any implementation can play against any node |

| Kind | What it is about |
|---|---|
| `domain` | What is traded in a sector: vocabulary for products, services and roles, and rules that follow from it |
| `jurisdiction` | What a country or region requires on top of a domain profile. Always restricting (§10.4) |
| `mechanism` | How a counterparty and a price are found, or a reward is divided (§10.7) |
| `trust` | Statements by third parties about a key (§10.5). None is defined |

### 10.2 Offering a profile

A profile whose manifest declares no rules is pure **vocabulary**: a node can offer it by
loading its schema, without any code written for it. A profile that declares **rules** changes
which messages a host refuses. A node MUST NOT offer such a profile unless it implements every
rule the manifest declares; there is no partial support. A node lists the profiles it offers
in its descriptor, and that list is the capability negotiation between instances.

- For a profile it offers, a node MUST validate the data (`schema_invalid`) and apply the rules.
- For a profile it does not offer, a node MUST carry the data unchanged and ignore it,
- unless the profile is named in the `critical` list next to it: then the node MUST reject the
  message (`unsupported_critical_profile`). Every entry of `critical` MUST be a key of
  `profiles` (`schema_invalid`).
- A delivery part is validated wherever a `delivery.submit` carries one. **Which** delivery
  must carry it is a rule the profile declares, not a default of core: a profile names, in its
  terms data, the obligation its delivery part belongs to.
- If a node does not offer, or no longer offers, a profile that the terms of a contract name in
  `critical`, it MUST refuse every `delivery.submit` under that contract
  (`unsupported_critical_profile`): the rules the profile declares for a delivery could not be
  applied. An amendment proposal is refused already, because its terms name the profile. What
  is on record stays as it is, and the contract goes on once the node offers the profile again.

### 10.3 What a profile can and cannot do

A profile can only narrow what core accepts.

1. A profile rule can refuse a message that core would record. It can never make a node record
   a message that core refuses.
2. A profile cannot add or change a state transition, cannot change who may send which
   message, and cannot change what a receipt, an acceptance or a settlement record means.
   It can require or forbid obligations only through a declared rule on `proposal.submit`:
   its schema parts see the profile's own data, never the core terms. A profile **on a
   listing** can declare rules on more than that (§10.7).
3. A rule may attach **checks** (named results such as `statement: named`) to a proposal
   or to the acceptance that forms a contract; they are recorded with the contract revision and
   carry no authority beyond what the profile text says.
4. Profile rules run on amendment proposals as on any proposal. The profiles of a contract
   and their data cannot be changed by amendment (§9.8), so what a delivery was checked
   against stays what the contract says.

Two nodes therefore never disagree about what a recorded message means. They can only differ
in that the node offering more profiles refuses more.

### 10.4 Restricting profiles

A profile whose manifest names another profile under `restricts` adds nothing and only
narrows that **base** profile.

- In a message it appears as a key of `profiles` with the empty object `{}` as value. A value
  with any member is rejected (`schema_invalid`), so a restricting profile cannot carry data.
- The base profile MUST be present in the same `profiles` object (`schema_invalid`).
- Each part of the restricting profile's schema is applied to the **base profile's data**, in
  addition to the base profile's own schema. Its rules, if any, receive the base data.
- A restricting profile cannot restrict another restricting profile.

Whatever is valid under a restricting profile is therefore valid under its base, and a node
that offers only the base still reads and processes it completely. A profile of kind
`jurisdiction` MUST be restricting: what a jurisdiction demands is expressed as a constraint on
a domain profile. If a jurisdiction needs data the domain profile does not have, the domain
profile needs a new version; the jurisdiction profile does not grow its own data.

### 10.5 Claims about parties

Who a key belongs to in the world is not vocabulary of any one sector. Core therefore defines
one shape for a party's statement about its own qualification or registration,
`credential_claim` in `common.schema.json` (title, jurisdiction, register, registration id), and
profiles that need such a claim SHOULD use it. Its member `verification` has exactly one
allowed value in v0.1, `self-asserted`: the protocol transports the claim and verifies nothing
about it, and the constant exists so that no reader can take it for verified.

A statement by a third party about a key (a chamber confirming a registration, a register
confirming a firm) would be a profile of kind `trust`, signed by its issuer. None is defined in
v0.1, and no participant, agent or node may stand in for such an issuer.

### 10.6 Profiles are published apart from this specification

No profile is part of this specification, and the core names none. A profile has a
maintainer, a version of its own and its own normative text (the `README.md` in its
directory, §10.1); it can change without the core changing, and a node offers the profiles its
operator chooses (§10.2). What two hosts need to agree on about a profile is in the profile:
its identifier, its schema, its rules and its conformance cases.

`spec/example-profiles/` holds four **examples**, invented to show and to test every part of
this chapter: a vocabulary without rules, a profile with rules on a proposal and on a
delivery, a profile that restricts it (§10.4), and a mechanism (§10.7). They describe nothing
anybody trades, they state nothing about any real law, and no node offers them unless it is
configured to.

How an implementation comes by the code of a profile's rules is its own business and no part
of the protocol. It MUST NOT be anything a message, a listing or a peer can cause: which rules
a host applies is decided by whoever operates it, and said in its descriptor.

### 10.7 Mechanisms

A profile of kind `mechanism` on a **listing** says how proposals on that listing are made and
which of them can become a contract. Core has no auction and no bounty in it; it has the
points at which such a profile can refuse.

1. A listing carries at most one mechanism profile and names it in `critical`
   (`schema_invalid`), so that a node which does not implement the rules refuses the listing
   (`unsupported_critical_profile`) instead of hosting it as an ordinary one. A revision
   neither adds nor removes a mechanism (`invalid_state`).
2. Rules of a profile on a listing can be declared on `listing.publish`, on every
   `proposal.submit` for that listing and for contracts formed from it, on `proposal.accept`
   of a proposal for a new contract, on `proposal.withdraw` and `proposal.decline` of such a
   proposal, and on `read`: for a time, a rule can keep the proposals of a thread from being
   read by anybody but their author. `thread.get` by such a party, and every message of such
   a party about that thread, is then refused (`forbidden`, with `sealed_until`) before the
   host examines anything about the proposals in it, so that no answer depends on what a sealed
   proposal says; `threads.list` shows the thread with `latest: null` and `sealed_until`.
   Rules on proposals, acceptance, withdrawal and decline are those of the listing revision the
   proposal cites.
3. As everywhere in §10.3, a rule only refuses. **The outcome of a mechanism binds nobody by
   itself**: a contract arises from a signed `proposal.accept`, by the owner or by an agent
   under the owner's mandate. A mechanism that decides which proposal can be accepted makes
   that acceptance possible for an agent holding only `mechanism:award` (§6.3 rule 10).
4. What a mechanism has come to is stated by the host in a **mechanism result**
   (`spec/schemas/mechanism-result.schema.json`), signed by the node, with the members the
   profile defines. The query `mechanism.result { listing_id }` gives it to the owner of the
   listing and to every party that has a thread on it (`forbidden` for anybody else, and for
   a listing without such a profile).
5. If a node does not offer, or no longer offers, a profile that a listing names in `critical`,
   it MUST refuse every proposal and acceptance on that listing and on contracts formed from
   it (`unsupported_critical_profile`), and MUST NOT show the proposals of its threads to
   anybody but their authors: without the rules, the listing is not an ordinary one.
6. A host can read every proposal it hosts, and it alone knows which proposals it holds. A
   mechanism result is the host's word. A party can check that it is consistent and that its
   own proposal is in it, and can prove with its receipt that the proposal was recorded. It
   cannot check that nothing was left out or added.

No mechanism is part of this specification. `spec/example-profiles/first-recorded/0.1` is an
example that uses every point named above. An auction with sealed bids, open bidding, a second
price, several units, scoring on several attributes, batch matching or the split of a reward
among several parties is each a profile of its own: a listing that names one a node does not
offer is refused by that node, which is how a mechanism nobody implements is deferred in the
open.

## 11. Receipts and errors

A node answers every message with a receipt (`spec/schemas/receipt.schema.json`) signed with
its key: `node`, `message_id`, `message_hash`, `message_type`, `from`, `received_at`, and

- `status: "recorded"` with `principal`, `result` (identifiers and hashes the message
  produced), `seq` and `prev`; or
- `status: "rejected"` with `error: { code, message, details? }`.

The members of `result`:

| Message | `result` |
|---|---|
| `participant.register` | `participant`, `registered` |
| `listing.publish` | `listing_id`, `revision`, `listing_hash` |
| `listing.withdraw` | `listing_id`, `status` |
| `blob.put` | `hash`, `size`, `stored` |
| `access.request` | `listing_id`, `requested` |
| `access.grant`, `access.revoke` | `listing_id`, `grantee`, `granted` |
| `proposal.submit` | `thread_id`, `proposal_hash`, `seq`, `terms_hash`; for an amendment also `contract_id` |
| `proposal.withdraw`, `proposal.decline` | `thread_id`, `proposal_hash`, `status` |
| `proposal.accept` | `contract_id`, `thread_id`, `terms_hash`, `revision`; for a new contract also `status`, `listing_status`, and `checks` if a rule of the listing recorded any (§10.7) |
| `contract.cancel` | `contract_id`, `status` |
| `contract.notice` | `contract_id`, `notice_hash`, `number` |
| `delivery.submit` | `contract_id`, `obligation`, `delivery_hash`, `state`, `attempt` |
| `delivery.accept`, `delivery.lapse` | `contract_id`, `obligation`, `delivery_hash`, `state`, `contract_status`; for a lapse also `accepted_by` |
| `delivery.reject` | `contract_id`, `obligation`, `delivery_hash`, `state` |
| `settlement.instruct` | `contract_id`, `obligation`, `state`, `rail`, `attempt` |
| `mandate.revoke` | `mandate_id`, `revoked` |
| `inquiry.send` | `inquiry_hash`, `conversation` |

If a profile rule recorded checks for a proposal (§10.3), `result` has them as `checks`: they
are part of what the host signed.

`seq` is the position of the message in the node's record and `prev` commits to everything
recorded before it. They are opaque to clients; kept receipts make it possible to show later
that a node's history was rewritten (§15).

A sender MUST verify that the receipt is signed by the node named in `aud` and that
`message_hash` equals its own content hash of the envelope, for a rejection as for a recorded
message: an old answer to another message proves nothing. The one receipt not signed by `aud`
is a relay's own refusal (§14.4): it counts only if it is a rejection, signed by the node the
sender posted to. A relay can never say `recorded` for the host.

| Code | HTTP | Meaning |
|---|---|---|
| `invalid_json` | 400 | Request body is not JSON. |
| `schema_invalid` | 422 | Envelope, body, private section or profile data does not match its schema. |
| `unsupported_version` | 400 | |
| `unsupported_type` | 400 | Unknown type, or a query sent to the message endpoint. |
| `unsupported_critical_profile` | 422 | |
| `unsupported_rail` | 422 | |
| `unsupported_payout` | 422 | The rail cannot charge the currency of the terms, or cannot pay a party out where and in what the terms say; or the terms do not say it and the rail needs it (§9.6). |
| `commitment_mismatch` | 422 | Private section and commitment do not belong together. |
| `blob_mismatch` | 422 | Document bytes do not match hash or size. |
| `too_large` | 413 | |
| `bad_signature` | 401 | |
| `wrong_audience` | 421 | Addressed to another node, and this node will not relay it. |
| `message_expired`, `clock_skew`, `ttl_too_long` | 400 | |
| `id_reuse_conflict` | 409 | |
| `mandate_required`, `mandate_invalid`, `mandate_expired`, `mandate_revoked` | 403 | |
| `scope_missing`, `constraint_violation`, `budget_exceeded`, `principal_required` | 403 | |
| `forbidden` | 403 | Not entitled; also given for things that do not exist where existence itself is private. |
| `registration_required` | 403 | |
| `conflict_of_interest` | 403 | |
| `not_found` | 404 | |
| `invalid_state` | 409 | |
| `listing_closed`, `listing_expired`, `listing_revision_mismatch`, `revision_conflict` | 409 | |
| `sequence_conflict`, `proposal_stale`, `proposal_mismatch`, `proposal_expired`, `proposal_not_live`, `already_accepted`, `insufficient_units` | 409 | |
| `terms_invalid`, `subject_mismatch`, `amount_mismatch` | 422 | |
| `unknown_route` | 404 | A relay knows no way to the addressed node. |
| `relay_unavailable` | 502 | The addressed node could not be reached for something that cannot be queued. |
| `limit_exceeded` | 429 | A limit of the host on what one sender may add to one record is reached (notices per contract, proposals per chain, unanswered inquiries). |
| `internal_error` | 500 | |

## 12. Schemas

The schemas are JSON Schema 2020-12 and use only these keywords: `type`, `enum`, `const`,
`properties`, `required`, `additionalProperties`, `propertyNames`, `items`, `minItems`,
`maxItems`, `uniqueItems`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`,
`allOf`, `anyOf`, `oneOf`, `$ref`, `$defs`, plus the annotations `$schema`, `$id`, `title`,
`description`. `format` is not used; formats are expressed with `pattern`. Profile schemas
intended for general use SHOULD stay within the same subset.

A `pattern` is a regular expression as in ECMA-262, the dialect JSON Schema names. Every
pattern in these schemas is anchored, and `^` and `$` match only at the very start and the
very end of the string. In several regular expression engines `$` also matches before a line
feed that ends the string (Python's `re`, Perl-compatible engines by default). An
implementation built on such an engine MUST use its absolute end anchor instead; otherwise it
accepts values that other implementations refuse, such as an identifier or a currency code
followed by a line feed. The schema corpus contains such documents. Schema identifiers are
`https://openmarketplaceprotocol.org/schemas/0.1/<name>.schema.json` and references are always absolute. The identifiers are
names: an implementation resolves them from its own copy and MUST NOT fetch them.

## 13. HTTP binding

Base path `/ompp/v0`. JSON bodies, UTF-8. No cookies, sessions or bearer tokens: the envelope
signature is the authentication. Nodes SHOULD be served over TLS; the reference
implementation serves plain HTTP for local use.

| Method and path | Purpose |
|---|---|
| `GET /.well-known/ompp` | Signed node descriptor (§14.1). |
| `GET /ompp/v0/listings` | Public search (§13.4). |
| `GET /ompp/v0/listings/{listing_id}` | One listing hosted here. |
| `GET /ompp/v0/feed?after=&limit=` | Change feed of this node's own listings (§14.2). |
| `POST /ompp/v0/messages` | Submit a message. |
| `POST /ompp/v0/query` | Authenticated read. |
| `GET /ompp/v0/schemas`, `GET /ompp/v0/schemas/{file}`, `GET /ompp/v0/openapi.json` | The schemas and API description the node runs with. |

### 13.1 `POST /ompp/v0/messages`

Request: `{ "envelope": <message>, "sidecar"?: { "private"?: <object>, "content_b64"?: <string> } }`.
The sidecar carries what must stay out of the signed public message and is bound to it by a
hash inside the envelope (§7.3, §7.5).

Answer: `{ "receipt": <receipt>, "duplicate"?: true, "relay"?: <relay status> }` with the
HTTP status of §11 (200 for recorded). Unparseable JSON is answered with
`{ "error": { "code": "invalid_json", ... } }` and no receipt.

### 13.2 `POST /ompp/v0/query`

Request: `{ "envelope": <message of type query> }` with body `{ "q": <name>, "params"?: {...} }`.
Checks 1–7, 9 and 10 of §5.2 apply; scope `read`. Queries change nothing, are not recorded and
have no idempotency. Answer: `{ "result": {...} }` or `{ "error": {...} }`. The answer is not
signed as a whole; the objects inside it (messages, receipts, settlement records) are
individually signed and SHOULD be verified by the reader. Because a captured query could be
replayed until it expires, queries SHOULD have short lifetimes.

### 13.3 Queries

| `q` | `params` | Who | Result |
|---|---|---|---|
| `whoami` | — | anyone | Principal, signer, whether a mandate was used, whether registered. |
| `inquiries.list` | `with?` | the two parties | Conversations of inquiries (§7.8). |
| `listings.mine` | — | owner | Own listings with private section, grants and access requests. |
| `listings.addressed` | — | anyone | `items`: the addressed listings (§7.7) the principal holds a grant for, in the form of §13.4. |
| `listing.private` | `listing_id` | owner, grantees | `private_commitment`, `private`, and `record`: the listing status record with the owner-signed listing. |
| `access.list` | `listing_id` | owner | Grants and open requests. |
| `threads.list` | `listing_id?` | parties | Summaries of own threads. `listing_status` says whether a live proposal can still become a contract. |
| `thread.get` | `thread_id` | parties | The thread's proposals for new contracts with their messages, status, checks and derived totals. Amendment proposals are in the contract record. |
| `contracts.list` | — | parties | Summaries of own contracts: `contract_id`, `status`, `revision`, `totals`, the state of each obligation that is not void, `notices` (a number), `open_amendment`. `totals` are those of the terms; under a cancelled contract nothing is owed. |
| `contract.get` | `contract_id` | parties | The contract record (§9.2). |
| `events.list` | `after?`, `limit?` | anyone | Events addressed to the principal after a cursor. |
| `blob.get` | `hash` | §7.5 | Metadata and `content_b64`. |
| `relay.status` | `message_id` | sender | State of a message this node relayed (§14.4). |
| `mandate.usage` | `mandate_id?` | agent or principal | `committed_minor`: amount committed under a mandate at this node. |
| `peers.list` | — | registered participants | `items`: `did`, `url`, `name` of the nodes this one exchanges listings with. |
| `mechanism.result` | `listing_id` | owner and parties with a thread on the listing | `record`: the mechanism result (§10.7). |

Whatever a principal is not entitled to see is answered with `forbidden`, including things
that do not exist, so that identifiers cannot be probed. Two queries are about the asker's own
affairs and differ: `relay.status` answers `not_found` for a message this node has not relayed
for the sender, `peers.list` `registration_required`.

Members a client needs. A node can add others; a client ignores what it does not know.

| Result | Members |
|---|---|
| `whoami` | `node`, `principal`, `signer`, `via_mandate`, `mandate_id`, `registered`, `display_name` |
| `listings.mine` | `items[]`: the members of a listing status record at the top level (not under `record`), and `private`, `grants[]` (`grantee`, `at`), `access_requests[]` (`from`, `note`, `at`) |
| `inquiries.list` | `items[]`: `conversation`, `with`, `messages[]` (`hash`, `at`, `sender`, `envelope`) |
| `access.list` | `listing_id`, `grants[]`, `requests[]`, as above |
| `threads.list` | `items[]`: `thread_id`, `listing_id`, `listing_title`, `listing_status`, `owner`, `counterparty`, `proposals` (a number), `contracts[]`, `latest` (`proposal_hash`, `seq`, `author`, `status`, `terms_hash`, `totals`, `valid_until`); `sealed_until` while a rule keeps `latest` from the asker (§10.7) |
| `thread.get` | `thread_id`, `listing_id`, `listing_hash`, `listing_title`, `listing_status`, `side`, `owner`, `counterparty`, `contracts[]`, `proposals[]` with the members of `amendments[]` in §9.2 |
| `contracts.list` | `items[]`: `contract_id`, `listing_id`, `thread_id`, `title`, `provider`, `customer`, `status`, `revision`, `terms_hash`, `totals`, `obligations[]` (`id`, `kind`, `debtor`, `state`, `what`, `amount_minor`, `up_to_minor`), `notices`, `open_amendment` |
| `events.list` | `items[]`, `next` (the cursor for the next call), `head`. An event: `seq`, `at`, `type`, `actor`, `signer`, `via_mandate`, `message_id`, and `listing_id`, `thread_id`, `contract_id` as far as they apply |
| `blob.get` | `hash`, `size`, `media_type`, `title`, `content_b64` |
| `mandate.usage` | `mandate_id`, `committed_minor`, `limits`, `revoked` |

`limit` of `events.list` is a target: one message can cause two events with the same `seq`,
and a page MUST NOT end between them, because the cursor is `seq`. A proposal's status is one
of `live`, `superseded`, `withdrawn`, `declined`, `accepted`.

Notification in v0.1 is by polling `events.list`: each event names its type, the listing,
thread and contract concerned, the acting principal, the signing key and whether a mandate was
used. Push delivery is outside v0.1. The types:

| Type | When | Told to |
|---|---|---|
| `listing.published`, `listing.withdrawn`, `listing.closed` | Published or revised; withdrawn; all units contracted | the owner; for the last two also the counterparties of its threads, except the one whose contract closed it. `listing.closed` names the host as actor, so that it does not tell the others who got the contract |
| `access.requested`, `access.granted`, `access.revoked` | §7.5; on an addressed listing a grant is the invitation | owner and the party concerned |
| `inquiry.sent` | §7.8 | the two parties |
| `proposal.submitted`, `proposal.countered` | First, or a later, proposal in a thread | the two parties |
| `proposal.withdrawn`, `proposal.declined` | Also for an amendment proposal, then with `contract_id` | the two parties |
| `contract.formed`, `contract.cancelled` | §9.1, §9.7 | the two parties |
| `amendment.proposed`, `contract.amended` | §9.8 | the two parties |
| `contract.notice` | §9.9 | the two parties |
| `delivery.submitted`, `delivery.accepted`, `delivery.rejected`, `delivery.lapsed` | §9.4, §9.5 | the two parties |
| `settlement.instructed`, `settlement.settled`, `settlement.failed` | §9.6 | the two parties |

### 13.4 Public listing endpoints

These show public listings only (§7.7).

`GET /ompp/v0/listings` accepts `scope` (`network` default, or `local`), `q`, `side`,
`category`, `status` (`open` default, or `closed`, `withdrawn`, `expired`, `any`), `country`,
`owner`, `host`, `profile`, `min_price`, `max_price`, `limit`. Each item is
`{ host: { did, url, name }, origin: "local" | "peer", summary, record }` where `record` is a
**listing status record** (`spec/schemas/listing-status.schema.json`) signed by the host:
listing id and hash, revision, owner, status, units available, link check results, and
`envelope`, the owner's signed `listing.publish` message. `summary` is a flat convenience
view computed from the record and has no authority: no signature covers it, so a client
derives what it acts on from the record.

A consumer SHOULD verify every record: host signature; owner signature (and mandate, if the
listing was published by an agent); `envelope.aud` equals the host; the listing hash equals
the content hash of the envelope.

## 14. Federation

### 14.1 Node descriptor

`GET /.well-known/ompp` returns an object of kind `node` (`spec/schemas/node.schema.json`)
signed by the node key: DID, name, URL, versions, endpoints, supported profiles, rails, what
the rails can do (`rail_capabilities`, §9.6) and policies (`registration`, `relay`, `max_ttl_seconds`, `max_blob_bytes`,
`max_proposal_validity_seconds`, `max_notices_per_contract`, `max_proposals_per_chain`,
`max_unanswered_inquiries`).

The descriptor proves that whoever answers at that URL controls that key. It does not prove
that the URL belongs to who you think it does: that binding rests on TLS and on **pinning**.
A descriptor is public, so a copy of it can be served from anywhere. Whoever fetches one MUST
refuse it if its `url` is not the address it was fetched from, and MUST NOT follow a redirect
to it or in any other request to a node: otherwise whoever answers chooses where the next
message goes.

An operator adding a peer SHOULD configure its DID; if only a URL is configured the DID seen
at first contact is pinned. A node MUST refuse a peer that presents a different key than the
pinned one, relays only to peers configured now, and does not start if the keys it pinned
earlier cannot be read.

### 14.2 Feed and index

`GET /ompp/v0/feed?after=<cursor>&limit=<n>` returns `{ node, items, next, head }`: the
listing status records of the node's **own** listings whose record changed after `after`, in
order, and the cursor to continue from. A node does not re-export what it indexed from others.

An indexing node MUST verify each record before showing it: it matches the schema; `node` is
the pinned peer and its signature verifies; the embedded message is a `listing.publish`,
addressed to that peer, validly signed by its sender (and mandate, which has to cover
publishing at that node at that time); `owner` is that message's
principal; the listing hash and listing id belong to that message; the revision matches; the
listing is not addressed (§7.7).
Records that fail MUST be dropped. An index can therefore omit or delay listings and can
serve stale status, but it cannot invent a listing, alter one, or attach someone's listing to
another host. Status in an index is a hint; the host's answer at acceptance is what counts.

Any node can be only an index: it has peers and no listings of its own.

### 14.3 Talking to a host

A participant needs no account at a host. It may post messages and queries to the host
directly. Registration at a node is needed only to publish there and to use it as relay.

### 14.4 Relay

A node receiving a message whose `aud` is another node MAY relay it:

1. It MUST perform checks 1–6 of §5.2 and the time check, and MUST NOT alter the envelope or
   sidecar.
2. It relays only for principals registered with it, and only if it knows a pinned route to
   `aud`. Otherwise: `wrong_audience` or `unknown_route`, as a receipt signed by the relay
   itself and marked `relay.status: "refused"`.
3. If the host answers with a receipt that is signed by `aud` and cites this message's
   content hash, the relay returns that receipt unchanged with
   `relay: { status: "delivered", via: <relay DID> }` and the host's HTTP status. A rejection
   by the host is final and is passed on like any receipt. It does so also if it cannot note
   the delivery for itself.
4. If the host cannot be reached, the relay stores the message durably and answers HTTP 202
   with `relay: { status: "queued" }` and **no receipt**. It retries until `expires_at`, then
   marks it `expired`. The sender learns the outcome with `relay.status` or by sending the
   identical envelope again.
5. Documents (`blob.put`) and queries are passed through but never queued; if the host is
   unreachable the answer is `relay_unavailable`.

The sender MUST verify the receipt against `aud`, not against the relay. A relay can
therefore delay or drop a message but cannot forge the host's answer, alter the message, or
act for its participant. A relay sees what it forwards, including sidecars; a participant who
does not want that posts to the host directly.

## 15. Durability

A node MUST record a message durably before answering with a `recorded` receipt, MUST come
back from a crash with exactly the recorded messages applied, and MUST then still return the
stored receipt for each of them. The outcome of every rule in this document depends only on
the recorded messages, their order and the time each was received; a node SHOULD be able to
rebuild its state from that record alone. How it stores the record is its own business.

Time does not run backwards for a node: it judges by the later of its clock and the time of its
last recorded entry. Otherwise a clock set back would revive proposals that had expired. A
reading of a wrong clock with which nothing was recorded has no such effect. If something was
recorded while the clock was far ahead, the node is bound to that time: operators watch their
clocks.

A message that cannot be written completely, for example on a full disk, gets no receipt, and a
stored document is on disk before the message that stores it is recorded. If a node cannot
restore its record to the last complete entry, or cannot apply what it recorded, it records
nothing more until it has been restarted. Only one process may write one record.

What a node offers can change between two starts: profiles, rails, limits. Such a change MUST
NOT alter the outcome of what was recorded before, nor keep the node from starting. A payment
that is `settling` on a rail the node no longer has stays so until the rail is back.

The reference node keeps one append-only file in which every entry contains the hash of the
previous one, refuses to start if the chain or any signature in it does not verify, and
commits to the chain in every receipt (`seq`, `prev`). This makes local tampering evident and
gives parties who keep their receipts the means to contradict a rewritten history. It is not
a public transparency log.

## 16. Security and privacy considerations

- **What a signature proves.** That the holder of a key sent exactly these bytes. Not who
  that holder is in the world, and not that they are licensed, solvent or honest. Binding
  keys to legal identity and credentials is left to extensions (§17).
- **The host is trusted with confidentiality, not with integrity.** It can read proposals,
  private sections and documents it hosts; it cannot forge a proposal, an acceptance, a
  delivery or a listing, and it cannot change terms without breaking a signature. There is no
  end-to-end encryption in v0.1.
- **The host is trusted with ordering and availability.** It could refuse or delay a message,
  or prefer one bidder's acceptance. Receipts make refusal visible to the sender; they do not
  prevent it. Choosing the host is choosing this trust.
- **Agents.** A mandate bounds what a stolen or misbehaving agent key can do: scopes, money
  per contract and in total (per node), categories, nodes, time. Principals SHOULD issue
  narrow, short mandates and keep principal-only acts for themselves.
- **Replay.** Prevented for messages by (`from`, `id`) and the signed audience. Queries can
  be replayed within their lifetime by whoever captures them; use TLS and short lifetimes.
- **Private commitments.** The salt prevents guessing the private section from its hash.
  Document hashes appear only in the private section and in contract terms, never in the
  public listing.
- **Addressed listings** (§7.7) are hidden from everybody but the host, the owner and those
  invited. They are not encrypted, and an invited party can pass on what it reads: the listing
  is signed by its owner, so a leaked copy proves itself.
- **Abuse.** v0.1 has no rate limiting, spam control, moderation, reputation or dispute
  handling. A public node needs all of them. Registration policy and the relay rule are the
  only gates.
- **Clocks.** Expiry is judged by the host's clock. Parties SHOULD leave margins.

## 17. Versioning and extension boundaries

The version string names the wire format. A node lists the versions it speaks in its
descriptor and rejects others. Within a version, the extension points are: profiles (§10),
link relations (§7.4), settlement rails (§9.6), and members of the private section. New
message types, identity methods and changes to the envelope need a new version.

Deliberately outside v0.1, with the place where each would attach:

| Topic | Boundary |
|---|---|
| **Allocation mechanisms** | §10.7 defines the place; every mechanism is a profile, published apart from this specification. Not defined by the core, and to be written as profiles: sealed bids, open ascending bidding, second-price rules, a reserve kept secret, awards of several units, bids on several attributes or packages, batch matching. Each would be a mechanism profile of its own. **Sealing bids from the host** needs commitments or encryption. **Forcing an award** is not possible while a contract needs the owner's signature at the time of the award. |
| **Projects and multi-party work** | v0.1 composes work from two-party contracts and links. A mechanism profile (§10.7) can tie several such contracts to one amount. A project object, budgets that roll up across linked contracts in general, awards that hold only together, and contracts with more than two parties are not defined. |
| **Cross-node verification** of links, review sources and mandate totals | Needs a portable, self-verifying contract excerpt that one host can show another. The contract record (§9.2) is already verifiable offline; the exchange is not specified. |
| **What obligations do not express** | Obligations cover instalments, prepayment, retention, deposits, billing by effort against a ceiling, change orders and agreed endings. Not expressible in v0.1: contracts **without a fixed end** (rent, subscriptions): a fixed term can be prolonged by amendment, up to 200 obligations over the life of a contract; obligations that exist only **if something happens** (penalties, interest, options); amounts that follow a **formula** (indexation); **partial** performance of one obligation (use several). |
| **Alternative offers** | A chain has one live proposal (§8.1): a second offer by the same bidder replaces the first. Variants to choose from need one listing per variant, or one contract with the choice made by amendment. |
| **Framework agreements, call-offs** | A listing price binds nobody, a proposal is accepted once, and units cannot rise. A price for the year with monthly orders is a contract with one delivery and one payment per order, or not expressible. |
| **Deductions and discounts** | A payment is made in full or not at all (§9.6). Withholding part of it, or a discount for paying early, needs an amendment both sign. What may be kept back is best a payment of its own from the start. |
| **Passing on a contract** | The parties of a contract are two keys for its whole life. Sale of a business, a new legal form or a lost key cannot be carried over: end the contract by agreement and link a new one (§7.4). |
| **Deciding disputes and one-sided endings** | Core records notices and agreed outcomes (§9.8, §9.9). It does not decide who is right, and nothing ends by one party's declaration once something has been accepted or paid: termination for cause, withdrawal rights and the like are declared by notice, and their consequences are agreed by amendment or settled outside the protocol. A third party whose signed decision a host would apply (an arbitrator, an escrow agent) is not defined. |
| **Deadlines that act** | No state changes because time passes. A date only makes a message admissible (an acceptance before `valid_until`, a cancellation before `until`, a lapse after `review_days`). Automatic lapse, default or expiry of obligations is not defined. |
| **Trust in who a key belongs to** | Profiles of kind `trust` (§10.5): statements by issuers such as chambers or registers, signed by the issuer. v0.1 carries only self-asserted claims. |
| **Public-law evidence** (permits, approvals, inspection records) | An authority is not a provider or a customer, and what it issues is none of the acknowledgements of §1.1. A profile could let a delivery or listing cite such a record by hash together with the issuer's own signature. Only the issuer's key could ever count; a participant, agent or node MUST NOT produce or imitate one. Not defined in v0.1. |
| **Real settlement rails, escrow, tax, invoices** | Rail adapters (§9.6). The two rails of v0.1 move nothing; no adapter for a real provider exists, and which countries, currencies and recipients a provider serves is that provider's contract with the operator. Not defined: where the payer's money comes from, a rate agreed before the payment, payouts split by the rail, an escrow (a rail that holds what one obligation pays until another is accepted). |
| **Reputation, moderation** | Not defined. |
| **End-to-end encryption, push notification, key rotation** | Not defined. |
| **Other transports** (MCP, A2A, message queues) | The envelope is transport-independent. A carrying protocol's own notion of success is never an OMPP acknowledgement (§1.1). |

## 18. Conformance

An implementation may claim one or more roles:

| Role | Must implement |
|---|---|
| **Client** | §2–§6 as sender; verification of receipts (§11), listing records (§13.4) and contracts (§9.2). |
| **Host node** | Everything in §2–§13 and §15 as receiver; §14.1–§14.2 as publisher. |
| **Relay** | §14.4. |
| **Index** | §14.2 as consumer. |

Means of checking, all in this repository:

- `spec/test-vectors/vectors.json`: canonical forms, hashes, keys, signed objects and derived
  identifiers. An implementation MUST reproduce every one, including identical signatures
  (Ed25519 is deterministic).
- `spec/test-vectors/schema-corpus.json`: documents with their expected verdict per schema.
- `spec/test-vectors/vectors.json` also holds `allocation` and `conversion`: splits of an
  amount by weights, for profiles that split one, and conversions at a rate of two integers (§9.6),
  with the results every implementation MUST get.
- `cases.json` in every profile directory, wherever the profile is published, and in
  `spec/example-profiles/` for the examples: scenarios of messages with the outcome a
  conforming host must give, in a small declarative format (`conformance/README.md`). They
  are data, not code, and each declared rule has at least one case. A node that offers a
  profile MUST pass all of that profile's cases.
- `conformance/cases/*.json`: the same for the rules of core. Every host node MUST pass them,
  whatever profiles it offers.
- `conformance/wire_client.py`: a client written from this document alone, in another
  language, with no code shared with the reference node. Run against any two nodes that peer
  with each other and offer the example profile `stated/0.1`, it exercises §2–§14 from the
  outside. It also contains a runner for the
  case files, independent of the one in the reference node's tests.

No certification exists and none is implied by passing these.

## Appendix A. Derived identifiers

| Identifier | Derivation |
|---|---|
| Listing hash | Content hash of the latest `listing.publish` message |
| `listing_id` | `lst_` + hex digits 1–24 of the content hash of the first `listing.publish` message |
| `thread_id` | `thr_` + hex digits 1–24 of SHA-256(`<listing_id>` + `\|` + `<counterparty DID>`) |
| Proposal hash | Content hash of the `proposal.submit` message |
| Terms hash | Hash of the `terms` value |
| `contract_id` | `ctr_` + hex digits 1–24 of the content hash of the `proposal.accept` message |
| Delivery hash | Content hash of the `delivery.submit` message |
| Mandate id | Content hash of the mandate |

## Appendix B. One exchange, end to end

1. Customer → node A: `participant.register`, `listing.publish` (side `request`, private
   commitment; private section alongside). Receipt: `listing_id`, `listing_hash`.
2. Node B reads A's feed, verifies the record, indexes it.
3. Provider, registered at B, finds the listing on B. → B (addressed to A):
   `access.request`. Customer → A: `access.grant`. Provider reads the private section and
   documents through B and checks them against commitment and hashes.
4. Provider → B (addressed to A): `proposal.submit` with `seq: 1`, `supersedes: null` and
   terms with two obligations: a delivery, and a payment `after` it. B relays; the answer is
   A's receipt.
5. Customer's agent → A: `proposal.submit` with `seq: 2`, `supersedes: <hash of 1>` (a
   counter-offer), within its mandate's limits.
6. Provider → B (addressed to A): `proposal.accept` citing the hash of proposal 2 and its
   terms hash. A forms the contract; the delivery is `open`, the payment `pending`.
7. Provider: `delivery.submit` naming the delivery obligation. Customer: `delivery.accept`
   citing the delivery hash; the payment becomes `open`. Customer: `settlement.instruct`
   naming the payment. A records the rail's report; the contract is `complete`.
8. Later the parties agree a refund: an amendment proposal adds a payment owed by the
   provider; its acceptance makes revision 2 and the contract `active` again.

An exchange of this kind, from the request to an agreed amendment, is in the test vectors with
all hashes and signatures.
