# Example profile labelled/0.1

**Identifier:** `https://openmarketplaceprotocol.org/example-profiles/labelled/0.1` · **Kind:** domain · **Rules:** none · **Status:** example

An **example**, invented to show what a profile without rules is and to test that a node
handles one. It describes nothing anybody trades. A node offers it only if it is told to, and
then without any code: its directory is enough (specification §10.2).

## Listing

| Member | Meaning |
|---|---|
| `colour` (required) | `red`, `green` or `blue` |
| `weight_g` | A whole number of grams, 1 to 1,000,000 |
| `tags` | Up to five short words |

## Terms

| Member | Meaning |
|---|---|
| `gift_wrapped` | `true` or `false` |

Any other member is refused (`schema_invalid`).
