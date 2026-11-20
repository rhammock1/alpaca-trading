#!/usr/bin/env bash
#
# version.sh — read or bump the app's marketing version (CFBundleShortVersionString).
#
# Usage:
#   scripts/version.sh                 Show the current version.
#   scripts/version.sh major           1.4.2 -> 2.0.0
#   scripts/version.sh minor           1.4.2 -> 1.5.0
#   scripts/version.sh patch           1.4.2 -> 1.4.3
#   scripts/version.sh --set 2.1.0     Set an exact version.
#   scripts/version.sh -q patch        Bump, but suppress the closing hint.
#
# -q / --quiet exists for scripts/release.sh, which calls this script and then does the
# xcodegen run and the CHANGELOG stamp itself — so the hint below would be telling the
# caller to do work that is already happening.
#
# MARKETING_VERSION in project.yml is the SINGLE SOURCE OF TRUTH. XcodeGen copies it into
# CFBundleShortVersionString through the `$(MARKETING_VERSION)` reference in the app target's
# Info.plist properties, so the version is set in exactly one place.
#
# The BUILD number (CFBundleVersion) is NOT set here. release.sh stamps it with a timestamp
# (YYMMDDHHMM) at build time, so it is always unique and increasing without anyone
# remembering to bump it. project.yml's CURRENT_PROJECT_VERSION is the local-dev fallback
# only: a build number of "1" means "built locally", a timestamp means "built by a script".
#
# Bumping the version is a judgment call, so this is deliberately a manual command and not a
# build step. After a MANUAL bump, run `xcodegen generate` yourself — the version only reaches
# the project when XcodeGen regenerates it.
#
# You do NOT need to add a dated CHANGELOG heading by hand. Entries are written under
# `## [Unreleased]` in CHANGELOG.md while the work happens, and `scripts/release.sh` stamps
# that section with the date and the new version when it releases. A manual bump made outside
# a release leaves `## [Unreleased]` alone, which is correct: the version has moved, but
# nothing has shipped under it yet.
#
set -euo pipefail

# Resolve the project root from this script's location so it runs from anywhere.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# --- helpers ----------------------------------------------------------------
info()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
ok()    { printf '\033[1;32m✓\033[0m %s\n' "$*"; }
err()   { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; }

# Print the leading comment block (skips the shebang, stops at the first
# non-comment line) so this help text stays in sync with the header above.
usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"; }

# A three-part semver with NO leading zeros. Leading zeros matter twice over: "1.08.3" is not
# a canonical semver, and bash's $((...)) reads an 08 as octal and dies with a raw bash error
# on the NEXT bump. Rejecting them at both entry points (the project.yml read and --set) means
# a non-canonical version can never be persisted in the first place.
SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

cd "$PROJECT_ROOT"

# --- arg parsing --------------------------------------------------------------
# --help is answered BEFORE project.yml is read: help needs no project state, and a user
# staring at a malformed project.yml is exactly the user who wants to read the usage text.
QUIET=0
if [[ "${1:-}" == "-q" || "${1:-}" == "--quiet" ]]; then
  QUIET=1
  shift
fi

CMD="${1:-show}"
ARGC=$#

case "$CMD" in
  -h|--help) usage; exit 0 ;;
esac

# Trailing arguments are a typo, not a no-op: `version.sh patch 9.9.9` almost certainly meant
# `version.sh --set 9.9.9`, and silently bumping the patch while dropping "9.9.9" would report
# success for a version the user never asked for.
expect_argc() {
  local want="$1"
  [[ "$ARGC" -le "$want" ]] && return 0
  err "Too many arguments for '$CMD' (expected at most $want, got $ARGC)."
  echo
  usage
  exit 1
}

# --- read current version ----------------------------------------------------
[[ "$(grep -c '^[[:space:]]*MARKETING_VERSION:' project.yml)" -eq 1 ]] \
  || { err "Expected exactly one MARKETING_VERSION assignment in project.yml"; exit 1; }

CURRENT="$(grep -E '^[[:space:]]*MARKETING_VERSION:' project.yml | sed -E 's/^[[:space:]]*MARKETING_VERSION:[[:space:]]*"([^"]*)".*/\1/')"

if [[ ! "$CURRENT" =~ $SEMVER_RE ]]; then
  err "project.yml's MARKETING_VERSION (\"$CURRENT\") is not a three-part semver (X.Y.Z) without leading zeros."
  exit 1
fi

IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT"

case "$CMD" in
  show)
    expect_argc 1
    echo "$CURRENT"
    exit 0
    ;;
  major)
    expect_argc 1
    NEW="$((MAJOR + 1)).0.0"
    ;;
  minor)
    expect_argc 1
    NEW="${MAJOR}.$((MINOR + 1)).0"
    ;;
  patch)
    expect_argc 1
    NEW="${MAJOR}.${MINOR}.$((PATCH + 1))"
    ;;
  --set)
    expect_argc 2
    NEW="${2:-}"
    if [[ -z "$NEW" ]]; then
      err "--set requires a version argument, e.g. scripts/version.sh --set 2.1.0"
      exit 1
    fi
    if [[ ! "$NEW" =~ $SEMVER_RE ]]; then
      err "\"$NEW\" is not a three-part semver (X.Y.Z) without leading zeros."
      exit 1
    fi
    ;;
  *)
    err "Unknown argument: $CMD"
    echo
    usage
    exit 1
    ;;
esac

# --- rewrite project.yml -----------------------------------------------------
# Anchored to the assignment line only — MARKETING_VERSION also appears (unassigned, as
# $(MARKETING_VERSION)) in the app's CFBundleShortVersionString reference. An unanchored sed
# would mangle that too and silently unhook the bundle from the setting.
[[ "$(grep -c '^[[:space:]]*MARKETING_VERSION:' project.yml)" -eq 1 ]] \
  || { err "Expected exactly one MARKETING_VERSION assignment in project.yml"; exit 1; }
sed -i '' -E "s/^([[:space:]]*MARKETING_VERSION:[[:space:]]*)\"[^\"]*\"/\1\"$NEW\"/" project.yml

ok "$CURRENT -> $NEW"
if [[ "$QUIET" -eq 0 ]]; then
  info "Run 'xcodegen generate' — the version only reaches the project when XcodeGen regenerates it."
  info "No dated CHANGELOG heading is needed: write entries under '## [Unreleased]' and let"
  info "scripts/release.sh stamp them at release."
fi
