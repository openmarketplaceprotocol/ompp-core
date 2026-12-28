# Profile reward-pool/0.1

**Identifier:** `https://openmarketplaceprotocol.org/profiles/reward-pool/0.1` · **Kind:** mechanism · **Rules:** R1–R10 · **Status:** draft

One reward, split among several roles: a bounty of which the author of a change gets most and
an independent reviewer the rest; a finder and a verifier of a defect; three contributors by
agreed weights. Each role is paid under **its own two-party contract** with the sponsor. The
profile ties those contracts to one amount: the parts are computed, they add up, no role is
paid twice, and nobody holds two roles. A node may offer it only if it implements all ten rules,
and a listing under it names it in `critical`.

Any number of parties can claim the same role. They compete: the sponsor accepts one claim per
award, each acceptance on its own.

## Listing

| Member | Meaning |
|---|---|
| `pool_minor` | The reward for one award, in minor units of the listing's price currency |
| `awards` | How often the whole pool can be awarded. Default 1 |
| `shares[]` | 1 to 50 of `{ role, weight, recipient? }`. `recipient` names the only party that can claim that share |

The listing is a request; its `price` is `fixed` and equals `pool_minor`; its `units_total` is
`awards` times the number of shares, because every share of every award becomes one contract.

## The split (R2)

The share of a role is computed with integers only. With `W` the sum of all weights:

1. each share gets `floor(pool_minor × weight / W)`;
2. what is left of the pool, fewer minor units than there are shares, goes one unit each to the
   shares with the largest remainder `(pool_minor × weight) mod W`; among equal remainders the
   share that comes first in `shares` gets it first.

The shares always add up to `pool_minor`. 100.00 split 1 : 1 : 1 is 33.34, 33.33, 33.33.
The test vectors of the core (`spec/test-vectors/vectors.json` in `ompp-core`) have cases under `allocation`.

## Terms of a claim

A claim is a `proposal.submit` by the party that wants a share. Its terms carry
`profiles: { "<this profile>": { "role": "<role>" } }`, and under them the sponsor owes exactly
that role's share. The work submitted with a claim can be named in `terms.documents`
(specification §7.5): the sponsor reads it before accepting.

## Rules

| Rule | On | Refuses with | When |
|---|---|---|---|
| **R1 well formed** | `listing.publish` | `terms_invalid` | Not a request; `price` not fixed or not the pool; `pool_minor` × `awards` beyond 2^53 − 1; `units_total` not `awards` × shares; a role used twice; a party named for two shares; the owner named for one |
| **R2 exact split** | `listing.publish` | `terms_invalid` | A share that would be less than one minor unit |
| **R3 fixed once awarded** | `listing.publish` | `invalid_state` | A revision while a contract formed from the pool stands, also one that by amendment holds no unit of the listing any more |
| **R4 claimants** | `proposal.submit` | `forbidden` | A proposal by the owner in a thread of the pool; a claim on a share named for another party |
| **R5 exact claim** | `proposal.submit` | `terms_invalid` | No role, or one the pool does not have; the sponsor owes anything but the share in fixed amounts; more than one unit; the claimant owes money. The claim carries the check `allocation` |
| **R6 never more** | `proposal.submit` | `terms_invalid` | An amendment after which the sponsor would owe more than the share. Less is allowed, and so is money the claimant owes back |
| **R7 current split** | `proposal.accept` | `proposal_stale` | A claim made under an earlier revision of the listing |
| **R8 one role** | `proposal.accept` | `conflict_of_interest` | The claimant holds a standing contract for another role of this pool |
| **R9 once** | `proposal.accept` | `invalid_state` | The role already has `awards` standing contracts. The acceptance carries the check `award` |
| **R10 result** | read | `forbidden` | `mechanism.result` for anybody but the owner and the parties with a thread on the listing |

A contract **stands** unless it is cancelled. A cancelled one gives its share back to the pool.
One that the parties end by amendment keeps its role: its share is not awarded again.

## What follows from core, not from this profile

- **Separate awards.** Every award is one `proposal.accept`. Nothing makes the sponsor award all
  roles; what was not awarded stays in the pool.
- **Paid once.** A payment is settled once (specification §9.6), and a role has one contract per
  award (R9).
- **Rejected, less, failed, back.** A delivery is rejected and made again (§9.4); the parties
  agree on less by amendment (§9.8, and R6 keeps it from being more); a failed payment is
  instructed again (§9.6); money back is an obligation of the claimant added by amendment; a
  dispute is notices (§9.9) and whatever the two then sign.
- **Who decides.** If an agent accepts deliveries for the sponsor, it cannot be the claimant
  (§6.3 rule 9). R8 keeps a reviewer who is paid from the pool from also being paid as author.

## The result (R10)

`mechanism.result { listing_id }` gives the owner and every claimant: `currency`, `pool_minor`,
`awards`, per share `role`, `weight`, `amount_minor` and `awarded` (standing contracts), and
`owed_minor` and `open_minor`: what the standing contracts make the sponsor owe, and what the
pool still holds.

## What the rules do not give

- Whether two submissions are the same work, and who was first with the same finding, is for a
  person to judge. The record gives the order in which claims arrived, nothing more.
- Independence is that of keys. One person behind two keys holds two roles, and no host sees it.
- A changed split needs a revision of the listing, and every claim made before it has to be
  made again (R7): that is how each party agrees to the split it is paid under.
- The pool counts what the sponsor owes under its contracts. It does not see money.
