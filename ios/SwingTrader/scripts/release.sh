#!/usr/bin/env bash
#
# release.sh — bump the marketing version, stamp the CHANGELOG, archive the
#              Release build of Swing Trader and upload it to App Store Connect
#              (TestFlight).
#
# Usage:
#   scripts/release.sh [-M | -m] [--no-bump] [--allow-empty] [--no-upload] [--committed]
#                      [--build <number>]
#
#   (no flag)     Bump the PATCH component of MARKETING_VERSION (1.4.1 -> 1.4.2).
#                 Bumping is the DEFAULT: every run bumps unless you pass --no-bump.
#   -M            Bump MAJOR instead (1.4.1 -> 2.0.0).
#   -m            Bump MINOR instead (1.4.1 -> 1.5.0).
#   --no-bump     Do not bump, and do not touch CHANGELOG.md. Re-uploads the CURRENT
#                 marketing version under a fresh build number — which is a normal thing
#                 to do, because the build number is a timestamp and is unique on its own.
#                 Use it for a re-upload, or for an archive you only want to smoke-test.
#   --allow-empty Stamp an EMPTY `## [Unreleased]` section. Refused by default: a version
#                 heading with no body under it is precisely the "what actually shipped?"
#                 reconstruction that the CHANGELOG convention exists to prevent (see the
#                 top of CHANGELOG.md). Pass this only for a build with genuinely no
#                 user-visible change.
#   --no-upload   Archive + export a signed .ipa but do NOT upload. Use this to
#                 produce an .ipa you can drag into the Transporter app by hand.
#                 NOTE: this still bumps and still stamps. That .ipa is real and signed
#                 and Transporter will happily ship it, so the version inside it has to be
#                 a version the CHANGELOG has already accounted for. Add --no-bump if all
#                 you wanted was an archive.
#   --committed   Build ONLY what is committed at HEAD, plus this run's own bump. Uncommitted
#                 and untracked files in the working tree — another session's work in
#                 progress, say — are left out of the archive entirely. The app folder at
#                 HEAD (ios/SwingTrader, exported as the tree `HEAD:ios/SwingTrader`, so the
#                 rest of the repo is not copied) goes into a temporary directory with
#                 `git archive` and the build runs there; the archive and .ipa still land in
#                 build-release/ as usual, and the bump still writes to THIS tree (see
#                 below), so the commit hint is unchanged. A fresh directory means a clean
#                 build, so it is slower than a normal run.
#   --build <n>   Override the build number (CFBundleVersion). Defaults to a
#                 timestamp (YYMMDDHHMM) so every upload is unique and
#                 increasing — you never have to remember to bump it.
#   -h, --help    Show this help.
#
# Every TestFlight upload needs a UNIQUE, INCREASING build number. The default
# timestamp handles that automatically. The user-facing version is handled here too,
# by the bump described below; scripts/version.sh remains the way to move it by hand.
#
# All paths below are relative to the app folder, ios/SwingTrader. The script cds there
# itself, so it runs from anywhere — the repo root included. Git lives at the repo root, so
# the git commands it prints use `git -C <app folder>` and work from any directory too.
#
# --- What a bumping run writes to your tree ---------------------------------
# Two TRACKED files are edited, and both are edited BEFORE the archive starts. That
# order is load-bearing: XcodeGen copies MARKETING_VERSION into the generated project,
# so a bump landing after `xcodegen generate` would ship the PREVIOUS version under the
# new CHANGELOG heading, and nothing downstream would notice.
#
#   project.yml   MARKETING_VERSION — delegated to scripts/version.sh, which owns the
#                 semver arithmetic, the leading-zero rejection, and the anchored rewrite
#                 that keeps the $(MARKETING_VERSION) reference intact.
#   CHANGELOG.md  a `## [YYYY-MM-DD <version>]` heading inserted directly below
#                 `## [Unreleased]`. That is a one-line insertion, not a move: the body
#                 already accumulated under Unreleased stays exactly where it is and becomes
#                 this release's body, leaving `## [Unreleased]` empty for the next cycle.
#
# Both files must be CLEAN in git before a bumping run. That requirement is what makes the
# recovery safe: if the archive or the upload then fails,
# `git -C <app folder> checkout -- project.yml CHANGELOG.md` discards this run's two edits and
# NOTHING ELSE. This script prints that command on failure — it does not run it, because
# auto-reverting would be one unlucky moment away from discarding an unrelated edit to the
# same two files.
#
# NEITHER FILE IS COMMITTED by this script. `git commit -m "chore: release Swing Trader X.Y.Z"`
# (plus a tag, if you want one) is yours to run; it is printed for you when the release finishes.
#
# Re-running is NOT idempotent — a second run bumps a second time. Use --no-bump for the
# re-upload case.
#
# --- Credentials (App Store Connect API key) --------------------------------
# This script authenticates with an App Store Connect API key (.p8), NOT an
# Apple ID password. Create one at:
#   App Store Connect → Users and Access → Integrations → App Store Connect API
# (or reuse the key hazelnut's release script already uses — a team key works for every app
# on the team) then copy scripts/.release.env.example → scripts/.release.env and fill in:
#   ASC_KEY_ID      the key's Key ID    (also the AuthKey_XXXX.p8 filename)
#   ASC_ISSUER_ID   the Issuer ID       (UUID at the top of the Keys page)
#   ASC_KEY_PATH    absolute path to your downloaded AuthKey_XXXX.p8 file
# scripts/.release.env and *.p8 are gitignored — they must never be committed.
#
set -euo pipefail

# --- config -----------------------------------------------------------------
TEAM_ID="${TEAM_ID:-2BXP3VP48P}"        # paid team; overridable via env
SCHEME="SwingTrader"
DERIVED_DATA="build-release"            # gitignored
ARCHIVE_PATH="$DERIVED_DATA/SwingTrader.xcarchive"
EXPORT_DIR="$DERIVED_DATA/export"

# Resolve the project root from this script's location so it runs from anywhere.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

DO_UPLOAD=1
BUILD_NUMBER=""
DO_BUMP=1
BUMP_KIND="patch"
ALLOW_EMPTY=0
COMMITTED_ONLY=0

# The `git archive` export of HEAD that --committed builds from. Removed by the EXIT trap.
SNAPSHOT_DIR=""

# The app folder as a shell word, for the git commands this script prints (-C makes them work
# from any directory; %q keeps them pasteable if the path ever contains a space).
APP_DIR_Q="$(printf '%q' "$PROJECT_ROOT")"

# Set to 1 the instant this run starts editing tracked files, so the EXIT trap knows
# whether a failure left a version behind that never shipped.
MUTATED=0
NEW_VERSION=""

# --- helpers ----------------------------------------------------------------
info()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
ok()    { printf '\033[1;32m✓\033[0m %s\n' "$*"; }
err()   { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; }

# Print the leading comment block (skips the shebang, stops at the first
# non-comment line) so this help text stays in sync with the header above.
usage() { awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "${BASH_SOURCE[0]}"; }

# If we die after bumping, say so loudly and hand over the exact recovery. We do NOT revert
# automatically: the two files are only guaranteed to be ours to throw away, and a trap that
# runs `git checkout` on its own would eventually eat somebody's unrelated edit.
on_exit() {
  local rc=$?
  if [[ -n "$SNAPSHOT_DIR" ]]; then rm -rf "$SNAPSHOT_DIR"; fi
  # An explicit `if` rather than `[[ ... ]] && return`: the short-circuit form makes the
  # handler itself return non-zero on the common path, which is a needless thing to have
  # interacting with `set -e` inside a trap that runs while the shell is already exiting.
  if [[ "$rc" -eq 0 || "$MUTATED" -eq 0 ]]; then
    return 0
  fi
  echo >&2
  err "FAILED AFTER THE BUMP (exit $rc)."
  err "project.yml and CHANGELOG.md now carry ${NEW_VERSION:-the new version}, which never shipped."
  err "Both files were clean when this run started, so this discards these two edits and nothing else:"
  err "    git -C $APP_DIR_Q checkout -- project.yml CHANGELOG.md"
  err "Nothing was reverted for you — that is deliberate. Re-run once the failure above is fixed."
}
trap on_exit EXIT

# --- arg parsing ------------------------------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    -M)           BUMP_KIND="major"; shift ;;
    -m)           BUMP_KIND="minor"; shift ;;
    --no-bump)    DO_BUMP=0; shift ;;
    --allow-empty) ALLOW_EMPTY=1; shift ;;
    --no-upload)  DO_UPLOAD=0; shift ;;
    --committed)  COMMITTED_ONLY=1; shift ;;
    --build)      BUILD_NUMBER="${2:-}"; shift 2 ;;
    -h|--help)    usage; exit 0 ;;
    *) err "Unknown argument: $1"; echo; usage; exit 1 ;;
  esac
done

# -M and -m are mutually exclusive in effect (last one wins silently, which is a trap), and
# a bump flag with --no-bump is a contradiction the user should hear about rather than have
# quietly resolved.
if [[ "$DO_BUMP" -eq 0 && "$BUMP_KIND" != "patch" ]]; then
  err "--no-bump cannot be combined with -M or -m."
  exit 1
fi
if [[ "$DO_BUMP" -eq 0 && "$ALLOW_EMPTY" -eq 1 ]]; then
  err "--allow-empty only means something for a run that stamps the CHANGELOG; --no-bump does not."
  exit 1
fi

cd "$PROJECT_ROOT"

# The app folder is a SUBFOLDER of the git repository (ios/SwingTrader inside alpaca-trading),
# so HEAD's tree is the whole repo. GIT_PREFIX is this folder's path from the repo root, with a
# trailing slash ("ios/SwingTrader/"), or empty if the app ever becomes its own repo. It is
# what --committed exports (`HEAD:<prefix>`) and how porcelain paths, which git always prints
# from the repo root, are matched below.
GIT_PREFIX=""
if [[ "$COMMITTED_ONLY" -eq 1 ]]; then
  git rev-parse --verify --quiet HEAD >/dev/null \
    || { err "--committed needs a git repository with at least one commit."; exit 1; }
  GIT_PREFIX="$(git rev-parse --show-prefix)"
  git rev-parse --verify --quiet "HEAD:${GIT_PREFIX}project.yml" >/dev/null \
    || { err "--committed: HEAD has no ${GIT_PREFIX}project.yml — commit the app folder first."; exit 1; }
fi

# --- load credentials -------------------------------------------------------
ENV_FILE="$SCRIPT_DIR/.release.env"
if [[ -f "$ENV_FILE" ]]; then
  info "Loading credentials from scripts/.release.env"
  # shellcheck disable=SC1090
  set -a; source "$ENV_FILE"; set +a
fi

missing=0
for var in ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_PATH; do
  if [[ -z "${!var:-}" ]]; then err "Missing required credential: $var"; missing=1; fi
done
if [[ "$missing" -eq 1 ]]; then
  err "Copy scripts/.release.env.example → scripts/.release.env and fill it in."
  err "(Or export ASC_KEY_ID / ASC_ISSUER_ID / ASC_KEY_PATH in your shell.)"
  exit 1
fi

# Expand a leading ~ in the key path, then verify it exists.
ASC_KEY_PATH="${ASC_KEY_PATH/#\~/$HOME}"
if [[ ! -f "$ASC_KEY_PATH" ]]; then
  err "API key file not found at: $ASC_KEY_PATH"
  exit 1
fi

# --- build number -----------------------------------------------------------
if [[ -z "$BUILD_NUMBER" ]]; then
  BUILD_NUMBER="$(date +%y%m%d%H%M)"   # e.g. 2611201230 — unique + increasing
fi

info "Scheme:  $SCHEME (Release)"
info "Team:    $TEAM_ID"
info "Build #: $BUILD_NUMBER"
info "Bump:    $([[ "$DO_BUMP" -eq 1 ]] && echo "$BUMP_KIND" || echo 'no (--no-bump)')"
info "Upload:  $([[ "$DO_UPLOAD" -eq 1 ]] && echo yes || echo 'no (--no-upload)')"
info "Source:  $([[ "$COMMITTED_ONLY" -eq 1 ]] \
  && echo "committed only — HEAD $(git rev-parse --short HEAD):${GIT_PREFIX%/} (--committed)" \
  || echo 'working tree, including uncommitted changes')"

# --- version bump + CHANGELOG stamp -----------------------------------------
# Everything that can REFUSE runs before anything that WRITES. A dirty tree, an empty
# Unreleased section or an ambiguous anchor therefore stops the run with the tree exactly
# as it was found, rather than half-bumped.
if [[ "$DO_BUMP" -eq 1 ]]; then
  git rev-parse --git-dir >/dev/null 2>&1 \
    || { err "Not a git repository. The bump needs one for its clean-tree guard and its recovery hint."; \
         err "Re-run with --no-bump to release without touching project.yml or CHANGELOG.md."; exit 1; }

  # Clean-tree guard, scoped to exactly the two files this script edits. Scoped rather than
  # whole-tree because that is the precise condition the recovery hint depends on: if these
  # two files carried unrelated edits, `git checkout -- project.yml CHANGELOG.md` would throw
  # those away too, and the hint would be a footgun instead of a fix. (Pathspecs are relative
  # to the current directory, which is the app folder, so these name ios/SwingTrader's files.)
  if ! git diff --quiet -- project.yml CHANGELOG.md \
     || ! git diff --cached --quiet -- project.yml CHANGELOG.md; then
    err "project.yml and/or CHANGELOG.md have uncommitted changes."
    err "A bumping release requires both clean — that is what makes the failure recovery"
    err "('git checkout -- project.yml CHANGELOG.md') safe to print and safe to run."
    err "Commit or stash them first, or re-run with --no-bump."
    exit 1
  fi

  # `## [Unreleased]` must appear EXACTLY once, guarded the same way version.sh guards the
  # MARKETING_VERSION count. An insertion that picks the wrong anchor does not fail loudly —
  # it rewrites history in the middle of the file and looks plausible afterwards.
  [[ -f CHANGELOG.md ]] || { err "No CHANGELOG.md in $PROJECT_ROOT."; exit 1; }
  UNRELEASED_COUNT="$(grep -c '^## \[Unreleased\]$' CHANGELOG.md || true)"
  if [[ "$UNRELEASED_COUNT" -ne 1 ]]; then
    err "Expected exactly one '## [Unreleased]' heading in CHANGELOG.md (found $UNRELEASED_COUNT)."
    exit 1
  fi

  # Refuse to stamp an empty section. A version heading with nothing under it is exactly the
  # "reconstruct what shipped from commit bodies" failure the CHANGELOG convention exists to
  # prevent; --allow-empty is the escape for a build that genuinely changed nothing a user
  # could see.
  UNRELEASED_BODY="$(awk '
    /^## \[Unreleased\]$/ { inside = 1; next }
    inside && /^## \[/     { exit }
    inside && NF            { print }
  ' CHANGELOG.md)"
  if [[ -z "$UNRELEASED_BODY" && "$ALLOW_EMPTY" -eq 0 ]]; then
    err "'## [Unreleased]' is empty — there is nothing to stamp."
    err "Write the entry for what you are shipping under '## [Unreleased]' first."
    err "If this build genuinely has no user-visible change, re-run with --allow-empty."
    exit 1
  fi
  if [[ -z "$UNRELEASED_BODY" ]]; then
    info "'## [Unreleased]' is empty; stamping anyway (--allow-empty)."
  fi

  # --- past this line the tree is being written to -----------------------------
  MUTATED=1

  info "Bumping MARKETING_VERSION ($BUMP_KIND)…"
  "$SCRIPT_DIR/version.sh" --quiet "$BUMP_KIND"
  NEW_VERSION="$("$SCRIPT_DIR/version.sh")"

  RELEASE_HEADING="## [$(date +%Y-%m-%d) ${NEW_VERSION}]"
  info "Stamping CHANGELOG: ${RELEASE_HEADING}"

  # A one-line insertion, not a move. `## [Unreleased]` stays put and the new heading goes
  # directly beneath it, so every line already written under Unreleased becomes this
  # release's body without being touched. The skip_blanks pass swallows the blank line that
  # used to follow `## [Unreleased]`, since we have just emitted one of our own — without it
  # the file gains a stray double blank on every release.
  CHANGELOG_TMP="$(mktemp)"
  awk -v heading="$RELEASE_HEADING" '
    inserted == 0 && /^## \[Unreleased\]$/ {
      print
      print ""
      print heading
      print ""
      inserted = 1
      skip_blanks = 1
      next
    }
    skip_blanks == 1 && /^[[:space:]]*$/ { next }
    { skip_blanks = 0; print }
  ' CHANGELOG.md > "$CHANGELOG_TMP"

  # Copy through rather than mv, so CHANGELOG.md keeps its own mode and inode.
  cat "$CHANGELOG_TMP" > CHANGELOG.md
  rm -f "$CHANGELOG_TMP"

  # An awk that silently matched nothing would leave a bumped project.yml beside an
  # unstamped CHANGELOG — the exact pair of files this whole section exists to keep in step.
  grep -qxF "$RELEASE_HEADING" CHANGELOG.md \
    || { err "CHANGELOG stamp did not take — expected to find: $RELEASE_HEADING"; exit 1; }

  ok "Version ${NEW_VERSION}, CHANGELOG stamped."
else
  NEW_VERSION="$("$SCRIPT_DIR/version.sh")"
  info "Version: $NEW_VERSION (--no-bump: not bumped, CHANGELOG untouched)"
fi

# Printed at every successful exit, including --no-upload: a bump left uncommitted puts the
# release stamp in the working tree only, and "did that one count?" is precisely what cannot
# be reconstructed later. The tag is prefixed because this repo holds more than the app.
print_commit_hint() {
  [[ "$MUTATED" -eq 1 ]] || return 0
  echo
  info "project.yml and CHANGELOG.md are modified and NOT committed. When you are happy:"
  info "  git -C $APP_DIR_Q commit -m \"chore: release Swing Trader ${NEW_VERSION}\" -- project.yml CHANGELOG.md"
  info "  git -C $APP_DIR_Q tag \"swingtrader-v${NEW_VERSION}\"   # optional"
}

# --- --committed: move the build into an export of HEAD ----------------------
# Everything from here on runs from the snapshot, so xcodegen and xcodebuild never see the
# working tree. Output paths are made absolute FIRST so the archive and .ipa still land in
# this tree's build-release/, where --no-upload tells you to find them.
#
# Only the app folder is exported: `git archive HEAD:ios/SwingTrader` archives that subtree
# with paths relative to it, so the snapshot's root IS the app folder (project.yml at the top),
# which is what xcodegen and the relative paths below expect.
#
# The bump's two files are copied in on top of HEAD. That is exactly this run's edit and
# nothing else: the clean-tree guard above refused to start unless both matched HEAD. Without
# the copy, a bumping --committed run would ship the PREVIOUS version under the new
# CHANGELOG heading.
if [[ "$COMMITTED_ONLY" -eq 1 ]]; then
  DERIVED_DATA="$PROJECT_ROOT/$DERIVED_DATA"
  ARCHIVE_PATH="$DERIVED_DATA/SwingTrader.xcarchive"
  EXPORT_DIR="$DERIVED_DATA/export"
  mkdir -p "$DERIVED_DATA"

  SNAPSHOT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/swingtrader-release.XXXXXX")"
  TREE_ISH="HEAD${GIT_PREFIX:+:${GIT_PREFIX%/}}"
  info "Exporting ${TREE_ISH} ($(git rev-parse --short HEAD)) to ${SNAPSHOT_DIR}…"
  # Run from the repo root (-C): from inside a subfolder, `git archive` also limits its output
  # to paths under the CURRENT directory, and the subtree's own paths (project.yml, not
  # ios/SwingTrader/project.yml) never match — the result is a silently EMPTY tarball.
  git -C "$(git rev-parse --show-toplevel)" archive --format=tar "$TREE_ISH" | tar -x -C "$SNAPSHOT_DIR"
  [[ -f "$SNAPSHOT_DIR/project.yml" ]] \
    || { err "--committed: the export of ${TREE_ISH} has no project.yml (got an empty or wrong tree)."; exit 1; }
  if [[ "$MUTATED" -eq 1 ]]; then
    cp project.yml CHANGELOG.md "$SNAPSHOT_DIR/"
  fi

  # Porcelain paths are always relative to the repo root, so scope to this folder (`-- .`)
  # and match the two bump files by their full path.
  PREFIX_RE="$(printf '%s' "$GIT_PREFIX" | sed -E 's/[][\.*^$+?(){}|/]/\\&/g')"
  DIRTY_COUNT="$(git status --porcelain -- . \
    | grep -cvE "^.. ${PREFIX_RE}(project\.yml|CHANGELOG\.md)$" || true)"
  if [[ "$DIRTY_COUNT" -gt 0 ]]; then
    info "Leaving out $DIRTY_COUNT uncommitted/untracked path(s) in the working tree."
  fi
  cd "$SNAPSHOT_DIR"
fi

# --- regenerate the Xcode project from project.yml (source of truth) --------
if command -v xcodegen >/dev/null 2>&1; then
  info "Regenerating Xcode project (xcodegen)…"
  xcodegen generate >/dev/null
else
  err "xcodegen not found. Install with: brew install xcodegen"
  exit 1
fi

# --- clean previous archive/export ------------------------------------------
rm -rf "$ARCHIVE_PATH" "$EXPORT_DIR"

# --- archive ----------------------------------------------------------------
# -allowProvisioningUpdates + the API-key auth flags let Xcode create the
# distribution signing assets (and the App Store provisioning profile for the
# Push Notifications entitlement) without an interactive Apple ID login.
info "Archiving… (a clean Release archive can take several minutes)"
xcodebuild \
  -project SwingTrader.xcodeproj \
  -scheme "$SCHEME" \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "$ARCHIVE_PATH" \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$ASC_KEY_ID" \
  -authenticationKeyIssuerID "$ASC_ISSUER_ID" \
  DEVELOPMENT_TEAM="$TEAM_ID" \
  CURRENT_PROJECT_VERSION="$BUILD_NUMBER" \
  archive

ok "Archived: $ARCHIVE_PATH"

# --- export a signed .ipa ---------------------------------------------------
EXPORT_OPTIONS="$DERIVED_DATA/ExportOptions.plist"
cat > "$EXPORT_OPTIONS" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>              <string>app-store-connect</string>
  <key>teamID</key>              <string>$TEAM_ID</string>
  <key>signingStyle</key>        <string>automatic</string>
  <key>uploadSymbols</key>       <true/>
  <key>manageAppVersionAndBuildNumber</key> <false/>
</dict>
</plist>
PLIST

info "Exporting signed .ipa…"
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE_PATH" \
  -exportPath "$EXPORT_DIR" \
  -exportOptionsPlist "$EXPORT_OPTIONS" \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$ASC_KEY_ID" \
  -authenticationKeyIssuerID "$ASC_ISSUER_ID"

IPA_PATH="$(find "$EXPORT_DIR" -name '*.ipa' | head -1)"
if [[ -z "$IPA_PATH" ]]; then
  err "Export succeeded but no .ipa found in $EXPORT_DIR"
  exit 1
fi
ok "Exported: $IPA_PATH"

# --- upload -----------------------------------------------------------------
if [[ "$DO_UPLOAD" -eq 0 ]]; then
  info "Skipping upload (--no-upload). Drag this into the Transporter app to send it:"
  info "  $IPA_PATH"
  print_commit_hint
  exit 0
fi

# altool locates the key by ID in ~/.appstoreconnect/private_keys — put a copy
# there (idempotent, 0600) so the upload can authenticate with the API key.
KEY_DIR="$HOME/.appstoreconnect/private_keys"
KEY_DEST="$KEY_DIR/AuthKey_${ASC_KEY_ID}.p8"
if [[ ! -f "$KEY_DEST" ]]; then
  info "Installing API key for upload → $KEY_DEST"
  mkdir -p "$KEY_DIR"
  cp "$ASC_KEY_PATH" "$KEY_DEST"
  chmod 600 "$KEY_DEST"
fi

info "Uploading to App Store Connect (TestFlight)…"
xcrun altool --upload-app \
  -f "$IPA_PATH" \
  -t ios \
  --apiKey "$ASC_KEY_ID" \
  --apiIssuer "$ASC_ISSUER_ID"

ok "Uploaded version ${NEW_VERSION} build ${BUILD_NUMBER}."
print_commit_hint
echo
info "Next: App Store Connect → Swing Trader → TestFlight. The build appears in a few"
info "minutes (status 'Processing'). Once it finishes, add yourself as an internal tester"
info "and it installs via the TestFlight app. TestFlight builds use PRODUCTION push."
