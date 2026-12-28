#!/usr/bin/env bash
# reencode-pack.sh <emitted-tgz> <pack.json> <slot.env> <final-tgz>
# Runs on the macOS arm64 pack host only. The tar that npm emits is platform-independent; its gzip is not (the
# slot's Node used macOS's system zlib 1.2.12, official Node builds bundle another zlib). This script:
#  1. checks npm's reported SRI against the ORIGINAL emitted tgz (pack.json is never changed);
#  2. checks the emitted tgz's uncompressed tar: exact length and SHA-256 of the slot's tar, BEFORE any re-encoding;
#  3. if the emitted gzip already is the slot's archive, copies it; otherwise re-checks platform and zlib and
#     re-encodes the identical tar with the native /usr/bin/python3 (system zlib), deterministically:
#     raw deflate level 9, header 1f8b08000000000002ff, then CRC32 and ISIZE little-endian;
#  4. leaves the final archive for compare-pack.sh, which requires the slot's exact SHA-256 and SRI.
# Logs only toolchain facts and sums. Each command's exit code is checked.
set -uo pipefail
export LC_ALL=C
EMITTED=${1:?emitted tgz}; PACKJSON=${2:?pack.json}; SLOT_ENV=${3:?slot.env}; FINAL=${4:?final tgz}
PY=${REENCODE_PYTHON:-/usr/bin/python3}
# shellcheck disable=SC1090
. "$SLOT_ENV" || { echo "cannot read $SLOT_ENV"; exit 1; }
: "${SLOT_SHA256:?}" "${SLOT_INTEGRITY:?}" "${SLOT_TAR_SHA256:?}" "${SLOT_TAR_LENGTH:?}"

host() {
  [ "$(uname -s)" = Darwin ] || { echo "not macOS"; return 1; }
  [ "$(uname -m)" = arm64 ] || { echo "not arm64"; return 1; }
  [ -x "$PY" ] || { echo "no $PY"; return 1; }
}
host || { echo "refusing: the pack host must be macOS arm64 with $PY"; exit 2; }

echo "toolchain: node $(node -p 'process.version+" "+process.arch+" zlib="+process.versions.zlib+" "+process.execPath') npm $(npm --version)"
echo "toolchain: $("$PY" -c 'import sys,zlib;print(sys.executable, sys.version.split()[0], "zlib", zlib.ZLIB_VERSION, "runtime", zlib.ZLIB_RUNTIME_VERSION)')" || exit 1
echo "toolchain: $(sw_vers -productVersion 2>/dev/null) $(uname -sm)"

sri() { local b; b=$(openssl dgst -sha512 -binary "$1" | openssl base64 -A) || return 1; [ -n "$b" ] || return 1; echo "sha512-$b"; }
emitted_sri=$(sri "$EMITTED") || { echo "cannot hash $EMITTED"; exit 1; }
emitted_sha=$(shasum -a 256 "$EMITTED" | cut -d' ' -f1) || exit 1
npm_sri=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[0].integrity' "$PACKJSON") || { echo "cannot read $PACKJSON"; exit 1; }
echo "emitted sha256 $emitted_sha"; echo "emitted sri    $emitted_sri"; echo "npm sri        $npm_sri"
[ "$npm_sri" = "$emitted_sri" ] || { echo "npm's SRI is not the emitted archive's"; exit 1; }

# The uncompressed tar of the emitted archive: exact length and SHA-256, before anything is re-encoded.
tarinfo=$("$PY" -c '
import gzip, hashlib, sys
raw = gzip.decompress(open(sys.argv[1], "rb").read())
print(len(raw), hashlib.sha256(raw).hexdigest())' "$EMITTED") || { echo "cannot read the emitted tar"; exit 1; }
read -r tar_len tar_sha <<<"$tarinfo"
[ -n "${tar_sha:-}" ] || { echo "cannot read the emitted tar"; exit 1; }
echo "tar length $tar_len sha256 $tar_sha"
[ "$tar_len" = "$SLOT_TAR_LENGTH" ] || { echo "tar length differs from the slot's"; exit 1; }
[ "$tar_sha" = "$SLOT_TAR_SHA256" ] || { echo "tar differs from the slot's"; exit 1; }

if [ "$emitted_sha" = "$SLOT_SHA256" ]; then
  cp "$EMITTED" "$FINAL" || exit 1
  echo "emitted archive already equals the slot's: copied"
else
  zv=$("$PY" -c 'import zlib;print(zlib.ZLIB_RUNTIME_VERSION)') || exit 1
  host || exit 2
  [ "$zv" = 1.2.12 ] || { echo "re-encoding refused: zlib runtime $zv, the slot's is 1.2.12"; exit 1; }
  "$PY" -c '
import gzip, zlib, sys
raw = gzip.decompress(open(sys.argv[1], "rb").read())
c = zlib.compressobj(9, zlib.DEFLATED, -15)
body = c.compress(raw) + c.flush()
out = bytes.fromhex("1f8b08000000000002ff") + body + zlib.crc32(raw).to_bytes(4, "little") + (len(raw) & 0xffffffff).to_bytes(4, "little")
open(sys.argv[2], "wb").write(out)' "$EMITTED" "$FINAL" || { echo "re-encoding failed"; exit 1; }
  echo "re-encoded the identical tar with $PY (zlib $zv, level 9)"
fi
final_sha=$(shasum -a 256 "$FINAL" | cut -d' ' -f1) || exit 1
final_sri=$(sri "$FINAL") || exit 1
echo "final sha256 $final_sha"; echo "final sri    $final_sri"
[ "$final_sha" = "$SLOT_SHA256" ] || { echo "final archive sha256 is not the slot's"; exit 1; }
[ "$final_sri" = "$SLOT_INTEGRITY" ] || { echo "final archive SRI is not the slot's"; exit 1; }
echo "FINAL equals the slot's archive"
