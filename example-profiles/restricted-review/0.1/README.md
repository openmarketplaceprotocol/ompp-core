# EXAMPLE profile restricted-review/0.1

**Identifier:** `https://openmarketplaceprotocol.org/example-profiles/restricted-review/0.1` · **Kind:** jurisdiction ·
**Restricts:** `https://openmarketplaceprotocol.org/profiles/professional-review/0.1` · **Rules:** none · **Status:** example

**This profile is invented.** It exists to exercise restricting profiles (specification
§10.4) and states nothing about the law of any country or region. Do not use it for anything
but tests.

It carries no data: in a message it appears as `"<identifier>": {}` next to the base profile.
Its schema is applied to the base profile's data and demands more than the base does:

| Part | Additional constraint on the base data |
|---|---|
| terms | `excluded` is present; `review_scope` has at least two entries; `credential_claim` has `jurisdiction` equal to `XX-EXAMPLE`, a `register` and a `registration_id` |
| delivery | `attestation.result` is `no-objections` or `objections`; `not-reviewable` is not available |

It declares no rule of its own and changes none of the base profile: rules R1–R7 of
`professional-review/0.1` apply as they do without it. In particular the terms still name the
statement obligation, and only the delivery for that obligation carries the attestation that
the delivery constraint above narrows. The constraints see the base profile's data only: a
restricting profile cannot look at, require or forbid obligations.

Everything valid under this profile is valid under the base profile. A node that offers only
the base profile still reads such terms completely, unless they name this profile in
`critical`: then it refuses them, as it refuses any critical profile it does not offer.

A `credential_claim` with a register and a registration id is still the provider's own
assertion, labelled `self-asserted`. Demanding the members verifies none of them.
