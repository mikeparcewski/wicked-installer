#!/bin/bash
# brew-pinned.sh install <pins-file>     (macOS test jobs only; /bin/bash 3.2-safe)
# brew-pinned.sh verify-keg <name> <version> <bottle-file>   (also used offline by the self-test)
# brew-pinned.sh log-closure <binary>                       (offline: logs every prefix library it loads)
#
# install: for every line "name version rebuild sha256 bottle-tag os-major" of <pins-file> (today: bash only):
#   0. this host's macOS major version = the line's os-major (the bottle tag must fit the OS it runs on);
#   1. the formula's API data says exactly that version, revision 0, bottle rebuild and <bottle-tag> SHA-256;
#   2. `brew fetch --bottle-tag=<bottle-tag>` (a bottle fetch; brew refuses it with --force-bottle) and the
#      fetched file's SHA-256 = the pin;
#   3. `gh attestation verify <file> --repo Homebrew/homebrew-core` (provenance);
#   then pours EXACTLY those verified files (`brew install <file>`, no upgrades); their dependencies come through
#   Homebrew's normal verification (bottle SHA-256 from the formula data) and are LOGGED, not pinned: each library
#   the installed bash loads from the prefix, with its keg, version and SHA-256, plus `brew list --versions`.
#   verify-keg checks each pinned keg against its verified bottle.
# verify-keg: every Mach-O file in the installed keg must equal the one in the bottle after normalising what
#   Homebrew changes when it pours: the ad-hoc code signature is removed from both copies, and in the installed
#   copy the install names, the dylib id and the rpaths that point into the prefix/cellar are written back to
#   Homebrew's placeholders (@@HOMEBREW_PREFIX@@, @@HOMEBREW_CELLAR@@). Nothing else may differ. It logs each
#   file's installed SHA-256 and its normalised SHA-256.
set -u
die() { echo "brew-pinned: $*"; exit 1; }
PREFIX=$(brew --prefix) || die "no brew"
CELLAR=$(brew --cellar) || die "no brew"

normalise_installed() {  # normalise_installed <file>: in place
  local f=$1 l new
  codesign --remove-signature "$f" 2> /dev/null || true
  for l in $(otool -L "$f" | awk 'NR>1 {print $1}'); do
    case "$l" in
      "$CELLAR"/*) new="@@HOMEBREW_CELLAR@@${l#"$CELLAR"}" ;;
      "$PREFIX"/*) new="@@HOMEBREW_PREFIX@@${l#"$PREFIX"}" ;;
      *) continue ;;
    esac
    install_name_tool -change "$l" "$new" "$f" 2> /dev/null || return 1
  done
  l=$(otool -D "$f" | awk 'NR==2 {print $1}')
  case "$l" in
    "$CELLAR"/*) install_name_tool -id "@@HOMEBREW_CELLAR@@${l#"$CELLAR"}" "$f" 2> /dev/null || return 1 ;;
    "$PREFIX"/*) install_name_tool -id "@@HOMEBREW_PREFIX@@${l#"$PREFIX"}" "$f" 2> /dev/null || return 1 ;;
  esac
  for l in $(otool -l "$f" | awk '/cmd LC_RPATH/ {r=1} r && /path / {print $2; r=0}'); do
    case "$l" in
      "$CELLAR"/*) install_name_tool -rpath "$l" "@@HOMEBREW_CELLAR@@${l#"$CELLAR"}" "$f" 2> /dev/null || return 1 ;;
      "$PREFIX"/*) install_name_tool -rpath "$l" "@@HOMEBREW_PREFIX@@${l#"$PREFIX"}" "$f" 2> /dev/null || return 1 ;;
    esac
  done
}

verify_keg() {  # verify_keg <name> <version> <bottle-file>
  local name=$1 ver=$2 bottle=$3 keg w rel n=0 a b ha hb
  keg="$CELLAR/$name/$ver"
  [ -d "$keg" ] || die "$name: keg $keg not installed"
  w=$(mktemp -d) || die "mktemp"
  tar -xzf "$bottle" -C "$w" || die "$name: cannot unpack $bottle"
  [ -d "$w/$name/$ver" ] || die "$name: bottle does not hold $name/$ver"
  for rel in $(cd "$keg" && find . -type f \( -path './bin/*' -o -path './lib/*' -o -path './libexec/*' \) | LC_ALL=C sort); do
    file -b "$keg/$rel" | grep -q '^Mach-O' || continue
    [ -f "$w/$name/$ver/$rel" ] || die "$name: $rel is not in the bottle"
    a="$w/a.bin"; b="$w/b.bin"; rm -f "$a" "$b"
    cp "$keg/$rel" "$a" || die "cp"
    cp "$w/$name/$ver/$rel" "$b" || die "cp"
    chmod u+w "$a" "$b" || die "chmod"
    normalise_installed "$a" || die "$name: cannot normalise $rel"
    codesign --remove-signature "$b" 2> /dev/null || true
    ha=$(shasum -a 256 "$a" | cut -d' ' -f1); hb=$(shasum -a 256 "$b" | cut -d' ' -f1)
    echo "$name $ver $rel installed $(shasum -a 256 "$keg/$rel" | cut -d' ' -f1) normalised $ha"
    [ "$ha" = "$hb" ] || die "$name: $rel differs from the verified bottle beyond relocation and signature"
    n=$((n+1))
  done
  [ "$n" -gt 0 ] || die "$name: no Mach-O files compared"
  rm -rf "$w"
  echo "$name $ver: $n Mach-O files equal to the verified bottle (after normalising relocation and signature)"
}

# Log (not enforce) every library a binary loads from the prefix, recursively: path, keg/version, SHA-256.
log_closure() {  # log_closure <mach-o>
  local l r kv
  for l in $(otool -L "$1" | awk 'NR>1 {print $1}'); do
    case "$l" in "$PREFIX"/*|"$CELLAR"/*) ;; *) continue ;; esac
    r=$(/usr/bin/python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$l") || die "cannot resolve $l"
    case " $seen " in *" $r "*) continue ;; esac
    seen="$seen $r"
    kv=${r#"$CELLAR"/}; kv=${kv%%/lib/*}; kv=${kv%%/bin/*}
    echo "dependency $kv $r sha256 $(shasum -a 256 "$r" | cut -d' ' -f1)"
    log_closure "$r"
  done
}
case "${1:-}" in
  verify-keg) verify_keg "${2:?name}" "${3:?version}" "${4:?bottle}"; exit 0 ;;
  log-closure) seen=""; log_closure "${2:?binary}"; exit 0 ;;
  install) PINS=${2:?pins file} ;;
  *) die "use: install <pins> | verify-keg <name> <version> <bottle>" ;;
esac
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || die "macOS arm64 only"
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ANALYTICS=1 HOMEBREW_NO_INSTALL_UPGRADE=1 HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1
files=""
osmajor_here=$(sw_vers -productVersion | cut -d. -f1) || die "sw_vers failed"
while read -r name ver rebuild sha tag osmajor extra; do
  case "$name" in ''|'#'*) continue ;; esac
  [ -n "${osmajor:-}" ] && [ -z "${extra:-}" ] || die "$name: pin line needs exactly: name version rebuild sha256 bottle-tag os-major"
  case "$tag" in arm64_*) ;; *) die "$name: bottle tag $tag is not an arm64 tag" ;; esac
  [ "$osmajor_here" = "$osmajor" ] || die "$name: the pins are for $tag (macOS $osmajor), this host is macOS $osmajor_here"
  got=$(brew info --json=v2 "$name" | /usr/bin/python3 -c '
import json, sys
f = json.load(sys.stdin)["formulae"][0]; b = f["bottle"]["stable"]
print(f["versions"]["stable"], f.get("revision", 0), b.get("rebuild", 0), b["files"][sys.argv[1]]["sha256"])' "$tag") || die "$name: no formula data for $tag"
  [ "$got" = "$ver 0 $rebuild $sha" ] || die "$name: formula data '$got' is not the pin '$ver 0 $rebuild $sha'"
  brew fetch --bottle-tag="$tag" "$name" > /dev/null || die "$name: fetch failed"
  f=$(brew --cache --bottle-tag="$tag" "$name") || die "$name: no cache path"
  [ "$(shasum -a 256 "$f" | cut -d' ' -f1)" = "$sha" ] || die "$name: fetched bottle is not the pinned SHA-256"
  gh attestation verify "$f" --repo Homebrew/homebrew-core > /dev/null || die "$name: attestation not verified"
  echo "$name $ver rebuild $rebuild $tag bottle $sha: pinned, fetched, attested"
  files="$files $name|$ver|$f"
done < "$PINS"
for e in $files; do
  name=${e%%|*}; rest=${e#*|}; ver=${rest%%|*}; f=${rest#*|}
  brew install "$f" || die "$name: pouring the verified bottle failed"
done
for e in $files; do
  name=${e%%|*}; rest=${e#*|}; ver=${rest%%|*}; f=${rest#*|}
  verify_keg "$name" "$ver" "$f"
  # the opt link must point to the pinned keg
  real=$(/usr/bin/python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$PREFIX/opt/$name") || die "$name: no opt link"
  [ "$real" = "$CELLAR/$name/$ver" ] || die "$name: opt link points to $real, not the pinned keg"
done
# Dependencies: installed and checked by Homebrew itself; logged here (versions and digests), not pinned.
deps=$(brew deps --installed bash) || die "cannot list bash's dependencies"
[ -z "$deps" ] || brew list --versions $deps | sed 's/^/dependency-version /'
seen=""
log_closure "$(/usr/bin/python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$PREFIX/bin/bash")"
echo "brew-pinned: pinned bottles verified, poured and compared; dependency versions and digests logged"
