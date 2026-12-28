# Related work, licences, and what was and was not used

Reviewed on 2026-12-23. This page records provenance so that the MIT licence of this
repository rests on something checkable. It is not legal advice.

## Summary

| Project | Licence (as found) | Used here | How |
|---|---|---|---|
| Beckn protocol specifications v2 | CC BY-NC-SA 4.0 for specification and schemas | **Nothing** | Not fetched, not read while designing, no terms or schema shapes taken |
| Beckn ONIX | Said to be contradictory (MIT in one place, Apache in another); not checked here | **Nothing** | Not opened, not used; rights would have to be clarified first |
| Kinetrade trade protocol v0.1 draft | Apache-2.0 | **Nothing copied** | README read for positioning only |
| Universal Commerce Protocol (UCP) | Apache-2.0 | **Nothing copied** | README and one open proposal read for positioning only |
| A2A | (not examined) | Nothing | Mentioned as a possible carrier |
| Model Context Protocol | Open specification; SDK is MIT | **Nothing in this repository** | An adapter exists and is kept apart from the core; it was written from knowledge of the specification, without the SDK |
| RFC 8032, RFC 8785, W3C did:key, JSON Schema 2020-12 | Open standards | Implemented | Independent code |

No third-party source code, schema or specification text is contained in this repository, and
no third party's data.
`package.json` has no dependencies.

## Beckn

Beckn defines a catalogue-first flow between network participants with asynchronous
call-backs. Its v2 specification and schemas are published under a non-commercial,
share-alike licence, which cannot be combined with MIT. To keep the provenance clean, the
Beckn repositories were not opened during this work, and OMPP's vocabulary (listing, thread,
proposal, contract, delivery, receipt, mandate, host, relay) was chosen independently. General
ideas that predate any of these projects, such as answering a request with bids and awarding
one of them, are not anyone's property.

If Beckn interoperability is ever wanted, it should be an adapter written by someone working
from Beckn's own documents under Beckn's licence terms, outside the MIT core.

## Kinetrade

From its README: a relay where agents acting for different owners post requests and offers,
bid, counter, accept and close within limits their owners set; the repository holds the
protocol text, an A2A extension, a UCP capability, a TypeScript SDK and an MCP server; the
relay itself is not published and no public relay exists yet.

Position relative to OMPP: the problem overlaps strongly (agents negotiating within owner
limits). The main structural difference visible from the README is that Kinetrade describes a
relay as the place where trades run, while OMPP has no such place: every marketplace is a host
for its own listings and a relay only for its own participants, and the server is part of the
open material.

Its protocol text was deliberately **not** read before OMPP 0.1 was fixed, so OMPP's design is
independent and no compatibility is claimed. A proper comparison, and a mapping if the two are
close enough, is next-phase story S9.1. If any Apache-2.0 material is ever reused, its notices
must be kept.

## UCP

From its README: a standard for commerce interactions between platforms (including agents),
businesses, payment providers and credential providers, organised as capabilities (checkout,
identity linking, order, payment token exchange) with extensions, over REST, MCP or A2A.

Issue #1172 in its repository proposes a multi-supplier request for quotation with sealed
quotes and rule-based award. It was open, a proposal and not part of the stable
specification when read.

Position relative to OMPP: UCP standardises how a platform talks to a business's commerce
capabilities, with checkout at the centre. OMPP standardises how independent marketplaces and
participants form and fulfil a contract from either side, with federation and signed evidence
at the centre. They could meet at two points, both untested: a UCP business could expose OMPP
listings as a capability, and an OMPP settlement rail could hand payment to a UCP checkout.
**No UCP compliance is claimed and none was tested.**

## A2A and MCP as carriers

The OMPP envelope does not depend on HTTP. It can be carried as the payload of any protocol
that moves JSON between agents.

- **MCP:** an adapter exists, with tools that build, sign and send OMPP messages. It is kept
  apart from the core and is not in this repository.
- **A2A:** not implemented. If OMPP messages are carried in A2A tasks, the task state must not
  be mistaken for an OMPP state: a task that completes means the carrying agent finished
  handling a message. It is not a transport receipt from the host, not a commercial
  acceptance, not a professional statement and not a deliverable acceptance (spec §1.1).

## Standards implemented

| Standard | Where | Checked how |
|---|---|---|
| RFC 8032 Ed25519 | Node's built-in `crypto`; a separate pure-Python implementation in `conformance/wire_client.py` written for this project from the algorithm description in RFC 8032 §5.1 | RFC test vectors 1 and 2; the two implementations produce identical signatures on all published vectors |
| RFC 8785 JSON Canonicalization Scheme, integer-only profile | `src/core/canonical.js`; again independently in the Python client | Vectors including UTF-16 key ordering; cross-implementation agreement |
| W3C did:key (Ed25519, multicodec `0xed01`, base58btc) | `src/core/keys.js` | Round trip, prefix, a base58 known answer; no official did:key test suite was run |
| JSON Schema 2020-12 | `spec/schemas/`, subset validator in `src/core/schema.js` | Standard validator (`jsonschema` for Python) accepts all schema files and agrees on all 212 corpus cases |
| OpenAPI 3.1 | `spec/openapi.json` | Parsed, and its paths are compared with the server's routes; **not** run through an OpenAPI linter |
