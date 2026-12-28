# Profiles and the core: the interface between them

The core holds no profile and knows none by name. A profile is a package of its own, with its
own version, and a node offers the profiles its operator names. This page says what such a
package consists of, what it may rely on in the core, and how a node is told of it.

There are two things, and they are of different kinds:

| | What it is | Who has to agree on it | Where it is defined |
|---|---|---|---|
| **A profile** | A directory: manifest, schema, normative text, conformance cases | Every host that offers it, whatever software it runs | [Specification §10](../spec/ompp-0.1.md#10-profiles) |
| **Rule code** | A module with the code of a profile's rules, for *this* node | Nobody but this node and whoever wrote the module | This page: the interface `ompp-rules/1` |

The first is protocol. The second is how the reference node is extended, and no other
implementation has to have anything like it.

## The data: nothing new in a message

A profile's data travels where the specification has always put it: under the profile's
identifier in `profiles`, in a listing, in terms and in a delivery, and the identifier is
named in `critical` where the message must not be taken by a node that does not know the
profile (§10.2). There is no second place and no other mechanism.

What the core checks about `profiles`, on every node and whatever it offers: that it is an
object whose keys are URIs and whose values are objects, and that every entry of `critical`
is a key of it. What a value *contains* is checked only by a node that offers that profile:

| The node | Data of the profile | Named in `critical` |
|---|---|---|
| offers the profile | Validated against the profile's schema; its rules apply | The same |
| does not offer it | Carried unchanged, not looked at | The message is refused: `unsupported_critical_profile` |

So a field a profile adds is never refused by a node that does not know the profile, and
never taken unchecked by one that does.

## Telling a node which profiles to offer

A node started with nothing said about profiles offers none. Its operator names:

```bash
# --profile-dir: a directory of profiles, <name>/<version>/profile.json ...
# --rules:       a file with rule code, for the profiles that declare rules
ompp-node --name "My market" --port 4101 --data .data/mine \
          --profile-dir /path/to/profiles \
          --rules /path/to/rules.js
```

`ompp-node` is the command of the installed package; in a checkout it is `node src/node/cli.js`.
In a program the same is `OmppNode.open({ ..., profileDirs: [...], rules: [omppRules, ...] })`.
Both can be given several times.

- A profile whose manifest declares **no rules** is offered once its directory is named. No
  code is involved.
- A profile that declares **rules** is offered only if rule code was handed over that lists
  exactly the rules the manifest declares. Otherwise the node leaves the profile out, says so
  in its log, and behaves towards it like any node that does not offer it.
- A profile that restricts another one (§10.4) is offered only together with its base.
- What a node offers is in its descriptor (`/.well-known/ompp`, member `profiles`).
- A node that stops offering a profile keeps everything it has recorded. Where a listing names
  the profile as critical, nothing is proposed or accepted under it any more; where the terms
  of a contract do, no delivery is recorded under them; both until the node offers the profile
  again (§10.2, §10.7). Rules that cannot be asked are never skipped in silence.

**Rule code runs inside the node, with everything the node can do.** It is not sandboxed. It
is loaded from the files the operator names when the node starts, and from nowhere else:
nothing in a message, a listing, a profile directory or a peer's answer can make a node load
or run code. Name only code you would run as the node itself.

## Rule code: `ompp-rules/1`

A module of rule code exports one object:

```js
import { fail, parseTime } from 'ompp-core/rules';

export const omppRules = {
  interface: 'ompp-rules/1',
  profiles: {
    'https://example.org/profiles/my-profile/1.0': {
      rules: ['R1', 'R2'],              // exactly the rule ids the manifest declares
      onProposal({ terms, data }) { /* fail(code, message, details) to refuse */ },
      onDelivery({ obligation, termsData, data }) { /* ... */ },
    },
  },
};
```

A node refuses to start with a module that names another interface than its own, that lists a
profile twice, or that has a member the interface does not name: a hook under a name the node
never calls would be a rule that is silently not applied.

What a rule module may import is the entry `ompp-core/rules` of the package, and nothing else
of the core: not a path into it. It gives:

| Name | What it is |
|---|---|
| `RULE_INTERFACE`, `HOOKS` | The name of this interface and the names of the hooks below |
| `fail(code, message, details?)` | Refuse the message with an error code of the specification (§11). It throws |
| `parseTime(text)` | A time of the specification as milliseconds |
| `canonicalize(value)`, `hashOf(value)` | Canonical form and hash, as the specification defines them (§3) |
| `allocate(total, weights)`, `convert(amount, num, den)` | Exact arithmetic on amounts |
| `profileId(name, version)` | An identifier in the namespace of the profiles this project maintains |

### Hooks

Every hook is optional. A hook refuses by calling `fail`; it never changes anything. Two of
them can return **checks**, which the node records with the proposal or the acceptance (§10.3).
`data` is the profile's own data in the place the hook is about; for a profile that restricts
another one, it is the data of its base.

| Hook | Called on | Arguments | May return |
|---|---|---|---|
| `onProposal` | `proposal.submit` whose terms carry the profile | `terms`, `data`, `listing`, `contract` (set for an amendment proposal), `ctx`, `now`, `engine` | checks |
| `onDelivery` | `delivery.submit` under a contract whose terms carry the profile | `contract`, `obligation`, `termsData`, `data` (the delivery's data, or `undefined`), `ctx`, `engine` | |
| `onListing` | `listing.publish` that carries the profile | `body`, `data`, `existing` (the listing as it was, for a revision), `ctx`, `now`, `engine` | |
| `onBid` | `proposal.submit` on a listing that carries the profile, and on contracts formed from it | `listing`, `data`, `thread`, `terms`, `body`, `contract`, `ctx`, `now`, `engine` | checks |
| `onAward` | `proposal.accept` of a proposal for a new contract on such a listing | `listing`, `data`, `thread`, `proposal`, `ctx`, `now`, `engine` | checks |
| `onRetract` | `proposal.withdraw` and `proposal.decline` on such a listing | `listing`, `data`, `thread`, `proposal`, `kind` (`"withdraw"` or `"decline"`), `ctx`, `now`, `engine` | |
| `sealedUntil` | Whenever somebody reads a thread of such a listing, or sends a message about it | `listing`, `data`, `thread`, `reader`, `now`, `engine` | A time until which `reader` must not read, or `null` |
| `result` | The query `mechanism.result` | `listing`, `data`, `ctx`, `now`, `engine` | The members of the result the profile defines (§10.7) |

The last six are for profiles on a listing, which in practice means mechanisms (§10.7). A
profile that sets `decides: true` says that its rules alone determine which proposal can be
accepted; an agent that holds only the scope `mechanism:award` can then accept it (§6.3).

### What a hook may read

`ctx` is who sent the message: `ctx.principal` (the party), `ctx.signer` (the key that
signed), `ctx.viaMandate`. `now` is the node's time in milliseconds. `engine` is the node's
state machine, and of it a rule may **read**:

| | |
|---|---|
| `engine.node` | The DID of this node |
| `engine.policies` | The node's policies, as its descriptor states them |
| `engine.state.threads`, `engine.state.contracts`, `engine.state.listings` | The record as the node holds it: maps by identifier |
| `engine.checkTerms(terms, open)` | Whether these could be the terms of a proposal at all, for a rule that has to judge terms nobody has sent yet. It throws like `fail` |

The records a hook is handed, and the ones in those maps, are the node's own. Of them a rule
may rely on these members, which this interface names; every other member can change:

| Record | Members |
|---|---|
| A listing (`listing`, `existing`) | `id`, `owner`, `hash` and `body` of its present revision (the body of the `listing.publish`, with its `profiles`), `status` (`open`, `closed` or `withdrawn`) |
| A thread (`thread`) | `id`, `listing_id`, `owner` (of the listing), `counterparty` (who answered it), `proposals` in the order they were recorded |
| A proposal (`proposal`, an entry of `thread.proposals`) | `hash`, `status` (`live`, `accepted`, or how it ended), `at`, `ended_at` once it has ended, `recorded_seq`, `cited.hash` (the revision of the listing it was made on), `envelope` (the message as it was sent: its `body.terms` are the terms) |
| A contract (`contract`) | `id`, `listing_id`, `provider`, `customer`, `status`, `terms`, `obligations`; an obligation has `id` and `deliveries`, a delivery `hash` and `envelope` |
| `obligation` (of `onDelivery`) | The entry of `contract.obligations` the delivery is for |

A rule must not write to any of it, must not keep state of its own, and must not do anything
that takes time or reaches outside the process: a node replays its record when it starts, and
rules are not asked again then. What a rule decided is in the record as the receipt of the
message it let through.

Everything else of `engine`, and every file of the core that is not the entry named above, is
not part of this interface and can change without the interface getting a new name.

## Versions

| What | Version | Changes when |
|---|---|---|
| The protocol | `0.1` (`ompp` in every message) | The specification changes what a message means |
| A profile | Its own, in its identifier | Its maintainer publishes a new one. Old contracts keep the version they name |
| The rule interface | `ompp-rules/1` | A hook, an argument or an export named on this page is removed or changes meaning. Adding one does not change it |
| The package `ompp-core` | In `package.json` | With every release |

A package of profiles says which core it was written against by depending on `ompp-core` in a
range of versions, and its rule code says which interface it was written for. The second is
what a node checks.

The core is on no registry. To install it as a package, run `npm pack` in its source: that
writes the package file `ompp-core-<version>.tgz`, which `npm install` takes. The package file
is not the source archive of a release (a `.tar.gz` of the repository): the source archive is
unpacked first, and `npm pack` is run in what comes out.

## An example to copy

[spec/example-profiles/](../spec/example-profiles/README.md) has four invented profiles that
between them use every part of this page, with the code of their rules in
[rules.js](../spec/example-profiles/rules.js), written exactly as code outside this
repository is. The tests of this repository run a node with them; nothing else here depends
on them, and no node offers them unless it is told to.
