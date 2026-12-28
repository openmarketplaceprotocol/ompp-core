# Example profile first-recorded/0.1

**Identifier:** `https://openmarketplaceprotocol.org/example-profiles/first-recorded/0.1` · **Kind:** mechanism · **Rules:** R1–R9 · **Status:** example

An **example** of a mechanism (specification §10.7), invented to show and to test every point
at which a profile on a listing can refuse. Whoever is recorded first wins: nobody should
allocate anything this way. A node offers it only if it is told to and is handed the code of
all nine rules (`../../rules.js`).

## Listing

| Member | Meaning |
|---|---|
| `closes_at` (required) | The time until which proposals are taken and sealed |

The listing names the profile in `critical`, as every listing with a mechanism does.

## Rules

| Rule | What it asks | Refuses with |
|---|---|---|
| **R1 a close ahead** | On `listing.publish`, `closes_at` is in the future and not after `valid_until` of the listing | `terms_invalid` |
| **R2 no change once proposals are there** | On `listing.publish`, the listing is not revised after a proposal was recorded on it | `invalid_state` |
| **R3 not the owner** | On `proposal.submit`, the owner of the listing makes no proposal for a new contract on it | `forbidden` |
| **R4 before the close** | On `proposal.submit`, a proposal for a new contract comes before the close. The check `received: before-close` is then recorded with it | `invalid_state` |
| **R5 sealed** | Until the close, nobody but its author reads a proposal or sends a message about its thread (`read`) | `forbidden` |
| **R6 the first** | On `proposal.accept`, the proposal is the one recorded first among those that stand. The check `award: first-recorded` is then recorded with the acceptance | `forbidden` |
| **R7 no way back after the close** | On `proposal.withdraw`, the close has not passed | `invalid_state` |
| **R8 a result after the close** | `mechanism.result` is asked after the close, not before (`read`) | `invalid_state` |
| **R9 the first is not declined** | On `proposal.decline`, the proposal is not the one recorded first among those that stand: the rule decides, and the owner accepts that one or lets it lapse | `forbidden` |

The rule decides which proposal can be accepted, so an agent that holds only the scope
`mechanism:award` can accept it (specification §6.3). Amendment proposals of a contract formed
from the listing are not touched by any of these rules.

## Result

After the close, `mechanism.result` states, beside the members every result has:

| Member | Value |
|---|---|
| `closes_at` | As in the listing |
| `proposals` | The proposals that are live or accepted, each `{ proposal_hash, recorded_seq }`, in the order they were recorded |
| `first` | The hash of the first of them, or `null` |
