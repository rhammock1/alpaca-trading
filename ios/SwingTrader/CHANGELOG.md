# Changelog

User-visible changes to the Swing Trader iOS app.

Write each entry under `## [Unreleased]` while the work happens. `scripts/release.sh` stamps that section as
`## [YYYY-MM-DD <version>]` when it releases (the body stays where it is and becomes that release's notes), and it
refuses to stamp an empty section unless you pass `--allow-empty`. Never add a dated heading by hand.

## [Unreleased]

- First build: Overview, Holdings, Plan and Activity tabs over the read-only app server on the Mac, with offline
  state, Swift Charts, and push notifications through `notify`.
