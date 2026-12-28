# Conformance material

Three things let an implementer check an implementation against the specification without
reading the reference node's code.

| What | Where | Checks |
|---|---|---|
| Test vectors | `spec/test-vectors/vectors.json` | Canonical form, hashes, keys, signatures, derived identifiers |
| Schema corpus | `spec/test-vectors/schema-corpus.json` | Valid and invalid documents per schema |
| Case files | `conformance/cases/*.json` for core; `cases.json` in every profile directory, wherever the profile is published | Behaviour of a host: which messages it records and which it refuses, with which error, and what the contract record says afterwards |

| Case file | About | Covers |
|---|---|---|
| `conformance/cases/contracts.json` | Specification §8.5 and §9 | Obligations and their order, delivering and reviewing, acceptance by lapse, paying, cancellation, amendments, notices |
| `conformance/cases/addressed.json` | Specification §7.7 | Listings addressed to named parties: who sees them, what everybody else is told, withdrawing an invitation |
| `conformance/cases/inquiries.json` | Specification §7.8 | Questions that bind nobody: who can be asked, who can read them, what the host refuses |
| `conformance/cases/payout.json` | Specification §9.6 | Where and in what a party is paid out: what a rail refuses before anything binds, the provider's receipt with rate and fee. Skipped on a node without the mock provider rail |
| `conformance/cases/mandates.json` | Specification §6 | What an agent can and cannot do to a contract: scopes, lifetime of a proposal, spending limits, payment before delivery |
| `<name>/<version>/cases.json` of a profile | That profile, in its own package | Its vocabulary and every rule its manifest declares. Skipped on a node that does not offer it |
| `spec/example-profiles/<name>/0.1/cases.json` | The four example profiles of this repository | Specification §10: a vocabulary, rules on a proposal and on a delivery, a restricting profile (§10.4), a mechanism (§10.7). Skipped on a node that does not offer them |

`wire_client.py` in this directory is a client written from the specification (Python
standard library, its own Ed25519 and canonical JSON, no code shared with the reference
node). It checks the vectors, performs a complete cross-node exchange, then a second one with a
payout in another currency if node A offers the mock provider rail, and plays case files:

```bash
python3 conformance/wire_client.py --vectors spec/test-vectors/vectors.json
python3 conformance/wire_client.py --customer-node <URL A> --provider-node <URL B>
python3 conformance/wire_client.py --node <URL> --cases conformance/cases/*.json spec/example-profiles/*/*/cases.json
```

- `--vectors` reproduces every canonical form, hash, key and signature, recomputes every
  derived identifier from the signed objects (specification Appendix A), and checks that the
  signed objects belong to one exchange.
- `--customer-node` and `--provider-node` name two nodes that peer with each other; node A
  must offer the example profile `stated/0.1` (`spec/example-profiles`), under which the
  exchange runs. The client publishes a request on A, finds it
  on B, and takes a contract with two milestones and instalments from offer to completion: an
  acceptance by lapse, an amendment, a notice by an agent, a signed statement and three
  payments on the simulated rail. It then verifies the contract record as specification §9.2
  describes, without trusting the host. It prints one line per check and the number of
  checks; `--json <file>` writes the checks and the ledger of acknowledgements.
- `--cases` plays case files against one node, prints one line per case, and exits with
  status 1 if a case fails.

The reference node's own test suite has a second, independently written runner for the same
case files (`test/case-runner.js`). Both must agree: `test/profile-cases.test.js` plays every
case file with both, and holds a set of cases that must fail, for whoever writes a third.

All persons, documents and credentials in this material are synthetic, and no money moves:
the only rail is simulated. Passing it is no certification (specification §18).

## Case file format `ompp-cases/0.1`

A case file is JSON. It describes actors, a setup, and cases. A runner plays each case against
one node over the HTTP binding with **fresh keys for every case**, so cases never influence
each other, and compares each answer with what the file expects. A case file contains no code.

```json
{
  "format": "ompp-cases/0.1",
  "about": "<identifier of what is tested: a profile, or the specification>",
  "note": "<free text>",
  "requires": { "profiles": ["<profile the node must offer>"], "rails": ["<rail the node must offer>"] },
  "actors": { "owner": {}, "agent": { "agent_of": "owner", "scopes": ["read"], "limits": {} } },
  "define": { "<name>": "<any JSON value, may contain placeholders>" },
  "setup": [ "<step>", "..." ],
  "cases": [ { "id": "...", "rule": "R1", "title": "...", "steps": [ "<step>" ] } ]
}
```

- `requires` is optional. If the node's descriptor does not list every profile and every
  rail under `requires`, the file is skipped.
- An actor is a new key. An actor with `agent_of` acts under a mandate that the named actor
  signs for it, with the given `scopes` and optional `limits`. The mandate is valid from the
  start of the case (runners date it a few seconds earlier, to allow for clocks that differ)
  for **30 days**. Proposals in case files are therefore valid for less than 30 days, unless
  the case is about a proposal that outlives its mandate.
- `rule` says what the case is about: a rule of the profile (`R6`) or a section of the
  specification (`§9.7`). It is for readers and for tools that check coverage; runners ignore
  it. Every rule a profile manifest declares has at least one case that names it.
- For each case the runner plays `setup`, then the case's `steps`, and stops at the first
  step that does not go as the file says.

### Steps

| Step | Meaning |
|---|---|
| `{ "as": A, "send": T, "body": B, "sidecar"?: S, "expect"?: E, "save"?: {...}, "check"?: [...] }` | Actor A sends a message of type T. `expect` is `"recorded"` (default) or the error code of the expected rejection. `save` copies members of the receipt's `result` into variables: `{ "var": "member" }`. `check` compares values in the receipt's `result`. `save` and `check` need a recorded message |
| `{ "as": A, "query": Q, "params"?: P, "expect"?: E, "check"?: [...], "wait"?: true }` | Actor A sends query Q. `check` compares values in the result. With `wait`, the runner repeats the query, at least twice a second, until the outcome is the expected one and every check holds, and fails after 10 seconds: for what a host does by itself after it answered, such as recording the report of a rail (specification §9.6), and for what only time brings, such as the close of an auction |
| `{ "run": "<name>", "with"?: { "<var>": <value> } }` | Plays the list of steps defined under that name. `with` first sets variables, each value resolved in the order written; they stay set for the rest of the case |

The runner MUST verify the signature of the node descriptor, and that every receipt is signed
by the node and, for a recorded message, cites the hash of the envelope it sent.

### Checks

`check` is a list of `[path, value]`. A path is a list of member names and list indexes, read
from the result. One more kind of element is allowed in the path of a check: an object such as
`{ "id": "work" }` selects the first element of a list whose members have these values, so
that a case does not depend on the order in which a host lists things.

```json
"check": [ [["status"], "active"], [["obligations", { "id": "work" }, "state"], "accepted"] ]
```

A check holds if the value at the path exists and equals the expected value as JSON: `1` is
not `true`, `null` is a value and not an absence, and the members of an object may be in any
order. Placeholders are resolved in paths and in expected values.

### Placeholders

A string that consists of one placeholder is replaced by its value with its type; inside a
longer string a text or a number is inserted as text. Placeholders are also resolved in object
keys.

| Placeholder | Value |
|---|---|
| `${did:<actor>}` | DID of that actor's key |
| `${node}` | DID of the node under test |
| `${in:<n>d}`, `${in:<n>h}`, `${in:<n>s}` | A time n days, hours or seconds from the moment it is resolved; n is a whole number written in digits |
| `${sha256:<name>}`, `${size:<name>}`, `${b64:<name>}` | Hash, byte length and base64 of the UTF-8 text defined under that name |
| `${<name>}` | A variable (saved from a receipt, or set by `with`), otherwise the value defined under that name, resolved when used |

### Variations

`{ "$use": "<name>", "$set": [[path, value], ...], "$unset": [path, ...] }` takes the value of
that name (as `${<name>}` would), then applies every `$set` and then every `$unset`. `$set`
sets a member of an object, or replaces an existing element of a list; `$unset` removes a
member of an object. This is how a case states "the same terms, except …", and how an
amendment is written: the terms of the contract, with `amends` set and the obligations
changed.

A case that expects a refusal SHOULD differ in one thing from a message that another case
shows to be recorded, so that the refusal can only be for the reason the case names.
