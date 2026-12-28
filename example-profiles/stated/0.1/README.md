# Example profile stated/0.1

**Identifier:** `https://openmarketplaceprotocol.org/example-profiles/stated/0.1` · **Kind:** domain · **Rules:** R1–R3 · **Status:** example

An **example**, invented to show what a profile with rules is and to test that a node applies
one: one delivery of a contract carries a statement about named documents. It is no review, no
certificate and no statement of any profession. A node offers it only if it is told to and is
handed the code of all three rules (`../../rules.js`).

## Terms

| Member | Meaning |
|---|---|
| `statement_obligation` (required) | The id of the obligation whose delivery is the statement |
| `documents` (required) | 1 to 20 documents the statement is about, each `{ title, hash }` |

```json
"obligations": [
  { "id": "statement", "kind": "deliver", "debtor": "provider", "what": "The statement about the document" },
  { "id": "fee", "kind": "pay", "debtor": "customer", "amount_minor": 5000, "after": ["statement"] }
],
"cancellation": { "by": "either" },
"profiles": {
  "https://openmarketplaceprotocol.org/example-profiles/stated/0.1": {
    "statement_obligation": "statement",
    "documents": [{ "title": "A made-up document", "hash": "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" }]
  }
},
"critical": ["https://openmarketplaceprotocol.org/example-profiles/stated/0.1"]
```

## Delivery

| Member | Meaning |
|---|---|
| `statement.documents` (required) | The hashes of the documents the statement is about |
| `statement.finding` (required) | `as-described` or `not-as-described` |
| `statement.note` | Up to 1000 characters |

```json
{
  "contract_id": "ctr_0123456789abcdef01234567",
  "obligation": "statement",
  "evidence": [{ "kind": "note", "title": "A made-up note" }],
  "profiles": {
    "https://openmarketplaceprotocol.org/example-profiles/stated/0.1": {
      "statement": { "documents": ["sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"], "finding": "as-described" }
    }
  }
}
```

## Rules

| Rule | What it asks | Refuses with |
|---|---|---|
| **R1 statement obligation** | On `proposal.submit` for a new contract, `statement_obligation` names a deliver obligation owed by the provider. The check `statement: named` is then recorded with the proposal | `terms_invalid` |
| **R2 where the statement is** | On `delivery.submit`, the delivery for the statement obligation carries the statement, and a delivery for any other obligation carries none | `schema_invalid` |
| **R3 exactly these documents** | On `delivery.submit`, the statement names exactly the documents the terms name | `subject_mismatch` |

R1 is about new contracts: an amendment proposal is not checked again, and records no check.
