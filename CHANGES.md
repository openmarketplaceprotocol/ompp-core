# Changes

The version of the protocol is `0.1` throughout: no message, schema, identifier, rule or word of
the specification changes in any release listed here. What is numbered below is the package
`ompp-core` and the reference node in it (`software.version` in a node's descriptor).

## 0.1.1

For code that is built around a node. Nothing else changes: a node opened as before behaves as
before.

- **`ompp-core/protocol`**: one new entry that names the protocol's own primitives (signed
  objects, envelopes, hashes, the list of message types, the error a host answers with). Every
  name is the object the node itself works with.
- **Two questions a node asks whoever runs it**: the options `admit` and `shows` of
  `OmppNode.open`, and `OmppNode.ASKS`, which names them. [docs/around-a-node.md](docs/around-a-node.md)
  is their contract. They can only narrow what a node takes and shows, and they fail closed.
- A listing record keeps when its present revision was published, by the node's clock
  (`published_at`). Another node reading a feed goes on past a page that is empty because nothing
  on it is shown.

Going from 0.1.0 to 0.1.1 and back:

- **The record is the same.** A journal written by 0.1.0 is read by 0.1.1, and one written by
  0.1.1 is read by 0.1.0, with or without the two options: nothing new is written into it.
  `scripts/smoke.js --tree <0.1.1> --previous <0.1.0>` runs exactly this, on one data directory.
- **`state_digest` is a matter of one version.** What a node prints as `state_digest` when it
  starts, and answers at `/admin/status`, is a hash of its working state, and 0.1.1 keeps one more
  member per listing in it (`published_at`). For the same journal with a listing in it, a node of
  0.1.0 and a node of 0.1.1 therefore print different digests; each prints the same one every
  time it reads that journal. Compare digests between nodes of one version. Across the two,
  compare the journal: its number of entries (`journal_seq`) and the file itself.
- **A node of 0.1.0 does not ask.** It takes the options `admit` and `shows` and never calls
  them. Code that relies on being asked checks `OmppNode.ASKS` first, which a node of 0.1.0 does
  not have. Going back to 0.1.0 therefore means going back to a node that takes and shows
  everything the protocol allows: whoever relies on a rule must not go back without it.
- **Profiles are untouched.** `ompp-rules/1` is the same; a package that names `ompp-core` `0.1.x`
  takes this release.
- **The specification is untouched.** Everything under `spec/` (the text, the schemas, the
  description of the interface with its own number `0.1.0`, the test vectors), under
  `conformance/` (the cases and the Python client that runs them) and under `tools/` is byte for
  byte that of 0.1.0.

## 0.1.0

The first public state: the specification 0.1 with its schemas and test vectors, the reference
node, the client, the conformance client and cases.
