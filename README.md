<img src="assets/icon.svg" width="64" height="64" alt="">

# Open Marketplace Protocol

An open, MIT-licensed protocol that lets independent marketplaces, people and software agents
publish offers and requests, negotiate, contract, deliver and settle with each other, with no
platform in the middle. Something like HTTP, for markets.

**Status: draft 0.1, a demonstration in code. Not hardened.** Every person,
firm, address, credential and document in this repository is synthetic, and no person's data
is here. Both settlement
rails are simulated, one of them a mock of a payment provider: no money can move. Nothing here is, produces or implies a professional
sign-off.

This repository is the core (`ompp-core`): the specification, its schemas and test vectors,
a reference node and a client. It holds **no profile** and knows none by name: the vocabulary
and rules of a sector, a jurisdiction or a mechanism are packages of their own, each with its
own version, and a node offers the ones its operator names. What is built on the protocol is
not part of it either: an adapter for agents, a console, a simulation of marketplaces, services.

| | |
|---|---|
| **Specification** (layer 1) | [spec/ompp-0.1.md](spec/ompp-0.1.md) · [schemas](spec/schemas/) · [OpenAPI](spec/openapi.json) · [test vectors](spec/test-vectors/) |
| **Profiles** (layer 2) | Not here. [docs/profile-interface.md](docs/profile-interface.md) says what a profile package consists of, what it may rely on in the core, and how a node is told of it. [spec/example-profiles/](spec/example-profiles/README.md) has four invented examples that show and test every part of it |
| **Reference node** | [src/node/](src/node/): server, relay and index in one process, zero dependencies |
| **Client SDK** | [src/sdk/client.js](src/sdk/client.js) |
| **Conformance** | [conformance/](conformance/): an independent client in Python (standard library only, no shared code) and the format of the case files |

## What it does

- **Offers and requests are the same thing.** A listing has a side; anyone answers it with a
  proposal containing complete terms; either side can counter; a contract exists only when
  the other side signs an acceptance of exactly those terms.
- **Contracts say who owes what, in which order.** Instalments, prepayment, retention, work billed
  by effort against a ceiling, goods and installation in one contract. A change order, a price
  reduction, a refund or an agreed ending is an amendment both sides sign; the record keeps
  every revision. A review period keeps silence from freezing a contract.
- **Open to all, or to a chosen party.** A request can be addressed to one architect or five
  bidders; nobody else sees it, and none learns who else was asked. A question that binds
  nobody can come first, also to a party on a marketplace yours does not know.
- **Identity is a key**, valid on every marketplace. No account at a central party.
- **Agents act under mandates**: signed by their principal, limited in scope, money per
  contract and in total, categories and time. Nodes enforce them. Some acts stay with the
  human.
- **Everything binding is signed by whoever it binds**, and a node's "recorded" is never an
  agreement ([acknowledgements that must not be confused](spec/ompp-0.1.md#11-acknowledgements-that-must-not-be-confused)).
- **Private project data never enters discovery.** The public listing carries a salted hash;
  the content is disclosed per party by grant.
- **Independent nodes.** Each has only its own state. Nodes read each other's signed feeds
  and relay their own participants' messages, queueing while the other side is down.
- **Work composes.** A planning contract, an independent review of its result, the execution
  and the purchase of materials are four contracts between different small parties, joined by
  links; what was delivered under one can be passed on to whoever is let in to the next.
- **A rule can decide an award, where the owner wants that.** A listing can follow a mechanism,
  a profile whose rules say which proposal can be accepted: an auction, the split of a bounty.
  The core has the points at which such rules can refuse, and no mechanism of its own; the
  award stays a signed acceptance.
- **Price and payout are two things.** A contract is in one currency. The terms can say in which
  country and asset each party is paid out, and a node says what its rail can do before anything
  binds. This is tried against a mock of a provider only.
- **Domains are profiles**, not core, and none is bundled. A profile can only narrow what
  core accepts; a jurisdiction profile can only restrict a domain profile; a node offers a
  vocabulary profile when it is told of its directory, and a profile with rules only if it
  was also handed code for every one of them.

## Run it

Needs Node.js 22.13 or later. Nothing to install to run it. Python 3 is optional (independent client
and schema cross-check).

```bash
npm test             # all tests, sequential, 256 MB heap limit, about a minute
```

For development, `npm ci` installs two pinned tools (ESLint, TypeScript), and

```bash
npm run check        # the quality gate: format, lint, types, tests with coverage floors, licences,
                     # SBOM, secrets, a clean copy, load and faults; about a minute
npm run mutate       # takes out one rule at a time: does a test notice?
npm run load -- --contracts 500 --parallel 12
```

Individual pieces:

```bash
# one node
node src/node/cli.js --name "My market" --port 4101 --data .data/mine --peer http://127.0.0.1:4102

# the independent client against two running nodes that peer with each other and offer the examples
python3 conformance/wire_client.py --customer-node http://127.0.0.1:4101 --provider-node http://127.0.0.1:4102

# check the published vectors with that client, offline
python3 conformance/wire_client.py --vectors spec/test-vectors/vectors.json

# play the conformance cases of core against any node, and those of a profile against a node that offers it
python3 conformance/wire_client.py --node http://127.0.0.1:4101 --cases conformance/cases/*.json
python3 conformance/wire_client.py --node http://127.0.0.1:4101 --cases /path/to/profiles/*/*/cases.json

# a node that offers profiles: their directories, and for those with rules the code of the rules (docs/profile-interface.md)
node src/node/cli.js --name "My market" --port 4101 --data .data/mine --profile-dir /path/to/profiles --rules /path/to/rules.js

# the same with the four examples of this repository
node src/node/cli.js --name "With examples" --port 4101 --data .data/examples --profile-dir spec/example-profiles --rules spec/example-profiles/rules.js

# regenerate test vectors and schema corpus; compare schemas with a standard validator
npm run vectors
npm run test:crosscheck

# move all schema, profile and rail identifiers to another base address
node scripts/rebase-ids.js https://example.org
```

## What was verified

In short: every message is tried in every
state from every kind of sender; 33 generated scenarios cover all pairs of 27 circumstances; an
independent Python client carries out a complete exchange and checks every published vector;
the conformance cases pass with two independently written runners; a node killed under load
loses nothing it had acknowledged; five independent reviews looked for ways around the rules,
and what they found is fixed and has a test.

That does **not** cover: there is one node implementation; everything ran on one machine without TLS; no soak
test and no hostile load; nobody from a trade has checked the scenarios; no legal assessment.
And a review is not an audit: "independent" above means a reviewer that did not write what it
reviewed. No security firm and no other outside party has audited the specification or the code.

## Limits you must know

- **A deposit that was paid is gone from the protocol's view.** If nothing comes, 0.1 records it and
  your notice; it cannot end the contract or get the money back without the other side. The
  same goes for a statutory right to withdraw. Deciding a dispute is outside.
- **Settlement is simulated.** A bank transfer can be written down as what both sides confirm;
  no node sees money, and no mandate limit counts it. The terms can say in which country and
  asset a party is paid out, and a rail can say what it can do, but the only rail that does is a
  **mock of a payment provider** with invented corridors and rates. No real provider is
  connected, and nothing here shows that a payout to any country can be made.
- **A mechanism is the host's word.** The host reads every proposal it hosts, also a sealed
  one, and nobody is forced to award. What a mechanism can do is said by its profile.
- **Who a key belongs to** you have to know from elsewhere. Qualifications are self-asserted.
- **Agents are bounded, not wise.** Limits hold per node. An agent that is itself the other party is
  refused; one that hides behind a second key is not recognised.
- The host of a listing can read what it hosts, also an addressed listing.
- The reference node keeps state in memory, cannot delete recorded data, has no rate limits
  and no key rotation. Links between contracts are verified only on one host.
- The identifiers are https addresses under `openmarketplaceprotocol.org`, a domain registered
  for the project; they are names and are never fetched.

More: [release-readiness review](docs/security/release-readiness.md).

## Documents

| | |
|---|---|
| [docs/profile-interface.md](docs/profile-interface.md) | Profiles and the core: what a profile package may rely on, and how a node is told of one |
| [docs/around-a-node.md](docs/around-a-node.md) | Building around a node: the entries of the package, the protocol's primitives, and the two questions a node asks whoever runs it |
| [CHANGES.md](CHANGES.md) | What each release of the package changed, and what going from one to the other and back means |
| [docs/related-work.md](docs/related-work.md) | Beckn, Kinetrade, UCP, A2A, MCP: licences and what was used (nothing copied) |
| [docs/security/](docs/security/) · [SECURITY.md](SECURITY.md) | Threat model, release-readiness review, disclosure process |

## Licence

MIT, see [LICENSE](LICENSE). No third-party code is included and the product has no
dependencies ([sbom.cdx.json](sbom.cdx.json)).
Provenance of ideas and standards: [docs/related-work.md](docs/related-work.md).
