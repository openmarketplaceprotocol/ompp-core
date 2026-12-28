# Profile real-estate/0.1

**Identifier:** `https://openmarketplaceprotocol.org/profiles/real-estate/0.1` · **Kind:** domain · **Rules:** none · **Status:** draft

Vocabulary for property listings and for agreements that come before a lease or a sale.

## Listing

`transaction` (`rent` or `sale`) and `property_type` are required. Optional: living and plot
area in whole square metres, `rooms` as text in half steps (`"2.5"`), year built,
`available_from`, `furnished`, `energy_class`, and for rentals monthly cold rent, service
charges and deposit in minor units. These describe the property and the lease or sale somebody
may conclude later. They are not amounts of any contract under this profile.

## Terms

| Member | Meaning |
|---|---|
| `agreement` (required) | `viewing`, `reservation` or `letter-of-intent` |
| `not_a_lease_or_deed` (required) | The constant `true` |
| `intended_start`, `hold_until` | Dates, as information |

What the two parties owe each other under such an agreement is said by the obligations of the
terms (specification §8.5), as in every contract. For a reservation that can be the
confirmation that the property is held until a day, and a reservation fee after it:

```json
"obligations": [
  { "id": "hold", "kind": "deliver", "debtor": "provider", "what": "Written confirmation that the flat is held for the applicant until 1 March 2027", "due": { "by": "2027-02-01T00:00:00Z" } },
  { "id": "fee", "kind": "pay", "debtor": "customer", "amount_minor": 30000, "what": "reservation fee", "after": ["hold"] }
],
"cancellation": { "by": "either" },
"profiles": { "https://openmarketplaceprotocol.org/profiles/real-estate/0.1": { "agreement": "reservation", "not_a_lease_or_deed": true, "hold_until": "2027-03-01" } }
```

`hold_until` and `intended_start` change nothing by themselves: no state of a contract changes
because a date passes (specification §8.5).

## What it cannot express, by design

A lease and a conveyance are not in the vocabulary, and the mandatory constant makes every
contract under this profile say so about itself. What the law requires for those (in Germany,
a notarised deed for a sale) happens outside the protocol. A listing for a sale is an
invitation to arrange a viewing or a reservation, nothing more.

**Viewings.** Every contract holds at least one unit of its listing, so a viewing agreed on the
listing of a single flat takes the flat off the market. Arrange viewings by inquiry
(specification §7.8), or on a listing of their own with one unit per slot, linked to the flat
with `part-of`.

Rent is not an obligation of a contract under this profile either. A reservation fee or a
deposit handed over with it can be a payment; a deposit that comes back is a later payment by
the provider. The monthly rent of a lease has no fixed end and cannot be written as
obligations in version 0.1 (specification §17), which is one more reason why a contract here
is never the lease.
