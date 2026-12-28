#!/bin/bash
# T7 inside a fresh macOS guest (no cluster). Started by t7-host.sh through `tart exec`; never on the host.
# Also used on hosted runners (SKIP_NODE=1). Use: t7-guest.sh <part: names|picker> <in folder (read-only share)> <out folder (read-write share)>
# Needs from the guest: network to nodejs.org, the npm registry, GitHub and astral.sh. No accounts, no sign-ins.
# Inputs in <in>: wicked-installer-0.11.10.tgz, expected.env (NODE_VERSION, TGZ_SHA256, EXPECT_* served versions), picker.exp
set -uo pipefail
PART=$1; IN=$2; OUT=$3
mkdir -p "$OUT"
LOG=$OUT/steps.txt; : > "$LOG"
FAILS=0
ok()   { echo "PASS $*" | tee -a "$LOG"; }
bad()  { echo "FAIL $*" | tee -a "$LOG"; FAILS=$((FAILS+1)); }
# check runs each step in a subshell, so its set -e and exit stay inside it.
check(){ local name=$1; shift; if ( "$@" ) >> "$OUT/$name.log" 2>&1; then ok "$name"; else bad "$name (see $name.log)"; fi; }
# shellcheck disable=SC1091
. "$IN/expected.env"
{ sw_vers 2>/dev/null || cat /etc/os-release; uname -m; date -u; } > "$OUT/guest.txt"
export HOME=${HOME:-/Users/admin}
# On a hosted runner the workflow provides Node (SKIP_NODE=1) and its PATH is kept.
if [ "${SKIP_NODE:-}" = 1 ]; then export PATH="$HOME/.local/bin:$PATH"; else export PATH="$HOME/node/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"; fi

# 1. Node, pinned, checked against nodejs.org's SHASUMS256.txt (over HTTPS)
node_install() {
  set -e
  local f="node-v$NODE_VERSION-darwin-arm64.tar.gz" t; t=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" -o "$t/SHASUMS256.txt"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$f" -o "$t/$f"
  (cd "$t" && grep " $f\$" SHASUMS256.txt | shasum -a 256 -c -)
  mkdir -p "$HOME/node" && tar -xzf "$t/$f" -C "$HOME/node" --strip-components 1
  node --version; npm --version
}
if [ "${SKIP_NODE:-}" = 1 ]; then check 01-node node --version; else check 01-node node_install; fi
[ "$FAILS" -eq 0 ] || { echo "FAILS=$FAILS" | tee -a "$LOG"; exit 1; }

# 2. What npm serves right now (the installer takes latest); must match what the release lead expects
served() {
  set -e
  for p in wicked-crew wicked-garden wicked-vault wicked-bus wicked-interactive; do
    printf '%s %s\n' "$p" "$(npm view "$p" version)"
  done | tee "$OUT/served.txt"
  npm view wicked-crew engines.node | tee -a "$OUT/served.txt"
  test "$(npm view wicked-crew version)" = "$EXPECT_CREW"
  test "$(npm view wicked-garden version)" = "$EXPECT_GARDEN"
  test "$(npm view wicked-vault version)" = "$EXPECT_VAULT"
}
check 02-served served

# 3. The packed installer under test
inst() {
  set -e
  echo "$TGZ_SHA256  $IN/wicked-installer-0.11.10.tgz" | shasum -a 256 -c -
  npm install -g "$IN/wicked-installer-0.11.10.tgz"
  test "$(wicked-installer --version | tr -d '[:space:]' | sed 's/^v//')" = 0.11.10
}
check 03-installer inst

if [ "$PART" = names ]; then
  # 4. Dry run: each product once, uv announced, no cluster step (no kubectl in this guest)
  dry() {
    set -e
    wicked-installer install wicked-studio wicked-crew --dry-run > "$OUT/dry.txt" 2>&1
    for n in "Wicked Estate" "Wicked Vault" "Wicked Garden" "Wicked Studio" "Wicked Crew"; do
      test "$(grep -c "^→ $n \[dry-run\]$" "$OUT/dry.txt")" = 1
    done
    grep -q "Would install uv with" "$OUT/dry.txt"
    # The dry run announces the cluster step exactly when kubectl is on the PATH (hosted runners have it).
    if command -v kubectl; then grep -q "Would install crew's part" "$OUT/dry.txt"
    elif grep -q "Would install crew's part" "$OUT/dry.txt"; then echo "cluster step announced without kubectl"; exit 1; fi
    test ! -e "$HOME/.wicked-crew"
  }
  check 04-dry-run dry
  # 5. Live
  live() { set -e; wicked-installer install wicked-studio wicked-crew > "$OUT/live.txt" 2>&1; }
  check 05-live live
  # 6. What is there afterwards
  after() {
    set -e
    wicked-installer status > "$OUT/status.txt" 2>&1 || true
    npm ls -g --depth=0 > "$OUT/npm-global.txt" 2>&1 || true
    test "$(wicked-crew --version | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -1)" = "$EXPECT_CREW"
    npm ls -g wicked-vault --depth=0 | grep -q "wicked-vault@$EXPECT_VAULT"
    test -x "$HOME/.local/bin/wicked-estate" && "$HOME/.local/bin/wicked-estate" --version
    command -v uv
    # No cluster here: without kubectl "No local Kubernetes yet"; with kubectl but no cluster "not ready". Never installed.
    grep -Eq "No local Kubernetes yet|Kubernetes for crew is not ready" "$OUT/live.txt"
    if grep -q "Installed crew's part" "$OUT/live.txt"; then echo "unexpected cluster install"; exit 1; fi
  }
  check 06-after after
  # 7. Start Crew and open Studio (local only), then stop it
  serve() {
    set -e
    (wicked-crew serve > "$OUT/serve.txt" 2>&1 & echo $! > "$OUT/serve.pid")
    for _ in $(seq 1 60); do
      url=$(grep -Eo 'http://(127\.0\.0\.1|localhost):[0-9]+[^ ]*' "$OUT/serve.txt" | head -1 || true)
      [ -z "$url" ] && url=http://127.0.0.1:7701/   # Crew's default port
      [ -n "$url" ] && curl -fsS -o "$OUT/studio.html" -w '%{http_code}\n' "$url" && break
      sleep 2
    done
    kill "$(cat "$OUT/serve.pid")" 2>/dev/null || true
    test -s "$OUT/studio.html"
  }
  check 07-serve-and-studio serve
fi

if [ "$PART" = picker ]; then
  # 4. The real picker in a terminal: custom, all eight ('a'), proceed, one agent (the first row), defaults for uv/Python
  pick() { set -e; /usr/bin/expect "$IN/picker.exp" "$OUT/picker.txt"; }
  check 04-picker-all-eight pick
  picked() {
    set -e
    perl -pe 's/\e\[[0-9;?]*[A-Za-z]//g; s/\r//g' "$OUT/picker.txt" > "$OUT/picker.plain.txt"
    for n in "Wicked Estate" "Wicked Bus" "Wicked Vault" "Wicked Garden" "Wicked Interactive" "Wicked Studio" "Wicked Crew" "Wicked Core"; do
      grep -q "+ $n" "$OUT/picker.plain.txt"
    done
    if grep -q "Auto-added dependencies" "$OUT/picker.plain.txt"; then echo "a chosen product was auto-added"; exit 1; fi
    test "$(wicked-crew --version | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -1)" = "$EXPECT_CREW"
    wicked-installer status > "$OUT/status.txt" 2>&1 || true
  }
  check 05-all-eight-installed picked
fi

echo "FAILS=$FAILS" | tee -a "$LOG"
[ "$FAILS" -eq 0 ]
