#!/usr/bin/env bash
# compare-pack.sh <tgz> <slot-manifest> <slot.env> <runner-manifest-out> [npm-pack.json]
# The runner-built package must equal the local slot's: same file count, same paths, same SHA-256 per file,
# same version, same npm SRI integrity (sha512) and same archive SHA-256. Both manifests are normalized and sorted
# by path in the C locale at compare time (the slot's evidence file is not edited). Every intermediate list is
# written by its own command with its exit code checked; no process substitution.
set -uo pipefail
export LC_ALL=C
TGZ=${1:?tgz}; SLOT_MANIFEST=${2:?slot manifest}; SLOT_ENV=${3:?slot.env}; OUTM=${4:?runner manifest out}; PACKJSON=${5:-}
# shellcheck disable=SC1090
. "$SLOT_ENV" || { echo "cannot read $SLOT_ENV"; exit 1; }
w=$(mktemp -d) || exit 1
mkdir "$w/x" || exit 1
tar -xzf "$TGZ" -C "$w/x" || { echo "cannot unpack $TGZ"; exit 1; }
( cd "$w/x" || exit 1; find . -type f -print0 | xargs -0 shasum -a 256 ) > "$w/runner.raw" || { echo "cannot hash the unpacked files"; exit 1; }
cp "$w/runner.raw" "$OUTM" || exit 1
awk '{print $1, $2}' "$SLOT_MANIFEST" > "$w/slot.norm" || { echo "cannot read the slot manifest"; exit 1; }
awk '{print $1, $2}' "$w/runner.raw" > "$w/runner.norm" || exit 1
sort -k2,2 "$w/slot.norm" > "$w/slot.sorted" || exit 1
sort -k2,2 "$w/runner.norm" > "$w/runner.sorted" || exit 1
if ! cmp -s "$w/slot.sorted" "$w/runner.sorted"; then
  echo "file lists differ (path-sorted, C locale):"; diff "$w/slot.sorted" "$w/runner.sorted"; exit 1
fi
n_slot=$(wc -l < "$w/slot.sorted" | tr -d ' ') || exit 1
n_run=$(wc -l < "$w/runner.sorted" | tr -d ' ') || exit 1
[ "$n_slot" = "$SLOT_FILES" ] || { echo "slot manifest has $n_slot files, slot.env says $SLOT_FILES"; exit 1; }
[ "$n_run" = "$SLOT_FILES" ] || { echo "runner package has $n_run files, expected $SLOT_FILES"; exit 1; }
# JSON files are read by path (fs), never through require(), which would treat a bare name as a package.
ver=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$w/x/package/package.json") || exit 1
[ "$ver" = "$SLOT_VERSION" ] || { echo "version $ver, expected $SLOT_VERSION"; exit 1; }
b64=$(openssl dgst -sha512 -binary "$TGZ" > "$w/sha512.bin" && openssl base64 -A -in "$w/sha512.bin") || { echo "cannot compute sha512"; exit 1; }
integrity="sha512-$b64"
sha=$(shasum -a 256 "$TGZ" | cut -d' ' -f1) || exit 1
[ -n "$b64" ] && [ -n "$sha" ] || exit 1
echo "files $n_run (equal names and hashes)"; echo "version $ver"
echo "runner integrity $integrity"; echo "slot integrity   $SLOT_INTEGRITY"
echo "runner sha256 $sha"; echo "slot sha256   $SLOT_SHA256"
if [ -n "$PACKJSON" ]; then
  npmint=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[0].integrity' "$PACKJSON") || exit 1
  [ "$npmint" = "$integrity" ] || { echo "npm reported integrity $npmint, computed $integrity"; exit 1; }
fi
[ "$integrity" = "$SLOT_INTEGRITY" ] || { echo "integrity differs from the slot's"; exit 1; }
[ "$sha" = "$SLOT_SHA256" ] || { echo "archive sha256 differs from the slot's"; exit 1; }
echo "EQUAL to the slot's package"
