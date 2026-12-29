#!/usr/bin/env bash
# T8 (update): GitHub-hosted macOS arm64 runner (SKIP_NODE=1) or a marked tart guest (WICKED_TART_GUEST=1). No accounts.
# Use: t8-guest.sh <part: fault|over-crew> <in folder> <out folder>
#   fault:     0.11.9 with Studio+Crew runs to its normal end (exit 0) and leaves Crew out; 0.11.10 status, then
#              install adds Crew at the served version.
#   over-crew: on the CURRENTLY SERVED Crew (START_CREW empty = EXPECT_CREW, checked online): Crew alone, its login
#              service, one seatless `run-evals` run completed and recorded; then 0.11.10 install Studio+Crew;
#              service restart; the record and run still there; the daemon reports the served version; a second
#              run changes nothing. Later, an older start: set START_CREW and run again on a new machine.
# Each step stops the script on its first failing command; every assertion is an explicit test.
set -uo pipefail
shopt -s inherit_errexit || { echo "needs bash 4.4 or newer"; exit 2; }
PART=$1; IN=$2; OUT=$3
mkdir -p "$OUT"; LOG=$OUT/steps.txt; : > "$LOG"
redact() {
  local f
  while IFS= read -r -d '' f; do
    sed -E -i.bak 's/([?&#](token|access_token|code|key|auth|secret|session|signin|t)=)[^[:space:]&"#]+/\1REDACTED/g; s/(Bearer )[A-Za-z0-9._~+\/=-]+/\1REDACTED/g' "$f" && rm -f "$f.bak"
  done < <(find "$OUT" -type f -print0)
}
# --- check begin
# check <name> <function>: runs as a plain command (never under if, ||, &&), so set -e holds inside;
# its exit code decides; the first failure stops the whole script.
check() {
  local name=$1; shift
  [ $# -gt 0 ] || { echo "check $name: no command given" | tee -a "$LOG"; exit 2; }
  ( set -e; "$@" ) >> "$OUT/$name.log" 2>&1
  local rc=$?
  if [ "$rc" -ne 0 ]; then echo "FAIL $name (exit $rc, see $name.log)" | tee -a "$LOG"; echo "STOPPED" | tee -a "$LOG"; redact; exit 1; fi
  echo "PASS $name" | tee -a "$LOG"
}
# --- check end
platform() {
  local s m; s=$(uname -s) || exit 1; m=$(uname -m) || exit 1
  [ "$s" = Darwin ] && [ "$m" = arm64 ] || exit 1
  [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] && [ "${RUNNER_OS:-}" = macOS ] && exit 0
  [ "${WICKED_TART_GUEST:-}" = 1 ] && exit 0
  exit 1
}
( platform ) || { echo "refusing: only a GitHub-hosted macOS arm64 runner or a marked tart guest" | tee -a "$LOG"; exit 2; }
# Plain text for every output the steps match: chalk 5.6.2 (supports-color) gives level 0 for FORCE_COLOR=0.
# Without it, output to a file is already plain (non-TTY check before the CI check); this makes it explicit.
# The picker runs in a real terminal and keeps its own setting (see pick).
export FORCE_COLOR=0
# shellcheck disable=SC1091
. "$IN/expected.env"
{ sw_vers; uname -sm; date -u; } > "$OUT/platform.txt"
if [ "${SKIP_NODE:-}" = 1 ]; then export PATH="$HOME/.local/bin:$PATH"; else export PATH="$HOME/node/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"; fi
API=http://127.0.0.1:7701/api/v1
# fail_classes <transcript>: bounded failure classes for a published *-diag.txt (fixed words and counts only, never text).
# Classes come from the installer's own fixed messages; "failed-class <product> <class> <n>" names the product id when
# the class line mentions it as a whole word. HTTP statuses are counted; npm error codes only in npm's own anchored form
# (^npm error code E…$, at most 24 characters). Bytes, not characters: invalid UTF-8 lines still count (LC_ALL=C grep -a).
fail_classes() {
  local t p id k line n
  local -A cnt=() pc=()
  t=$(LC_ALL=C perl -pe 's/\e\[[0-9;?]*[A-Za-z]//g; s/\r//g; s/\0//g' "$1" 2>/dev/null) || t=""
  for p in "release-api|could not read the " "download|could not download " "checksum|sha256 mismatch" "checksum-missing|cannot be verified" \
           "extract|could not extract " "permission|could not write to " "permission|EACCES" "permission|ermission denied" \
           "missing-cargo|cargo not found" "missing-tool|command not found" "missing-tool|ENOENT" "timeout|did not finish" \
           "path|add it to PATH" "exit-code|exited with code" "exit-code|exit code"; do
    k=${p%%|*}; n=$(LC_ALL=C grep -acF -- "${p#*|}" <<<"$t" || true); cnt[$k]=$(( ${cnt[$k]:-0} + n ))
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      for id in wicked-estate wicked-bus wicked-vault wicked-garden wicked-interactive wicked-studio wicked-crew wicked-core uv; do
        if LC_ALL=C grep -aqE -- "(^|[^A-Za-z0-9_-])${id}([^A-Za-z0-9_-]|$)" <<<"$line"; then pc["$id $k"]=$(( ${pc["$id $k"]:-0} + 1 )); fi
      done
    done <<< "$(LC_ALL=C grep -aF -- "${p#*|}" <<<"$t" || true)"
  done
  for k in release-api download checksum checksum-missing extract permission missing-cargo missing-tool timeout path exit-code; do echo "class $k ${cnt[$k]:-0}"; done
  for k in "${!pc[@]}"; do echo "failed-class $k ${pc[$k]}"; done | LC_ALL=C sort
  for n in 401 403 404 408 429 500 502 503 504; do echo "http-$n $(LC_ALL=C grep -acF -- "HTTP $n" <<<"$t" || true)"; done
  for p in "Wicked Estate" "Wicked Bus" "Wicked Vault" "Wicked Garden" "Wicked Interactive" "Wicked Studio" "Wicked Crew" "Wicked Core"; do
    id=$(tr 'A-Z ' 'a-z-' <<<"$p"); echo "failed-mark $id $(LC_ALL=C grep -aF -- "$p" <<<"$t" | LC_ALL=C grep -acF '✗' || true)"
  done
  LC_ALL=C grep -aoE '^npm (error|ERR!) code E[A-Z0-9_]{1,24}$' <<<"$t" | awk '{print "npm-error-code", $NF}' | LC_ALL=C sort -u | head -5 || true
}
crew_version() { local v; v=$(wicked-crew --version) || return 1; [[ $v =~ ([0-9]+\.[0-9]+\.[0-9]+) ]] || return 1; echo "${BASH_REMATCH[1]}"; }
# status <file> <id...>: `wicked-installer status` exits 1 when wicked-garden is on no host (expected on a runner
# without Claude Code; src/index.ts runStatus sets exitCode 1 then). Record the code; judge the content:
# exit 0, or exit 1 with that one stated reason and nothing broken; every given id listed as installed.
status() {
  local file=$1; shift; local rc=0 id
  wicked-installer status > "$file" 2>&1 || rc=$?
  echo "status exit $rc" >> "$file.exit"
  case "$rc" in
    0) ;;
    1) grep -q '^wicked-garden: .*not installed on any host' "$file" || { echo "status exit 1 for another reason"; return 1; }
       local body; body=$(sed 's/  (status exits 1 when it is installed on no host, or broken on any)//' "$file") || return 1   # drop the hint text
       if grep -qiE 'broken|unreadable|partially registered' <<<"$body"; then echo "status reports a broken install"; return 1; fi ;;
    *) echo "status exit $rc"; return 1 ;;
  esac
  for id in "$@"; do grep -Eq "^  ✓ installed( \(bundled\))?  $id( |\$)" "$file" || { echo "$id not listed as installed"; return 1; }; done
}
jget() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=new Function("j","return ("+process.argv[1]+")")(j);console.log(typeof v==="object"?JSON.stringify(v):String(v))})' "$1"; }

node_step() {
  if [ "${SKIP_NODE:-}" = 1 ]; then
    [ "$(node --version)" = "v${RUN_NODE:?RUN_NODE not set}" ] || { echo "node is $(node --version), expected v$RUN_NODE"; exit 1; }
    return 0
  fi
  local f="node-v$NODE_VERSION-darwin-arm64.tar.gz" t; t=$(mktemp -d) || exit 1
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" -o "$t/SHASUMS256.txt" || exit 1
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$f" -o "$t/$f" || exit 1
  grep " $f\$" "$t/SHASUMS256.txt" > "$t/one.txt" || exit 1
  (cd "$t" && shasum -a 256 -c one.txt) || exit 1
  mkdir -p "$HOME/node" || exit 1
  tar -xzf "$t/$f" -C "$HOME/node" --strip-components 1 || exit 1
  [ "$(node --version)" = "v$NODE_VERSION" ] || exit 1
}
check 01-node node_step
served() {
  local v; v=$(npm view wicked-crew version) || exit 1
  echo "served wicked-crew $v" | tee "$OUT/served.txt"
  [ -n "$EXPECT_CREW" ] && [ "$v" = "$EXPECT_CREW" ] || { echo "expected $EXPECT_CREW"; exit 1; }
  npm view wicked-installer dist-tags --json >> "$OUT/served.txt" || exit 1
}
check 02-served served
tgz() { echo "$TGZ_SHA256  $IN/wicked-installer-0.11.10.tgz" | shasum -a 256 -c - || exit 1; }
check 03-tgz tgz

if [ "$PART" = fault ]; then
  # old-diag.txt (published): the 0.11.9 exit code, each of the four conditions measured, counts of fixed phrases and
  # npm's own error codes (upper-case words); never 0119.txt's text.
  old() {
    local rc=0 D=$OUT/old-diag.txt studio crew onpath=no f=$OUT/0119.txt
    npx -y wicked-installer@0.11.9 install wicked-studio wicked-crew > "$f" 2>&1 || rc=$?
    echo "0.11.9 exit $rc"
    studio=$(grep -c '^→ Wicked Studio' "$f" || true)
    crew=$(grep -c '^→ Wicked Crew' "$f" || true)
    if command -v wicked-crew > /dev/null; then onpath=yes; fi
    c() { grep -cF -- "$1" "$f" || true; }
    {
      echo "installer-0119-exit $rc"
      echo "studio-planned $studio"
      echo "crew-planned $crew"
      echo "crew-on-path $onpath"
      echo "lines $(wc -l < "$f" | tr -d ' ')"
      echo "planned-any $(grep -c '^→ ' "$f" || true)"
      echo "unknown-products $(c 'Unknown products')"
      echo "adding-dependencies $(c 'Adding required dependencies')"
      echo "installations-failed $(c 'installation(s) failed')"
      echo "garden-step-failed $(c 'wicked-garden step for crew failed')"
      echo "uv-mentioned $(c 'uv')"
      echo "pairing-mentioned $(c 'pairing')"
      echo "manual-required $(c 'Manual installation required')"
      echo "npm-error-lines $(grep -c '^npm error' "$f" || true)"
      LC_ALL=C grep -aoE '^npm (error|ERR!) code E[A-Z0-9_]{1,24}$' "$f" | awk '{print "npm-error-code", $NF}' | LC_ALL=C sort -u | head -5 || true
      fail_classes "$f"
    } > "$D"
    [ "$rc" = 0 ] || { echo "failed-check installer-exit" >> "$D"; echo "0.11.9 did not run to its normal end"; exit 1; }
    [ "$studio" = 1 ] || { echo "failed-check studio-planned-once" >> "$D"; echo "Studio not planned"; exit 1; }
    [ "$crew" = 0 ] || { echo "failed-check crew-not-planned" >> "$D"; echo "0.11.9 planned Crew: the fault did not show"; exit 1; }
    [ "$onpath" = no ] || { echo "failed-check crew-not-on-path" >> "$D"; command -v wicked-crew; echo "Crew is installed: the fault did not show"; exit 1; }
    echo "0.11.9 ended normally and left Crew out"
  }
  check 04-0119-ends-normally-without-crew old
  repair() {
    npm install -g "$IN/wicked-installer-0.11.10.tgz" || exit 1
    status "$OUT/status-before.txt" || exit 1
    if grep -Eq '^  ✓ installed  wicked-crew( |$)' "$OUT/status-before.txt"; then echo "status lists Crew as installed before the repair"; exit 1; fi
    wicked-installer install wicked-studio wicked-crew > "$OUT/0111x.txt" 2>&1 || exit 1
    [ "$(grep -c '^→ Wicked Crew' "$OUT/0111x.txt")" = 1 ] || exit 1
    [ "$(crew_version)" = "$EXPECT_CREW" ] || { echo "Crew is not at $EXPECT_CREW"; exit 1; }
    status "$OUT/status-after.txt" wicked-crew || exit 1
  }
  check 05-01110-adds-crew repair
fi

if [ "$PART" = over-crew ]; then
  START=${START_CREW:-$EXPECT_CREW}
  # crew 0.28.7's GET /api/v1/diagnostics reports its version at components.crew (dist/api/routes.js:2231), not at j.crew
  daemon_version() { local d; d=$(curl -fsS "$API/diagnostics") || return 1; jget 'j.components.crew' <<<"$d"; }
  wait_daemon() { local i; for i in $(seq 1 90); do if curl -fsS -o /dev/null "$API/diagnostics"; then return 0; fi; sleep 2; done; return 1; }
  restart() { launchctl kickstart -k "gui/$(id -u)/com.wickedagile.wicked-crew" || return 1; sleep 3; wait_daemon; }
  snapshot() { # snapshot <tag>: each read must succeed
    curl -fsS "$API/schedules" > "$OUT/schedules-$1.json" || return 1
    curl -fsS "$API/testing/default-evals" > "$OUT/evals-$1.json" || return 1
    npm ls -g --depth=0 > "$OUT/npm-global-$1.txt" 2>&1 || return 1
  }
  # service-diag.txt (published): which s1 sub-step failed and why, as fixed words and counts only (no paths, no text).
  s1() {
    local D=$OUT/service-diag.txt rc=0 v code i reached=no p
    local -A http=()
    : > "$D"
    sd() { echo "$*" >> "$D"; }
    if launchctl print "gui/$(id -u)" > /dev/null 2>&1; then sd "launchctl-gui-domain yes"; else sd "launchctl-gui-domain no"; fi
    npm install -g "wicked-crew@$START" > "$OUT/npm-crew.txt" 2>&1 || rc=$?
    cat "$OUT/npm-crew.txt"
    sd "npm-exit $rc"
    LC_ALL=C grep -aoE '^npm (error|ERR!) code E[A-Z0-9_]{1,24}$' "$OUT/npm-crew.txt" | awk '{print "npm-error-code", $NF}' | LC_ALL=C sort -u | head -5 >> "$D" || true
    [ "$rc" = 0 ] || { sd "failed-substep npm-install"; exit 1; }
    v=$(crew_version) || v=""
    if [ -n "$v" ] && [ "$v" = "$START" ]; then sd "crew-version match"; else sd "crew-version mismatch"; sd "failed-substep crew-version"; exit 1; fi
    rc=0; wicked-crew serve --install-service > "$OUT/service.txt" 2>&1 || rc=$?
    sd "service-install-exit $rc"
    for p in "installed|login service installed" "refused-npx-cache|runs from the npx cache" "refused-credential|serve options carry a credential" \
             "port-held|is already held by" "launchctl-failed|launchctl bootstrap" "launchctl-failed|launchctl bootout" "cmd-failed|failed (exit" \
             "bootstrap-error|Bootstrap failed" "domain-missing|Could not find domain" "domain-unsupported|Domain does not support" \
             "io-error|Input/output error" "permission|Operation not permitted" "permission|ermission denied" "not-found|No such file" \
             "already-loaded|already loaded" "already-loaded|already bootstrapped" "already-loaded|Service is already" \
             "disabled|is disabled" "systemd-missing|systemd is not running"; do
      echo "service-class ${p%%|*} $(LC_ALL=C grep -acF -- "${p#*|}" "$OUT/service.txt" || true)"
    done | awk '{k=$1" "$2; c[k]+=$3} END {for (k in c) print k, c[k]}' | LC_ALL=C sort >> "$D"
    [ "$rc" = 0 ] || { sd "failed-substep service-install"; exit 1; }
    for i in $(seq 1 90); do
      code=$(curl -s -o /dev/null -w '%{http_code}' "$API/diagnostics" 2>/dev/null) || code=${code:-000}
      [[ "$code" =~ ^[0-9]{3}$ ]] || code=000
      http[$code]=$(( ${http[$code]:-0} + 1 ))
      if [ "${code:0:1}" = 2 ]; then reached=yes; break; fi
      sleep 2
    done
    sd "wait-daemon-reached $reached"
    sd "wait-daemon-attempts $i"
    for code in "${!http[@]}"; do echo "wait-http-$code ${http[$code]}"; done | LC_ALL=C sort >> "$D"
    [ "$reached" = yes ] || { sd "failed-substep wait-daemon"; echo "daemon did not answer"; exit 1; }
    # the field H8's harness read (j.crew), as a shape only: shows whether the old check could ever have matched
    v=$(curl -fsS "$API/diagnostics" 2>/dev/null | jget 'j.crew' 2>/dev/null) || v=""
    case "$v" in "") sd "toplevel-crew-shape empty" ;; undefined|null) sd "toplevel-crew-shape undefined" ;; *) sd "toplevel-crew-shape present" ;; esac
    v=$(daemon_version) || v=""
    # shape class only, never the raw value: semver | undefined | empty | other
    case "$v" in "") sd "daemon-version-shape empty" ;; undefined|null) sd "daemon-version-shape undefined" ;;
      *) if [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then sd "daemon-version-shape semver"; else sd "daemon-version-shape other"; fi ;; esac
    if [ -n "$v" ] && [ "$v" = "$START" ]; then sd "daemon-version match"; else sd "daemon-version mismatch"; sd "failed-substep daemon-version"; echo "daemon reports a version other than $START"; exit 1; fi
  }
  check 10-crew-and-service s1
  s2() {
    local resp run outcome="" i sch
    resp=$(curl -fsS -X POST -H 'content-type: application/json' -d '{}' "$API/schedules/run-evals/run") || exit 1
    printf '%s\n' "$resp" > "$OUT/run.json"
    run=$(jget 'j.runId' <<<"$resp") || exit 1
    [ -n "$run" ] && [ "$run" != undefined ] || { echo "no runId"; exit 1; }
    echo "$run" > "$OUT/runid.txt"
    for i in $(seq 1 120); do   # up to 20 minutes
      sch=$(curl -fsS "$API/schedules") || exit 1
      outcome=$(jget "(j.schedules??j).find(x=>x.id===\"run-evals\")?.lastRunId===\"$run\" ? ((j.schedules??j).find(x=>x.id===\"run-evals\").lastOutcome??\"\") : \"\"" <<<"$sch") || exit 1
      [ "$outcome" = completed ] && break
      case "$outcome" in failed|cancelled) echo "run-evals ended $outcome"; exit 1;; esac
      sleep 10
    done
    [ "$outcome" = completed ] || { echo "run-evals not completed (last: $outcome)"; exit 1; }
    wicked-crew status --run "$run" > "$OUT/status-run-before.txt" 2>&1 || exit 1
    snapshot before || exit 1
    local count; count=$(jget '(j.runs??j).length' < "$OUT/evals-before.json") || exit 1
    [ "$count" -ge 1 ] || { echo "no eval record"; exit 1; }
  }
  check 11-seatless-run-evals-completed s2
  s3() {
    npm install -g "$IN/wicked-installer-0.11.10.tgz" || exit 1
    wicked-installer install wicked-studio wicked-crew > "$OUT/0111x.txt" 2>&1 || exit 1
    [ "$(crew_version)" = "$EXPECT_CREW" ] || exit 1
    restart || { echo "service restart failed"; exit 1; }
    [ "$(daemon_version)" = "$EXPECT_CREW" ] || { echo "daemon after restart reports $(daemon_version)"; exit 1; }
    snapshot after || exit 1
    cmp "$OUT/evals-before.json" "$OUT/evals-after.json" || { echo "eval history changed"; exit 1; }
    grep -qF "$(cat "$OUT/runid.txt")" "$OUT/schedules-after.json" || { echo "run id gone from schedules"; exit 1; }
    wicked-crew status --run "$(cat "$OUT/runid.txt")" > "$OUT/status-run-after.txt" 2>&1 || exit 1
  }
  check 12-update-keeps-history s3
  s4() {
    wicked-installer install wicked-studio wicked-crew > "$OUT/0111x-again.txt" 2>&1 || exit 1
    restart || exit 1
    snapshot again || exit 1
    cmp "$OUT/npm-global-after.txt" "$OUT/npm-global-again.txt" || { echo "global packages changed"; exit 1; }
    cmp "$OUT/evals-after.json" "$OUT/evals-again.json" || { echo "eval history changed"; exit 1; }
    [ "$(daemon_version)" = "$EXPECT_CREW" ] || exit 1
  }
  check 13-second-run-changes-nothing s4
fi
redact
echo "ALL PASSED" | tee -a "$LOG"
