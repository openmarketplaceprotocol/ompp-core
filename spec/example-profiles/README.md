# Profiles (layer 2), and the examples in this directory

A profile adds the vocabulary and rules of a sector, a jurisdiction, a mechanism or a trust
scheme to the core protocol. The general rules are in
[the specification, §10](../ompp-0.1.md#10-profiles).

**This repository holds no profile anybody trades under.** Profiles are published apart from
the core, each with a version of its own, and a node offers the ones its operator names. What
is here are four **examples**, invented to show every part of the mechanism and to test that
a node handles it. They describe nothing real, and no node offers them unless it is told to.

```
<name>/<version>/profile.json   manifest: id, kind, parts, declared rules, base it restricts
<name>/<version>/schema.json    JSON Schema with the parts listing, terms, delivery
<name>/<version>/README.md      normative text
<name>/<version>/cases.json     conformance cases, playable against any node
rules.js                        the code of the examples' rules, as a node is handed it
```

| Example | Kind | Shows |
|---|---|---|
| [labelled/0.1](labelled/0.1/README.md) | domain | Vocabulary only: no rules, no code |
| [stated/0.1](stated/0.1/README.md) | domain | R1–R3: rules on a proposal and on a delivery, and a check recorded with a proposal |
| [stated-briefly/0.1](stated-briefly/0.1/README.md) | jurisdiction | A profile that only restricts another one, with one rule that reads its base's data |
| [first-recorded/0.1](first-recorded/0.1/README.md) | mechanism | R1–R9: every point at which a profile on a listing can refuse, and a result |

To run a node with them:

```bash
node src/node/cli.js --name "With examples" --port 4101 --data .data/examples \
     --profile-dir spec/example-profiles --rules spec/example-profiles/rules.js
```

The format of `cases.json` is described in
[conformance/README.md](../../conformance/README.md). The cases for core itself, which every
node must pass whatever profiles it offers, are in `conformance/cases/`.

## What a profile sees of a contract

Who owes what under a contract is said by the obligations of its terms (specification §8.5):
deliveries and payments, each with its debtor and its place in the order. That is core, and
the same on every node. A profile adds data next to it, under its identifier in `profiles`:

| Part | Where its data travels | What it describes |
|---|---|---|
| `listing` | `listing.publish` | The thing offered or asked for |
| `terms` | `terms.profiles` of a proposal, and so of the contract | What the parties agree on beyond the obligations |
| `delivery` | `profiles` of a `delivery.submit` | What one delivery states |

A profile's schema sees only the profile's own data, never the core terms. A profile cannot
add an obligation, a state or a message, and it cannot change who may send what (§10.3). If
one obligation of a contract has a special meaning for a profile, the profile's terms data
names that obligation by its id, and a declared rule checks it when the contract is proposed:
the example `stated` names the delivery that is its statement this way. Which delivery
carries a profile's delivery part is likewise a rule the profile declares, not a default of
core (§10.2).

The profiles of a contract and their data cannot be changed by an amendment (§9.8). Profile
rules run on amendment proposals as on any proposal.

## Writing a profile

1. Choose an identifier in a namespace you control (an https address under your own domain).
   It is a name; nobody fetches it.
2. Decide the kind. A jurisdiction profile restricts a domain profile and carries no data.
3. Write the schema with the keyword subset of specification §12. Reference shared shapes such
   as `credential_claim` from the core schemas instead of redefining them.
4. Keep rules few. Every rule is something each host must implement identically. State each in
   the manifest with the error it refuses with, describe it in the README, and give it at
   least one case.
5. A profile can only narrow what core accepts (§10.3). If you need a new state or a new kind
   of message, it is not a profile.

A node offers a vocabulary profile when its operator points at the directory
(`ompp-node --profile-dir <dir>`). A profile with rules additionally needs the code of those
rules, which the operator hands the node in the same way (`--rules <file>`). How that code is
written, and against what, is in [docs/profile-interface.md](../../docs/profile-interface.md).

Nothing in a profile makes a statement true. A profile says what data means and which messages
a host refuses; it verifies no licence, no register entry and no declared property, and
offering or passing a profile is no claim of compliance with any law.
