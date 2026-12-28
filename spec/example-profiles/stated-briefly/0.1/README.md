# Example profile stated-briefly/0.1

**Identifier:** `https://openmarketplaceprotocol.org/example-profiles/stated-briefly/0.1` · **Kind:** jurisdiction · **Rules:** R1–R1 · **Status:** example

An **example** of a restricting profile (specification §10.4), invented to show and to test
the mechanism. Its kind is `jurisdiction` because that kind is always restricting; it states
nothing about any real law, country or region. A node offers it only if it is told to, is
handed the code of its rule (`../../rules.js`), and offers its base.

It restricts `https://openmarketplaceprotocol.org/example-profiles/stated/0.1`, carries no data of its own, and stands in a message with the
empty object `{}` as its value, beside its base.

## What it narrows

| Part | In the data of the base profile |
|---|---|
| terms | `documents` has at most one entry |
| delivery | `statement.note` is required |

## Rules

| Rule | What it asks | Refuses with |
|---|---|---|
| **R1 a short note** | On `delivery.submit`, the note of the statement has at most 100 characters. The rule reads the delivery data of the base profile, as every rule of a restricting profile does | `terms_invalid` |
