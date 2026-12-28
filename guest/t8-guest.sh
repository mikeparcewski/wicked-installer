#!/bin/bash
# T8 inside a fresh macOS guest (no cluster, no accounts). Started by run-guest.sh through `tart exec`.
# Use: t8-guest.sh <part: fault|over-crew> <in folder (read-only)> <out folder (read-write)>
#   fault:     0.11.9 with Studio+Crew leaves Crew out; 0.11.10 status shows it missing; 0.11.10 install adds it.
#   over-crew: first on the CURRENTLY SERVED Crew (EXPECT_CREW, checked online at run time): Crew installed alone,
#              its login service running, one seatless rule-evaluation run (the built-in `run-evals` schedule,
#              "run now") completed and recorded; then 0.11.10 install Studio+Crew; restart the service; the record
#              and the run are still there and the daemon reports the served version; a second run changes nothing.
#              Later, an older starting Crew: set START_CREW=<version> in expected.env and run over-crew in a new guest.
set -uo pipefail
PART=$1; IN=$2; OUT=$3
mkdir -p "$OUT"; LOG=$OUT/steps.txt; : > "$LOG"; FAILS=0
ok()  { echo "PASS $*" | tee -a "$LOG"; }
bad() { echo "FAIL $*" | tee -a "$LOG"; FAILS=$((FAILS+1)); }
# Each step runs in a subshell, so its set -e and exit stay inside it.
check(){ local name=$1; shift; if ( "$@" ) >> "$OUT/$name.log" 2>&1; then ok "$name"; else bad "$name (see $name.log)"; fi; }
# shellcheck disable=SC1091
. "$IN/expected.env"
export HOME=${HOME:-/Users/admin}
# On a hosted runner the workflow provides Node (SKIP_NODE=1) and its PATH is kept.
if [ "${SKIP_NODE:-}" = 1 ]; then export PATH="$HOME/.local/bin:$PATH"; else export PATH="$HOME/node/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"; fi
API=http://127.0.0.1:7701/api/v1
{ sw_vers 2>/dev/null || cat /etc/os-release; uname -m; date -u; } > "$OUT/guest.txt"

node_install() {
  set -e
  local f="node-v$NODE_VERSION-darwin-arm64.tar.gz" t; t=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" -o "$t/SHASUMS256.txt"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$f" -o "$t/$f"
  (cd "$t" && grep " $f\$" SHASUMS256.txt | shasum -a 256 -c -)
  mkdir -p "$HOME/node" && tar -xzf "$t/$f" -C "$HOME/node" --strip-components 1
  node --version
}
served() { set -e; v=$(npm view wicked-crew version); echo "served wicked-crew $v"; test "$v" = "$EXPECT_CREW"; npm view wicked-installer dist-tags --json; }
tgz_ok() { echo "$TGZ_SHA256  $IN/wicked-installer-0.11.10.tgz" | shasum -a 256 -c -; }
crew_version() { wicked-crew --version | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -1; }
if [ "${SKIP_NODE:-}" = 1 ]; then check 01-node node --version; else check 01-node node_install; fi
check 02-served served
check 03-tgz tgz_ok
[ "$FAILS" -eq 0 ] || { echo "FAILS=$FAILS" | tee -a "$LOG"; exit 1; }

if [ "$PART" = fault ]; then
  old() {
    set -e
    npx -y wicked-installer@0.11.9 install wicked-studio wicked-crew > "$OUT/0119.txt" 2>&1 || true
    if command -v wicked-crew; then echo "0.11.9 installed Crew: the fault did not show"; exit 1; fi
    echo "0.11.9 left Crew out, as expected"
  }
  check 04-0119-leaves-crew-out old
  repair() {
    set -e
    npm install -g "$IN/wicked-installer-0.11.10.tgz"
    wicked-installer status > "$OUT/status-before.txt" 2>&1 || true
    wicked-installer install wicked-studio wicked-crew > "$OUT/0111x.txt" 2>&1
    test "$(crew_version)" = "$EXPECT_CREW"
    wicked-installer status > "$OUT/status-after.txt" 2>&1 || true
  }
  check 05-01110-adds-crew repair
fi

if [ "$PART" = over-crew ]; then
  daemon_version() { curl -fsS "$API/diagnostics" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).crew))'; }
  wait_daemon() { for _ in $(seq 1 90); do curl -fsS -o /dev/null "$API/diagnostics" && return 0; sleep 2; done; return 1; }
  restart() { launchctl kickstart -k "gui/$(id -u)/com.wickedagile.wicked-crew"; sleep 3; wait_daemon; }
  snapshot() { # snapshot <tag>
    curl -fsS "$API/schedules" > "$OUT/schedules-$1.json"
    curl -fsS "$API/testing/default-evals" > "$OUT/evals-$1.json"
    npm ls -g --depth=0 > "$OUT/npm-global-$1.txt" 2>&1 || true
    ls -la "$HOME/.wicked-crew" > "$OUT/crew-home-$1.txt" 2>&1 || true
  }
  one_round() { # one_round <starting crew version> <tag>
    local start=$1 tag=$2
    s1() {
      set -e
      npm install -g "wicked-crew@$start"
      test "$(crew_version)" = "$start"
      wicked-crew serve --install-service > "$OUT/$tag-service.txt" 2>&1
      wait_daemon
      test "$(daemon_version)" = "$start"
    }
    check "$tag-10-crew-and-service" s1
    s2() {
      set -e
      curl -fsS -X POST -H 'content-type: application/json' -d '{}' "$API/schedules/run-evals/run" | tee "$OUT/$tag-run.json"
      run=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).runId)' "$OUT/$tag-run.json")
      echo "$run" > "$OUT/$tag-runid.txt"
      for _ in $(seq 1 120); do   # up to 20 minutes
        outcome=$(curl -fsS "$API/schedules" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const a=(j.schedules??j).find(x=>x.id==="run-evals");console.log(a?.lastRunId===process.argv[1]?(a.lastOutcome??""):"")})' "$run")
        [ "$outcome" = completed ] && break
        case "$outcome" in failed|cancelled) echo "run-evals ended $outcome"; exit 1;; esac
        sleep 10
      done
      test "$outcome" = completed
      wicked-crew status --run "$run" > "$OUT/$tag-status-run.txt" 2>&1
      snapshot "$tag-before"
      test "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log((j.runs??j).length>0)' "$OUT/evals-$tag-before.json")" = true
    }
    check "$tag-11-seatless-run-evals-completed" s2
    s3() {
      set -e
      npm install -g "$IN/wicked-installer-0.11.10.tgz"
      wicked-installer install wicked-studio wicked-crew > "$OUT/$tag-0111x.txt" 2>&1
      test "$(crew_version)" = "$EXPECT_CREW"
      restart
      test "$(daemon_version)" = "$EXPECT_CREW"
      snapshot "$tag-after"
      cmp "$OUT/evals-$tag-before.json" "$OUT/evals-$tag-after.json"
      grep -q "$(cat "$OUT/$tag-runid.txt")" "$OUT/schedules-$tag-after.json"
      wicked-crew status --run "$(cat "$OUT/$tag-runid.txt")" > "$OUT/$tag-status-run-after.txt" 2>&1
    }
    check "$tag-12-update-keeps-history" s3
    s4() {
      set -e
      wicked-installer install wicked-studio wicked-crew > "$OUT/$tag-0111x-again.txt" 2>&1
      restart
      snapshot "$tag-again"
      cmp "$OUT/npm-global-$tag-after.txt" "$OUT/npm-global-$tag-again.txt"
      cmp "$OUT/evals-$tag-after.json" "$OUT/evals-$tag-again.json"
      test "$(daemon_version)" = "$EXPECT_CREW"
    }
    check "$tag-13-second-run-changes-nothing" s4
  }
  one_round "${START_CREW:-$EXPECT_CREW}" "crew-${START_CREW:-$EXPECT_CREW}"
fi

echo "FAILS=$FAILS" | tee -a "$LOG"
[ "$FAILS" -eq 0 ]
