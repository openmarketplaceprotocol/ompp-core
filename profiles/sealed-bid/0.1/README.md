# Profile sealed-bid/0.1

**Identifier:** `https://openmarketplaceprotocol.org/profiles/sealed-bid/0.1` · **Kind:** mechanism · **Rules:** R1–R11 · **Status:** draft

An auction with one award. Every bidder states one amount without seeing any other. After the
close the best bid, and only that one, can be accepted: for a **request** the lowest amount, for
an **offer** the highest. A node may offer this profile only if it implements all eleven rules.
A listing under it names the profile in `critical` (specification §10.7), so a node that does
not implement the rules refuses to host it.

What it is not: no open bidding, no second price, no secret reserve, no award of several units,
no comparison on anything but one amount. Those would be other profiles.

## Listing

| Member | Meaning |
|---|---|
| `closes_at` | Bids are recorded before this instant, by the host's clock |
| `award_by` | The award can be made from `closes_at` until this instant. Every bid is valid at least that long |
| `price_obligation` | The id of the obligation in the template whose amount is the bid |
| `reserve_minor` | Optional. For a request the highest amount the owner takes, for an offer the lowest. It is public |
| `template` | The terms of the contract (specification §8.4) with two things left out: the bidder, and `amount_minor` of the price obligation |

```
"profiles": { "https://openmarketplaceprotocol.org/profiles/sealed-bid/0.1": {
  "closes_at": "2027-03-01T12:00:00Z", "award_by": "2027-03-08T12:00:00Z",
  "price_obligation": "payment", "reserve_minor": 500000,
  "template": {
    "customer": "did:key:z6Mk…owner", "title": "Roof survey", "units": 1, "currency": "EUR",
    "rail": "https://openmarketplaceprotocol.org/rails/simulated",
    "obligations": [
      { "id": "work", "kind": "deliver", "debtor": "provider", "what": "Survey report" },
      { "id": "payment", "kind": "pay", "debtor": "customer", "after": ["work"] }
    ],
    "cancellation": { "by": "none" }
  } } },
"critical": ["https://openmarketplaceprotocol.org/profiles/sealed-bid/0.1"]
```

## A bid

A bid is a `proposal.submit` whose terms are the template with three things filled in: the
bidder in the open role (`provider` on a request, `customer` on an offer), `amount_minor` of
the price obligation, and, where the rail asks for it, the bidder's own entry in `payout`.
Because nothing else differs, bids are compared by one number. A bidder replaces its bid by a
new proposal in its thread and withdraws it with `proposal.withdraw`, both before the close.

## Rules

| Rule | On | Refuses with | When |
|---|---|---|---|
| **R1 well formed** | `listing.publish` | `terms_invalid` | The auction is not well formed: `closes_at` not in the future; `award_by` not after it, after the listing's `valid_until`, or further away than a proposal can stay valid at the host; more than one unit; a template that leaves open anything but the bidder and the amount, does not name the owner in its role, or whose price obligation is not a payment by the customer |
| **R2 fixed once bid on** | `listing.publish` | `invalid_state` | A revision, once a bid is on record |
| **R3 closed** | `proposal.submit` | `invalid_state` | A bid at or after `closes_at` |
| **R4 no counter** | `proposal.submit` | `forbidden` | A proposal by the owner in a thread of the auction, also after the close (before it, R10 refuses it) |
| **R5 template** | `proposal.submit` | `terms_invalid` | Terms that are not the template with bidder, amount and own payout filled in; an amount beyond the reserve; a bid not valid until `award_by` |
| **R6 no way back** | `proposal.withdraw` | `invalid_state` | From `closes_at` until `award_by`, while the listing is open |
| **R7 no decline** | `proposal.decline` | `forbidden` | By the owner before `award_by`, while the listing is open |
| **R8 window** | `proposal.accept` | `invalid_state` | At or after `award_by`. Before `closes_at` an acceptance is refused by R10 |
| **R9 best bid** | `proposal.accept` | `forbidden` | Any bid but the best one. Of equal amounts the one the host recorded first is the best. The acceptance carries the check `award` |
| **R10 sealed** | read | `forbidden` | Before `closes_at`: `thread.get` by anybody but the bidder, and every message about the thread by anybody but the bidder (a proposal, an acceptance, a decline). All get the same answer, with `sealed_until`, before anything about the bid is looked at, so that no error tells its hash or whether a guessed amount is right. `threads.list` shows such a thread with `latest: null` and `sealed_until` |
| **R11 result** | read | `invalid_state` | `mechanism.result` before `closes_at` |

The bids that count are the latest proposal of each thread, unless it was withdrawn before the
close. Nothing changes that set afterwards: no bid arrives (R3), and none can be withdrawn or
declined while it could still be awarded (R6, R7). A bid that is withdrawn or declined later,
when the auction is awarded, called off or past `award_by`, was a bid at the close and stays
in the result.

## The award

The award is an ordinary `proposal.accept` of the best bid, signed by the owner or by an agent
of the owner. An agent whose mandate carries `mechanism:award` and not `proposal:accept` can
send exactly this acceptance and no other (specification §6.3): the owner's standing order to
award whatever the rule decides, within the limits of the mandate. The contract is the one
every contract is: the bidder's signed proposal, the acceptance, the terms.

## The result

From `closes_at` on, the query `mechanism.result { listing_id }` gives the owner and every
bidder the same record, signed by the host:

| Member | Meaning |
|---|---|
| `criterion` | `lowest` or `highest` |
| `tie` | `first-recorded` |
| `reserve_minor` | As in the listing, if any |
| `bids[]` | Every bid that counts, best first: `proposal_hash`, `amount_minor`, `recorded_seq`, `recorded_at` |
| `winner` | The `proposal_hash` of the best bid, or `null` if there is none |
| `awarded` | Whether the winner has been accepted |
| `awardable` | Whether it still can be, as far as this rule goes: there is a bid, the listing is open and `award_by` has not passed |

A bidder finds its own bid by its hash, checks the amount, and repeats the ranking. No bidder
is named. **Every amount is disclosed to every bidder.** That is the price of a result each of
them can check.

## What the rules do not give

- **The host reads every bid** when it arrives, and it alone knows which bids it holds. A bidder
  can prove with its receipt that its own bid was recorded; nobody can prove that no bid was
  left out or invented. Sealing bids from the host needs commitments or encryption.
- **Nobody is forced to award.** If no acceptance is sent before `award_by`, the bids end with
  their validity. An owner can also withdraw the listing.
- **An auction awards once.** If the winner cannot be accepted (its mandate was revoked, the
  owner's limits do not cover it) or its contract is cancelled afterwards, no other bid takes
  its place. The owner runs a new auction.
- The contract can be amended afterwards like any other, by both parties. The rule decides the
  award, not what the two agree later.
- The amounts of the losing bids are not secret from the other bidders after the close.
