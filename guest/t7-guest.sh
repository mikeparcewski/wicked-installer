#!/usr/bin/env bash
# T7 (and T9 names on Linux): clean install of the packed installer, no cluster.
# Runs on a GitHub-hosted runner (macOS arm64 or Linux x86_64; the workflow provides Node, SKIP_NODE=1)
# or in a local tart guest (marker WICKED_TART_GUEST=1, macOS arm64; installs a pinned Node).
# Use: t7-guest.sh <part: names|picker> <in folder> <out folder>
# Inputs in <in>: wicked-installer-0.11.10.tgz, expected.env, picker.exp. No accounts, no sign-ins.
# Each step stops the script on its first failing command; every assertion is an explicit test.
set -uo pipefail
shopt -s inherit_errexit || { echo "needs bash 4.4 or newer"; exit 2; }
PART=$1; IN=$2; OUT=$3
mkdir -p "$OUT"; LOG=$OUT/steps.txt; : > "$LOG"
# Uploaded files must not carry a sign-in link or token.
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
  if [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ]; then
    { [ "${RUNNER_OS:-}" = macOS ] && [ "$s" = Darwin ] && [ "$m" = arm64 ]; } && exit 0
    { [ "${RUNNER_OS:-}" = Linux ] && [ "$s" = Linux ] && [ "$m" = x86_64 ]; } && exit 0
    exit 1
  fi
  [ "${WICKED_TART_GUEST:-}" = 1 ] && [ "$s" = Darwin ] && [ "$m" = arm64 ] && exit 0
  exit 1
}
( platform ) || { echo "refusing: only a GitHub-hosted runner (macOS arm64, Linux x86_64) or a marked tart guest" | tee -a "$LOG"; exit 2; }
# Plain text for every output the steps match: chalk 5.6.2 (supports-color) gives level 0 for FORCE_COLOR=0.
# Without it, output to a file is already plain (non-TTY check before the CI check); this makes it explicit.
# The picker runs in a real terminal and keeps its own setting (see pick).
export FORCE_COLOR=0
# shellcheck disable=SC1091
. "$IN/expected.env"
{ sw_vers 2>/dev/null || cat /etc/os-release; uname -sm; date -u; } > "$OUT/platform.txt"
if [ "${SKIP_NODE:-}" = 1 ]; then export PATH="$HOME/.local/bin:$PATH"; else export PATH="$HOME/node/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin"; fi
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

served() {   # what npm serves right now must be what the release lead expects
  local p v n want
  for p in wicked-crew:EXPECT_CREW wicked-garden:EXPECT_GARDEN wicked-vault:EXPECT_VAULT; do
    n=${p#*:}; want=${!n}
    v=$(npm view "${p%%:*}" version) || exit 1
    echo "${p%%:*} $v" >> "$OUT/served.txt"
    [ -n "$want" ] && [ "$v" = "$want" ] || { echo "${p%%:*} is $v, expected $want"; exit 1; }
  done
  for p in wicked-bus wicked-interactive wicked-installer; do v=$(npm view "$p" version) || exit 1; echo "$p $v (recorded)" >> "$OUT/served.txt"; done
}
check 02-served served

installer() {
  echo "$TGZ_SHA256  $IN/wicked-installer-0.11.10.tgz" | shasum -a 256 -c - || exit 1
  npm install -g "$IN/wicked-installer-0.11.10.tgz" || exit 1
  local v; v=$(wicked-installer --version) || exit 1
  [ "$(printf %s "$v" | tr -d '[:space:]v')" = 0.11.10 ] || { echo "installer version $v"; exit 1; }
}
check 03-installer installer

if [ "$PART" = names ]; then
  dry() {
    wicked-installer install wicked-studio wicked-crew --dry-run > "$OUT/dry.txt" 2>&1 || exit 1
    local n
    for n in "Wicked Estate" "Wicked Vault" "Wicked Garden" "Wicked Studio" "Wicked Crew"; do
      [ "$(grep -c "^→ $n \[dry-run\]\$" "$OUT/dry.txt")" = 1 ] || { echo "$n not planned exactly once"; exit 1; }
    done
    [ "$(grep -c '^→ ' "$OUT/dry.txt")" = 5 ] || { echo "not exactly five products planned"; exit 1; }
    grep -q "Would install uv with" "$OUT/dry.txt" || exit 1
    # The cluster step is announced exactly when kubectl is on the PATH (hosted Linux runners have it).
    local announced; announced=$(grep -c "^Would install crew's part" "$OUT/dry.txt" || true)
    if command -v kubectl > /dev/null; then [ "$announced" = 1 ] || exit 1; else [ "$announced" = 0 ] || exit 1; fi
    [ ! -e "$HOME/.wicked-crew" ] || { echo "the dry run wrote ~/.wicked-crew"; exit 1; }
  }
  check 04-dry-run dry
  # names-diag.txt (published): the live install's exit code and bounded failure classes (fixed words, counts).
  live() {
    local rc=0
    wicked-installer install wicked-studio wicked-crew > "$OUT/live.txt" 2>&1 || rc=$?
    { echo "installer-exit $rc"; fail_classes "$OUT/live.txt"; } > "$OUT/names-diag.txt"
    [ "$rc" = 0 ] || { echo "failed-check installer-exit" >> "$OUT/names-diag.txt"; exit 1; }
  }
  check 05-live live
  after() {
    status "$OUT/status.txt" wicked-crew wicked-vault wicked-estate || exit 1
    npm ls -g --depth=0 > "$OUT/npm-global.txt" 2>&1 || exit 1
    [ "$(crew_version)" = "$EXPECT_CREW" ] || exit 1
    grep -q "wicked-vault@$EXPECT_VAULT" "$OUT/npm-global.txt" || exit 1
    [ -x "$HOME/.local/bin/wicked-estate" ] || exit 1
    "$HOME/.local/bin/wicked-estate" --version || exit 1
    command -v uv || exit 1
    # No cluster here: never installed; the reason is one of the installer's two no-cluster messages.
    grep -Eq "^(No local Kubernetes yet|Kubernetes for crew is not ready)" "$OUT/live.txt" || exit 1
    [ "$(grep -c "^Installed crew's part" "$OUT/live.txt" || true)" = 0 ] || exit 1
  }
  check 06-after after
  studio() {   # Crew serves its bundled Studio: diagnostics names the bundle, and the page loads
    RAW=$(mktemp) || exit 1          # raw daemon output stays outside $OUT (may hold a sign-in link)
    wicked-crew serve > "$RAW" 2>&1 &
    PID=$!
    trap 'kill "$PID" 2>/dev/null; sed -E "s/([?&#](token|access_token|code|key|auth|secret|session|signin|t)=)[^[:space:]&\"#]+/\1REDACTED/g" "$RAW" > "$OUT/serve.redacted.txt"; rm -f "$RAW"' EXIT
    local up=0
    for _ in $(seq 1 60); do
      if curl -fsS -o "$OUT/diagnostics.json" http://127.0.0.1:7701/api/v1/diagnostics; then up=1; break; fi
      sleep 2
    done
    [ "$up" = 1 ] || { echo "daemon did not answer"; exit 1; }
    # Crew reports both under `components` (GET /api/v1/diagnostics: components.crew, components.studioBundle).
    node -e 'const c=JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).components; if (c == null || c.studioBundle == null) { console.error("no components.studioBundle"); process.exit(1) } console.log("crew", c.crew, "studioBundle", JSON.stringify(c.studioBundle))' "$OUT/diagnostics.json" || exit 1
    local code; code=$(curl -sS -o "$OUT/studio.html" -w '%{http_code}' http://127.0.0.1:7701/) || exit 1
    [ "$code" = 200 ] || { echo "Studio page answered $code"; exit 1; }
    [ -s "$OUT/studio.html" ] || exit 1
  }
  check 07-studio studio
fi

if [ "$PART" = picker ]; then
  # picker-diag.txt (published): picker.exp's status (fixed words: last prompt, how it ended, exit code) and counts of
  # fixed installer phrases in the transcript; never the transcript's text.
  pick() {
    local rc=0 D=$OUT/picker-diag.txt t
    env -u FORCE_COLOR /usr/bin/expect "$IN/picker.exp" "$OUT/picker.raw.txt" "$OUT/picker.status" || rc=$?   # unchanged keystrokes
    t=$(perl -pe 's/\e\[[0-9;?]*[A-Za-z]//g; s/\r//g' "$OUT/picker.raw.txt" 2>/dev/null) || t=""
    c() { grep -cF -- "$1" <<<"$t" || true; }
    {
      echo "expect-exit $rc"
      grep -E '^picker-(last-prompt|end|exit) [a-z0-9-]+$' "$OUT/picker.status" 2>/dev/null || echo "picker-status missing"
      echo "installing-into $(c 'Installing into')"
      echo "one-or-more-failed $(c 'One or more installations failed')"
      echo "garden-step-failed $(c 'wicked-garden step for crew failed')"
      echo "uv-question $(c 'needs uv, which is not installed')"
      echo "python-question $(c 'with uv now')"
      echo "cross-marks $(grep -c '✗' <<<"$t" || true)"
      echo "done-line $(c 'Done!')"
      echo "not-done-line $(c 'Not done:')"
      echo "pending-line $(c "can't run jobs yet")"
      fail_classes "$OUT/picker.raw.txt"
    } > "$D"
    [ "$rc" = 0 ] || { echo "failed-check expect-exit" >> "$D"; exit 1; }
  }
  check 04-picker-all-eight pick
  picked() {
    perl -pe 's/\e\[[0-9;?]*[A-Za-z]//g; s/\r//g' "$OUT/picker.raw.txt" > "$OUT/picker.txt" || exit 1
    rm -f "$OUT/picker.raw.txt"
    local n
    for n in "Wicked Estate" "Wicked Bus" "Wicked Vault" "Wicked Garden" "Wicked Interactive" "Wicked Studio" "Wicked Crew" "Wicked Core"; do
      grep -q "+ $n" "$OUT/picker.txt" || { echo "$n not chosen"; exit 1; }
    done
    if grep -q "Auto-added dependencies" "$OUT/picker.txt"; then echo "a chosen product was auto-added"; exit 1; fi
    [ "$(crew_version)" = "$EXPECT_CREW" ] || exit 1
    status "$OUT/status.txt" wicked-estate wicked-bus wicked-vault wicked-interactive wicked-crew || exit 1
  }
  check 05-all-eight-installed picked
fi
redact
echo "ALL PASSED" | tee -a "$LOG"
