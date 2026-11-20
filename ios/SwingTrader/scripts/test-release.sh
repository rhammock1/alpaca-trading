#!/usr/bin/env bash
#
# test-release.sh — exercise scripts/release.sh without Xcode, Apple or the network.
#
# Usage:
#   scripts/test-release.sh
#
# Each case builds a throwaway git repository shaped like this one (the app in
# ios/SwingTrader/, git at the root), copies in the CURRENT scripts/release.sh and
# scripts/version.sh, and runs release.sh with stub `xcodegen`, `xcodebuild` and `xcrun`
# first on PATH. The stubs only record what they were asked to do (and, for the archive,
# what the build directory looked like at that moment); nothing is signed or uploaded.
# HOME points into the temp directory, so the API-key copy into
# ~/.appstoreconnect/private_keys never touches the real one.
#
# Exits 0 when every assertion passes, 1 otherwise.
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

WORK="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/swingtrader-release-test.XXXXXX")" && pwd)"
trap 'rm -rf "$WORK"' EXIT

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); printf '  ok    %s\n' "$*"; }
fail() { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n' "$*"; }
check() { local desc="$1"; shift; if "$@"; then pass "$desc"; else fail "$desc"; fi; }
contains() { grep -qF -- "$2" "$1"; }
lacks() { ! grep -qF -- "$2" "$1"; }

TODAY="$(date +%Y-%m-%d)"

# --- stubs ------------------------------------------------------------------
STUB="$WORK/stubbin"
mkdir -p "$STUB"
cat > "$STUB/xcodegen" <<'SH'
#!/usr/bin/env bash
# Records the version project.yml carries at generate time: a bump that lands after this
# point would ship the previous version.
v="$(grep -E '^[[:space:]]*MARKETING_VERSION:' project.yml | sed -E 's/.*"([^"]*)".*/\1/')"
echo "xcodegen $* cwd=$PWD marketing=$v" >> "$STUB_LOG"
mkdir -p SwingTrader.xcodeproj
SH
cat > "$STUB/xcodebuild" <<'SH'
#!/usr/bin/env bash
echo "xcodebuild $* cwd=$PWD" >> "$STUB_LOG"
archive_path="" export_path="" mode=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -archivePath) archive_path="$2"; shift 2 ;;
    -exportPath)  export_path="$2"; shift 2 ;;
    -exportArchive) mode="export"; shift ;;
    archive) mode="archive"; shift ;;
    *) shift ;;
  esac
done
if [[ "$mode" == "archive" ]]; then
  [[ -f SwingTrader/App.swift && -f SwingTraderTests/Fixtures/overview.json ]] \
    && echo "archive-saw-committed-sources=yes" >> "$STUB_LOG" || echo "archive-saw-committed-sources=no" >> "$STUB_LOG"
  [[ -e ios ]] && echo "archive-saw-repo-root=yes" >> "$STUB_LOG"
  [[ -f SwingTrader/Untracked.swift ]] && echo "archive-saw-untracked=yes" >> "$STUB_LOG" \
                                       || echo "archive-saw-untracked=no" >> "$STUB_LOG"
  grep -q 'uncommitted edit' SwingTrader/App.swift && echo "archive-saw-dirty-tracked=yes" >> "$STUB_LOG" \
                                                   || echo "archive-saw-dirty-tracked=no" >> "$STUB_LOG"
  echo "archive-marketing=$(grep -E '^[[:space:]]*MARKETING_VERSION:' project.yml | sed -E 's/.*"([^"]*)".*/\1/')" >> "$STUB_LOG"
  if [[ "${STUB_ARCHIVE_FAIL:-0}" == "1" ]]; then
    echo "error: No profiles for 'com.smokeybear.swingtrader' were found (stub)" >&2
    exit 65
  fi
  mkdir -p "$archive_path"
elif [[ "$mode" == "export" ]]; then
  mkdir -p "$export_path"
  echo "fake ipa" > "$export_path/SwingTrader.ipa"
fi
exit 0
SH
cat > "$STUB/xcrun" <<'SH'
#!/usr/bin/env bash
echo "xcrun $*" >> "$STUB_LOG"
exit 0
SH
chmod +x "$STUB"/*

KEY_FILE="$WORK/AuthKey_TESTKEY123.p8"
echo "not a real key" > "$KEY_FILE"

# --- fixture repo -------------------------------------------------------------
# fresh_repo <name> <changelog-body>: a git repo at $WORK/<name> with the app in ios/SwingTrader.
fresh_repo() {
  local name="$1" body="$2" repo="$WORK/$1"
  mkdir -p "$repo/ios/SwingTrader/scripts" "$repo/ios/SwingTrader/SwingTrader" \
           "$repo/ios/SwingTrader/SwingTraderTests/Fixtures"
  local app="$repo/ios/SwingTrader"
  cp "$APP_ROOT/project.yml" "$app/project.yml"
  cp "$APP_ROOT/.gitignore" "$app/.gitignore"
  # The scripts under test. Copied by name so a real scripts/.release.env is never picked up.
  for f in release.sh version.sh; do
    [[ -f "$SCRIPT_DIR/$f" ]] && cp "$SCRIPT_DIR/$f" "$app/scripts/$f"
  done
  echo "// app" > "$app/SwingTrader/App.swift"
  echo "{}" > "$app/SwingTraderTests/Fixtures/overview.json"
  printf '# Changelog\n\n## [Unreleased]\n\n%s## [2026-11-01 1.0.0]\n\n- First build.\n' "$body" > "$app/CHANGELOG.md"
  echo "root" > "$repo/README.md"
  git -C "$repo" init -q
  git -C "$repo" -c user.name=test -c user.email=test@example.invalid add -A
  git -C "$repo" -c user.name=test -c user.email=test@example.invalid commit -qm init
  echo "$app"
}

# run_release <app-dir> <cwd> [args...]: runs the copy's release.sh, output to $OUT, exit code to $RC.
run_release() {
  local app="$1" cwd="$2"; shift 2
  STUB_LOG="$WORK/stub.log"; : > "$STUB_LOG"
  rm -rf "$WORK/home"
  OUT="$WORK/out.log"
  (cd "$cwd" && env PATH="$STUB:$PATH" HOME="$WORK/home" STUB_LOG="$STUB_LOG" \
     STUB_ARCHIVE_FAIL="${STUB_ARCHIVE_FAIL:-0}" \
     ASC_KEY_ID=TESTKEY123 ASC_ISSUER_ID=00000000-0000-0000-0000-000000000000 ASC_KEY_PATH="$KEY_FILE" \
     bash "$app/scripts/release.sh" "$@") > "$OUT" 2>&1
  RC=$?
}

ENTRY=$'- Holdings shows the stop and target.\n\n'

# --- 1. default run: bump, stamp, archive, export, upload, commit hint --------
echo "1. default run (patch bump + stamp + upload)"
APP="$(fresh_repo bump "$ENTRY")"
run_release "$APP" "$APP"
check "exits 0" [ "$RC" -eq 0 ]
check "project.yml bumped to 1.0.1" contains "$APP/project.yml" 'MARKETING_VERSION: "1.0.1"'
check "CHANGELOG stamped '## [$TODAY 1.0.1]'" contains "$APP/CHANGELOG.md" "## [$TODAY 1.0.1]"
check "no wire/schema pair in the heading" lacks "$APP/CHANGELOG.md" "1.0.1 ("
EXPECTED_CL="$(printf '# Changelog\n\n## [Unreleased]\n\n## [%s 1.0.1]\n\n- Holdings shows the stop and target.\n\n## [2026-11-01 1.0.0]\n\n- First build.' "$TODAY")"
check "Unreleased left empty above the stamped body" [ "$(cat "$APP/CHANGELOG.md")" == "$EXPECTED_CL" ]
check "xcodegen saw the bumped version" contains "$STUB_LOG" "marketing=1.0.1"
check "archive uses SwingTrader.xcodeproj / scheme SwingTrader" \
  contains "$STUB_LOG" "-project SwingTrader.xcodeproj -scheme SwingTrader -configuration Release"
check "archive passes -allowProvisioningUpdates + API key" \
  contains "$STUB_LOG" "-allowProvisioningUpdates -authenticationKeyPath $KEY_FILE -authenticationKeyID TESTKEY123"
check "archive stamps a YYMMDDHHMM build number" grep -qE 'CURRENT_PROJECT_VERSION=[0-9]{10} archive' "$STUB_LOG"
check "archive sets the team" contains "$STUB_LOG" "DEVELOPMENT_TEAM=2BXP3VP48P"
check "ExportOptions uses app-store-connect" \
  contains "$APP/build-release/ExportOptions.plist" "<string>app-store-connect</string>"
check "exportArchive ran" contains "$STUB_LOG" "xcodebuild -exportArchive"
check "API key copied to ~/.appstoreconnect/private_keys" [ -f "$WORK/home/.appstoreconnect/private_keys/AuthKey_TESTKEY123.p8" ]
check "copied key is mode 600" [ "$(stat -f %Lp "$WORK/home/.appstoreconnect/private_keys/AuthKey_TESTKEY123.p8")" == "600" ]
check "uploads with altool + API key" \
  contains "$STUB_LOG" "xcrun altool --upload-app -f build-release/export/SwingTrader.ipa -t ios --apiKey TESTKEY123"
check "prints the commit hint" contains "$OUT" 'commit -m "chore: release Swing Trader 1.0.1" -- project.yml CHANGELOG.md'
check "nothing committed by the script" [ "$(git -C "$WORK/bump" rev-list --count HEAD)" -eq 1 ]

# --- 2. -m from the repo root ------------------------------------------------
echo "2. -m, run from the repo root (not the app folder)"
APP="$(fresh_repo minor "$ENTRY")"
run_release "$APP" "$WORK/minor" -m --no-upload
check "exits 0" [ "$RC" -eq 0 ]
check "project.yml bumped to 1.1.0" contains "$APP/project.yml" 'MARKETING_VERSION: "1.1.0"'
check "CHANGELOG stamped 1.1.0" contains "$APP/CHANGELOG.md" "## [$TODAY 1.1.0]"

# --- 3. empty Unreleased is refused ------------------------------------------
echo "3. empty '## [Unreleased]' is refused"
APP="$(fresh_repo empty "")"
run_release "$APP" "$APP"
check "exits non-zero" [ "$RC" -ne 0 ]
check "says Unreleased is empty" contains "$OUT" "is empty"
check "project.yml untouched" [ -z "$(git -C "$WORK/empty" status --porcelain)" ]
check "never reached xcodegen" lacks "$STUB_LOG" "xcodegen"

echo "3b. --allow-empty stamps an empty section"
run_release "$APP" "$APP" --allow-empty --no-upload
check "exits 0" [ "$RC" -eq 0 ]
check "stamped 1.0.1" contains "$APP/CHANGELOG.md" "## [$TODAY 1.0.1]"

# --- 4. contradictory flags ----------------------------------------------------
echo "4. contradictory flags are refused"
APP="$(fresh_repo flags "$ENTRY")"
run_release "$APP" "$APP" --no-bump --allow-empty
check "--no-bump --allow-empty exits non-zero" [ "$RC" -ne 0 ]
check "--no-bump --allow-empty explains" contains "$OUT" "--allow-empty only means something"
run_release "$APP" "$APP" --no-bump -M
check "--no-bump -M exits non-zero" [ "$RC" -ne 0 ]
run_release "$APP" "$APP" --bogus
check "unknown flag exits non-zero" [ "$RC" -ne 0 ]
check "tree untouched by refused runs" [ -z "$(git -C "$WORK/flags" status --porcelain)" ]

# --- 5. dirty-tree guard -------------------------------------------------------
echo "5. dirty project.yml / CHANGELOG.md is refused"
APP="$(fresh_repo dirty "$ENTRY")"
echo "# local edit" >> "$APP/project.yml"
run_release "$APP" "$APP"
check "dirty project.yml: exits non-zero" [ "$RC" -ne 0 ]
check "dirty project.yml: explains" contains "$OUT" "uncommitted changes"
check "dirty project.yml: version not bumped" contains "$APP/project.yml" 'MARKETING_VERSION: "1.0.0"'
git -C "$WORK/dirty" checkout -q -- ios/SwingTrader/project.yml
echo "- staged edit" >> "$APP/CHANGELOG.md"
git -C "$WORK/dirty" add ios/SwingTrader/CHANGELOG.md
run_release "$APP" "$APP"
check "staged CHANGELOG.md: exits non-zero" [ "$RC" -ne 0 ]
check "staged CHANGELOG.md: not stamped" lacks "$APP/CHANGELOG.md" "1.0.1"
git -C "$WORK/dirty" reset -q --hard
echo "// unrelated" >> "$APP/SwingTrader/App.swift"
run_release "$APP" "$APP" --no-upload
check "an unrelated dirty file does not block" [ "$RC" -eq 0 ]

# --- 6. archive failure prints the recovery and reverts nothing ---------------
echo "6. archive failure after the bump"
APP="$(fresh_repo archfail "$ENTRY")"
STUB_ARCHIVE_FAIL=1 run_release "$APP" "$APP"
check "exits non-zero" [ "$RC" -ne 0 ]
check "says it failed after the bump" contains "$OUT" "FAILED AFTER THE BUMP"
check "prints the recovery command" contains "$OUT" "git -C $APP checkout -- project.yml CHANGELOG.md"
check "does not auto-revert project.yml" contains "$APP/project.yml" 'MARKETING_VERSION: "1.0.1"'
check "does not auto-revert CHANGELOG.md" contains "$APP/CHANGELOG.md" "## [$TODAY 1.0.1]"
check "no commit hint on failure" lacks "$OUT" "chore: release"
check "no upload on failure" lacks "$STUB_LOG" "altool"
check "the printed recovery restores both files" \
  bash -c "git -C '$APP' checkout -- project.yml CHANGELOG.md && [ -z \"\$(git -C '$WORK/archfail' status --porcelain)\" ]"

echo "6b. archive failure with --no-bump prints no recovery"
STUB_ARCHIVE_FAIL=1 run_release "$APP" "$APP" --no-bump
check "exits non-zero" [ "$RC" -ne 0 ]
check "no recovery hint (nothing was written)" lacks "$OUT" "FAILED AFTER THE BUMP"

# --- 7. --no-upload -----------------------------------------------------------
echo "7. --no-upload"
APP="$(fresh_repo noupload "$ENTRY")"
run_release "$APP" "$APP" --no-upload
check "exits 0" [ "$RC" -eq 0 ]
check "never calls xcrun/altool" lacks "$STUB_LOG" "xcrun"
check "never copies the API key" [ ! -e "$WORK/home/.appstoreconnect/private_keys/AuthKey_TESTKEY123.p8" ]
check "points at the .ipa" contains "$OUT" "build-release/export/SwingTrader.ipa"
check "still bumps (as documented)" contains "$APP/project.yml" 'MARKETING_VERSION: "1.0.1"'
check "prints the commit hint" contains "$OUT" "chore: release Swing Trader 1.0.1"

echo "7b. --no-upload --no-bump --build 42"
APP="$(fresh_repo nobump "$ENTRY")"
run_release "$APP" "$APP" --no-upload --no-bump --build 42
check "exits 0" [ "$RC" -eq 0 ]
check "uses build number 42" contains "$STUB_LOG" "CURRENT_PROJECT_VERSION=42 archive"
check "tree untouched" [ -z "$(git -C "$WORK/nobump" status --porcelain)" ]
check "no commit hint without a bump" lacks "$OUT" "chore: release"

# --- 8. --committed builds HEAD of the subfolder, plus this run's bump --------
echo "8. --committed from a subfolder of the repo"
APP="$(fresh_repo committed "$ENTRY")"
echo "// untracked" > "$APP/SwingTrader/Untracked.swift"
echo "// uncommitted edit" >> "$APP/SwingTrader/App.swift"
run_release "$APP" "$APP" --committed --no-upload
check "exits 0" [ "$RC" -eq 0 ]
check "archive ran outside the working tree" bash -c "! grep -q 'archive.*cwd=$APP\$' '$STUB_LOG'"
check "archive saw the committed sources at the snapshot root" contains "$STUB_LOG" "archive-saw-committed-sources=yes"
check "snapshot holds only the app folder, not the whole repo" lacks "$STUB_LOG" "archive-saw-repo-root=yes"
check "archive did not see the untracked file" contains "$STUB_LOG" "archive-saw-untracked=no"
check "archive did not see the uncommitted edit" contains "$STUB_LOG" "archive-saw-dirty-tracked=no"
check "archive saw this run's bump" contains "$STUB_LOG" "archive-marketing=1.0.1"
check "snapshot is the app folder (project.yml at its root)" grep -q "^xcodegen generate cwd=.*swingtrader-release\." "$STUB_LOG"
check ".ipa landed in this tree's build-release/" [ -f "$APP/build-release/export/SwingTrader.ipa" ]
check "reports what it left out" contains "$OUT" "Leaving out 2 uncommitted/untracked path(s)"
SNAP="$(sed -nE 's/^xcodegen generate cwd=(.*) marketing=.*/\1/p' "$STUB_LOG" | head -1)"
check "snapshot removed afterwards" [ -n "$SNAP" -a ! -e "$SNAP" ]
check "untracked file still in the working tree" [ -f "$APP/SwingTrader/Untracked.swift" ]

# --- 9. help + credentials -----------------------------------------------------
echo "9. help and missing credentials"
APP="$(fresh_repo misc "$ENTRY")"
(cd "$APP" && bash scripts/release.sh -h) > "$WORK/help.log" 2>&1
check "-h prints the header usage" contains "$WORK/help.log" "--committed"
(cd "$APP" && env -u ASC_KEY_ID -u ASC_ISSUER_ID -u ASC_KEY_PATH PATH="$STUB:$PATH" HOME="$WORK/home" \
   STUB_LOG="$WORK/stub.log" bash scripts/release.sh) > "$WORK/nocreds.log" 2>&1
check "missing credentials: exits non-zero" [ $? -ne 0 ]
check "missing credentials: points at .release.env" contains "$WORK/nocreds.log" "scripts/.release.env"
check "missing credentials: nothing bumped" [ -z "$(git -C "$WORK/misc" status --porcelain)" ]

# --- version.sh ----------------------------------------------------------------
echo "10. version.sh"
check "shows 1.0.0" [ "$(bash "$APP/scripts/version.sh")" == "1.0.0" ]
bash "$APP/scripts/version.sh" --set 01.2.3 > /dev/null 2>&1
check "--set rejects leading zeros" [ $? -ne 0 ]
bash "$APP/scripts/version.sh" -q --set 2.3.4 > /dev/null 2>&1
check "--set 2.3.4" [ "$(bash "$APP/scripts/version.sh")" == "2.3.4" ]
check "CFBundleShortVersionString reference intact" contains "$APP/project.yml" 'CFBundleShortVersionString: $(MARKETING_VERSION)'

echo
echo "test-release: $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
