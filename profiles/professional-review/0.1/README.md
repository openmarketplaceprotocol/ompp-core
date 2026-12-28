# Profile professional-review/0.1

**Identifier:** `https://openmarketplaceprotocol.org/profiles/professional-review/0.1` · **Kind:** domain · **Rules:** R1–R7 · **Status:** draft

For work in which a named professional examines exact revisions of documents and states a
result about them. A node may offer this profile only if it implements all seven rules.

## Listing

`review_kind` (required), `subject_title`, `subject_revision`, `jurisdiction`.

## Terms

| Member | Meaning |
|---|---|
| `subject.title`, `subject.revision` | What is reviewed |
| `subject.documents` | Non-empty list of `{ hash, title }`. The hashes define the subject exactly |
| `subject.source` | Optional `{ host, contract_id, delivery_hash }`: the contract and delivery the documents come from |
| `statement_obligation` | The id of the obligation that is the review statement: a delivery owed by the provider (R6) |
| `review_scope`, `excluded` | What is and is not examined |
| `responsibility` | The provider's own words on what they answer for |
| `credential_claim` | The shared shape from the core schemas; `verification` can only be `self-asserted` |

All but `subject.source` and `excluded` are required. What the provider delivers and what the
customer pays is said by the obligations of the terms (specification §8.5), as in every
contract. This profile adds one thing to them: it names the obligation that is the statement.

```json
"obligations": [
  { "id": "report", "kind": "deliver", "debtor": "provider", "what": "Interim report: questions and first findings" },
  { "id": "statement", "kind": "deliver", "debtor": "provider", "what": "Signed review statement on the concept, revision A", "review_days": 14 },
  { "id": "fee", "kind": "pay", "debtor": "customer", "amount_minor": 80000, "after": ["statement"] }
],
"cancellation": { "by": "either" },
"profiles": { "https://openmarketplaceprotocol.org/profiles/professional-review/0.1": {
  "subject": {
    "title": "Concept", "revision": "A",
    "documents": [{ "hash": "sha256:60dbe1e66e4c1c7e971b57a6f1cea08580c649a9d0c63b0121106be5ef11a4b0", "title": "Concept rev A" }]
  },
  "statement_obligation": "statement",
  "review_scope": ["Plausibility of the concept"],
  "responsibility": "Covers exactly the listed document hash.",
  "credential_claim": { "title": "Engineer (synthetic persona)", "verification": "self-asserted" }
} },
"critical": ["https://openmarketplaceprotocol.org/profiles/professional-review/0.1"]
```

## Delivery

`attestation`: `subject_documents` (hashes), `result` (`no-objections`, `objections`,
`not-reviewable`), `statement`, optional `conditions`.

Only the delivery for the statement obligation carries this part, and it must carry it (R7):

```json
{
  "contract_id": "ctr_1ab39b55ec4e855558ec0246", "obligation": "statement",
  "evidence": [{ "kind": "attestation", "title": "Review statement, revision A" }],
  "profiles": { "https://openmarketplaceprotocol.org/profiles/professional-review/0.1": { "attestation": {
    "subject_documents": ["sha256:60dbe1e66e4c1c7e971b57a6f1cea08580c649a9d0c63b0121106be5ef11a4b0"],
    "result": "no-objections",
    "statement": "SYNTHETIC statement. Not a real review."
  } } }
}
```

Every other delivery under the contract, such as the interim report above, a handover of
documents or a statement of account, is an ordinary delivery: it carries no attestation, and
an agent with the scope `delivery:submit` can send it.

## Rules

Rules R1–R3 and R6 apply to `proposal.submit`. R1–R3 apply when `subject.source` is present
and `source.host` is the processing node; they apply to amendment proposals as well. R6
applies to proposals for a new contract.

| Rule | Requirement | Refused with |
|---|---|---|
| **R1 consent** | The review's customer is a party to the source contract. A contract that does not exist gets the same answer | `forbidden` |
| **R2 subject** | The source contract has a delivery with `delivery_hash`, on any of its obligations, and every subject document is among that delivery's evidence | `subject_mismatch` |
| **R3 independence** | The review's provider is not the party that made the source delivery | `conflict_of_interest` |
| **R6 statement obligation** | `statement_obligation` is the id of an obligation of the terms, of kind `deliver`, whose debtor is the provider | `terms_invalid` |

R3 always records the check `independence` on the proposal and on the contract revision it
becomes: `verified` when R1–R3 held; `unverified-remote` when the source is on another host,
which this host cannot check; `not-claimed` when no source is named. A reader MUST NOT treat
anything but `verified` as verified.

Rules R4, R5 and R7 apply to `delivery.submit` on a contract whose terms use this profile.

| Rule | Requirement | Refused with |
|---|---|---|
| **R7 where the statement is** | A delivery for the statement obligation carries the delivery part with the attestation. A delivery for any other obligation carries none | `schema_invalid` |
| **R4 own key** | The delivery for the statement obligation is signed by the provider's own key. Sent under a mandate it is refused, whatever scopes the mandate has | `principal_required` |
| **R5 exact subject** | In that delivery, the set of `attestation.subject_documents` equals the set of subject document hashes in the contract. Order is irrelevant | `subject_mismatch` |

The profiles of a contract and their data cannot be changed by an amendment (specification
§9.8): the subject, the scope and the obligation that is the statement stay what the contract
said when it was formed. An amendment can add or remove ordinary deliveries and payments
around it.

## What a statement is and is not

A statement that passes R4 and R5 is provably the provider's, about provably these bytes. A
changed document has another hash and is not covered. The statement is not a stamp, seal or
certificate under any professional regulation. The profile gives no assurance that the
provider holds any licence: `credential_claim` is the provider's own assertion, and nobody
verifies it. No node, agent or user interface may generate such a statement, and none may
describe a contract as "reviewed" on any other basis than this signed message.

That the customer accepts the delivery (`delivery.accept`), or that it counts as accepted
because an agreed review period lapsed (`delivery.lapse`, specification §9.5), says nothing
about whether the review is professionally correct. Neither does the settlement of the fee.
Nothing in this profile claims that a review meets the requirements of any law.
