#!/bin/bash
# preflight-tools.sh <pack-macos|test-macos|test-linux>
# Before a job does anything: every tool its scripts call must be present at a path. Prints "tool  path  version"
# per tool and fails (exit 1) listing every missing one at once. Works with /bin/bash 3.2.
set -u
role=${1:?role}
case "$role" in
  pack-macos) tools="bash:/bin/bash node npm git python3:/usr/bin/python3 openssl shasum tar find xargs awk sort cmp diff sed mktemp uname sw_vers cp perl" ;;
  test-macos) tools="bash:/bin/bash brew gh codesign node npm npx curl expect:/usr/bin/expect perl sed find sort xargs shasum launchctl sw_vers uname cmp grep tar mktemp id tr cut head" ;;
  test-linux) tools="bash:/bin/bash node npm npx curl perl sed find sort xargs shasum sha256sum file stat sudo install kubectl id grep cmp mktemp uname tr cut head" ;;
  *) echo "unknown role $role"; exit 2 ;;
esac
missing=""
for t in $tools; do
  name=${t%%:*}; want=${t#*:}
  if [ "$want" != "$t" ]; then p=$want; [ -x "$p" ] || p=""; else p=$(command -v "$name" 2>/dev/null) || p=""; fi
  if [ -z "$p" ]; then missing="$missing $name"; printf '%-10s %-40s %s\n' "$name" MISSING -; continue; fi
  case "$name" in
    bash) v=$("$p" --version | head -1) ;;
    python3) v=$("$p" -c 'import sys,zlib;print(sys.version.split()[0], "zlib", zlib.ZLIB_RUNTIME_VERSION)' 2>&1) ;;
    node) v=$("$p" -p 'process.version+" "+process.arch+" zlib "+process.versions.zlib' 2>&1) ;;
    openssl) v=$("$p" version 2>&1) ;;
    sw_vers) v=$("$p" -productVersion 2>&1) ;;
    uname) v=$("$p" -sm 2>&1) ;;
    expect) v=$("$p" -v 2>&1) ;;
    kubectl) v=$("$p" version --client 2>&1 | head -1) ;;
    perl) v=$("$p" -e 'print $^V' 2>&1) ;;
    gh|brew|git|curl|npm|npx|shasum|sudo|file|tar) v=$("$p" --version 2>&1 | head -1) ;;
    *) v="present" ;;
  esac
  printf '%-10s %-40s %s\n' "$name" "$p" "$v"
done
if [ -n "$missing" ]; then echo "preflight $role: MISSING:$missing"; exit 1; fi
echo "preflight $role: all tools present"
