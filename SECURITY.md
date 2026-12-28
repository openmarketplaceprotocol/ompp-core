# Security

## Status

OMPP 0.1 is a draft and the reference node is a demonstration. It has had one bounded internal
review ([docs/security/threat-model.md](docs/security/threat-model.md),
[docs/security/release-readiness.md](docs/security/release-readiness.md)), and reviews by AI
reviewers that worked independently of the AI agent that wrote it. **A review is not an
audit**, and there has been no audit: no security firm and no other outside party has examined
the specification or the code. It has no rate limiting, no key rotation and cannot delete
recorded data. Do not run it on the open internet or with real people's data as it is.

The only settlement rail is simulated. No money can move through this software.

## Reporting a problem

**No personal address is given here, and none will be.** Reports are meant to go through the
private vulnerability reporting of the place that hosts the repository. On GitHub that is the
repository's **Security** tab, **Report a vulnerability**: it reaches the maintainers and
nobody else.

That has to be switched on for a public repository, and somebody has to check that it is, on
the day one exists. Until that is done there is no supported way to report a vulnerability
privately, and this page says so on purpose. **If the button is not there:** do not put
details of something exploitable in a public issue. Open an issue that says only that you
have a report to make, and wait to be asked for it privately.

The process, once the channel is on:

1. Report privately with a description, the affected version or commit, and steps to
   reproduce.
2. Acknowledgement within 5 working days.
3. An assessment and a plan within 15 working days.
4. A fix, a note in the change log, and credit to the reporter if wanted. Coordinated
   disclosure after a fix is available, or after 90 days at the latest.

## What counts

Anything that lets someone bind a party without its key, exceed a mandate, read private
sections, documents, threads or contracts without entitlement, form two contracts where the
rules allow one, alter recorded history unnoticed, make a node contact an address taken from
a message, or present one kind of acknowledgement as another (specification §1.1).

Problems in the specification itself count as much as problems in the code.

## What is already known

See the gap column of the release-readiness review. Reports that add detail to a known gap
are still welcome.
