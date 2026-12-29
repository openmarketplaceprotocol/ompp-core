# Building around a node

The reference node is a library as much as a program. A backend that runs a marketplace opens a
node, puts its own checks in front of it and reads what the node has recorded. This page says
what such code may rely on. None of it is protocol: another implementation needs nothing like
it, and a message means the same whatever stands around the node that takes it.

## The entries of the package

| Entry | What it gives | For |
|---|---|---|
| `ompp-core/sdk` | The client: `Agent`, checks of records and contracts, `totalsOf`, `simpleTerms` | Whoever sends messages |
| `ompp-core/node` | `OmppNode`: a node, opened on a directory | Whoever runs one inside a program |
| `ompp-core/server` | `listen`, `createServer`, `ROUTES`: the HTTP binding of a node | The same |
| `ompp-core/protocol` | The protocol's own primitives (below) | Code that signs, checks or builds what the specification defines |
| `ompp-core/profiles`, `ompp-core/rules` | The loader of profiles, and what the code of a profile's rules is written against | [Profiles](profile-interface.md) |
| `ompp-core/testing`, `ompp-core/testing/cases` | The test harness and the runner of conformance cases | Tests of a package that needs a node |

A file of the package that no entry names is not for use from outside, and can change with any
release.

## The protocol's primitives: `ompp-core/protocol`

Everything here is defined by the specification, sections 2 to 5, and knows no profile, no
marketplace and nothing of the node's inside.

| Name | What it is |
|---|---|
| `OMPP_VERSION` | The version string of every message and signed object: `"0.1"` |
| `MESSAGE_TYPES` | Every type of message of this version. It cannot be changed |
| `SKEW` | By how many milliseconds two clocks may differ (§5.2) |
| `Key` | A key pair and its DID |
| `canonicalize(value)`, `hashOf(value)`, `sha256(data)` | The canonical form and its hashes (§3) |
| `signObject(object, key)`, `verifyObject(object, did)`, `contentHash(object)` | Signed objects (§4) |
| `buildEnvelope({ key, type, body, aud, ... })`, `termsHash(terms)`, `parseTime(text)` | A message, the hash of terms, a time of the specification as milliseconds (§5) |
| `OmppError`, `fail(code, message, details?)` | The error a host answers with (§11), and the same thrown |

## Two questions a node asks whoever runs it

A marketplace decides what it takes and what it shows. The protocol leaves that to it, and the
node gives it two places to say so, as options of `OmppNode.open`:

| Option | Asked | Answer |
|---|---|---|
| `admit(message, { sidecar, now })` | About each new message for this node, once it is authentic, authorised and valid, and before anything is recorded | Nothing (`undefined` or `null`), or an `OmppError` to refuse the message with |
| `shows(record, origin, where)` | Each time a listing would be shown to anybody but its owner: in a search, a lookup, the feed for other nodes, and to a party it is addressed to. `origin` is `local` or `peer`, `where` says which of these it is | `true` to show it |

What `admit` is handed about the message, and may rely on:

| Member | What it is |
|---|---|
| `type`, `body` | The type of the message and its body, as sent |
| `principal`, `signer`, `viaMandate`, `mandate` | The party the message binds, the key that signed it, whether that key acted under a mandate, and the mandate |
| `env`, `hash` | The whole envelope as it was sent, and its content hash |

`sidecar` is what came beside the message (the private section of a listing, for one), and `now`
the node's time in milliseconds.

What holds for both:

- **They answer at once.** A rule is a plain function. The node does not wait for it: a promise
  is no answer.
- **They can only narrow.** `admit` can refuse what the protocol would record, and can allow
  nothing the protocol refuses. `shows` can keep a listing from being found, and can show
  nothing that is not public anyway. `admit` is handed a copy of the message: whatever it does
  to that, the message the node records and answers for is the one that was sent.
- **They fail closed.** Only the two answers named above are answers of `admit`. Anything else
  (`false`, a word, an object that is no `OmppError`, a promise, an exception, a copy that was
  changed) is an error of the rule: the message is refused with `internal_error`, the sender is
  told nothing about the rule, and the node's log says what happened. If `shows` throws, or
  answers anything but `true`, the listing is not shown.
- **The record is not asked about again.** `admit` is not asked about a message that is on
  record, also when it is sent a second time: a journal can always be read again, with any rule
  or none, and comes to the same state.
- **Parties keep what is theirs.** The owner reads their own listing whatever is shown. Whoever
  has a contract about exactly that version of a listing still reads its private section. A
  conversation goes on; only how its listing is called is no longer told to the other side.

A node opened without them takes and shows what the protocol allows, as before.

A node of an earlier release takes the two options and never asks: it knows nothing of them.
Code that relies on being asked makes sure first: `OmppNode.ASKS` lists the questions a node
of this release asks, `['admit', 'shows']`, and is not there on a node that asks none.
