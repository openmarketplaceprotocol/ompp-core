# Profile goods/0.1

**Identifier:** `https://openmarketplaceprotocol.org/profiles/goods/0.1` · **Kind:** domain · **Rules:** none · **Status:** draft

Vocabulary for tangible goods, including manufactured components. A node can offer it without
any code.

## Listing

| Member | Meaning |
|---|---|
| `condition` (required) | `new`, `used` or `refurbished` |
| `brand`, `manufacturer`, `sku`, `gtin` | Identification |
| `shipping_methods`, `ships_from` | `shipping` and/or `pickup`; ISO country code |
| `lead_time_days` | Whole days from order to dispatch |
| `specs` | Technical properties as `{ name, value, unit? }`. Values are text, so that no fractional number enters signed data |
| `declared_standards` | Standards the seller declares conformity with |

## Terms

| Member | Meaning |
|---|---|
| `shipping_included` | Whether the amounts of the contract include shipping |
| `return_days` | Whole days within which the seller says it takes the goods back |
| `lead_time_days` | Whole days from order to dispatch, as agreed for this order |

All three are optional, and none of them is an obligation. What is delivered and what is paid
is said by the obligations of the terms (specification §8.5), as in every contract. An order
for two beams, with the profile data next to it:

```json
"units": 2,
"obligations": [
  { "id": "beams", "kind": "deliver", "debtor": "provider", "what": "2 steel beams HEB 200, 3200 mm, shipped to the buyer", "due": { "by": "2027-02-01T00:00:00Z" } },
  { "id": "payment", "kind": "pay", "debtor": "customer", "amount_minor": 77000, "after": ["beams"] }
],
"cancellation": { "by": "either" },
"profiles": { "https://openmarketplaceprotocol.org/profiles/goods/0.1": { "shipping_included": true, "lead_time_days": 6, "return_days": 14 } }
```

How the goods reach the buyer is part of `what`; when they are due is the `due` of the
delivery. Payment before dispatch is a payment without `after` and a delivery after it. Units
of the listing are counted by core from `units`, not by this profile.

## What it does not say

Specifications and standards are the seller's own declarations. Nothing in this profile or in
a node verifies them. `return_days` and `lead_time_days` are statements of the parties as
well: no state of a contract changes because such a period passes, and a return is not a
message of the protocol. Parties who agree on one record it as an amendment, for example a
payment owed by the provider (specification §9.8).
