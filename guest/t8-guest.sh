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
  # stage-diag.txt (published, allowlisted): for steps 11-13, which sub-check failed and why, as fixed words and numbers.
  # Never a response body or a value: HTTP codes, the response's top-level key names (from a fixed list), value classes,
  # poll counts, exit codes, and for an error message only fixed-phrase counts plus a 12-hex SHA-256 prefix.
  SD=$OUT/stage-diag.txt
  st() { echo "$*" >> "$SD"; }
  # http_to <method> <path> <body-file>: prints the HTTP status (000 when there was no answer); the body goes to the file
  http_to() { local code; if [ "$1" = POST ]; then code=$(curl -s -o "$3" -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' "$API$2" 2>/dev/null) || true
              else code=$(curl -s -o "$3" -w '%{http_code}' "$API$2" 2>/dev/null) || true; fi
              [[ "${code:-}" =~ ^[0-9]{3}$ ]] && printf '%s' "$code" || printf 000; }
  # keys_class <prefix> <file>: top-level JSON shape and which known keys are present (fixed words only)
  keys_class() { node -e '
    const fs=require("node:fs"); const p=process.argv[1], f=process.argv[2];
    let j; try { j=JSON.parse(fs.readFileSync(f,"utf8")); } catch { console.log(p+"-shape not-json"); process.exit(0); }
    const shape = Array.isArray(j) ? "array" : (j===null ? "null" : typeof j);
    console.log(p+"-shape "+shape);
    const known=["runId","schedule","schedules","runs","error","code","excluded","retryWith","id","lastRunId","lastOutcome","workflow","enabled"];
    if (shape==="object") for (const k of known) console.log(p+"-key "+k+" "+(Object.prototype.hasOwnProperty.call(j,k)?"yes":"no"));
    if (shape==="array") console.log(p+"-length "+Math.min(j.length,999));
  ' "$1" "$2" >> "$SD" 2>/dev/null || st "$1-shape unreadable"; }
  # error_class <prefix> <file>: the error message as fixed-phrase counts and a 12-hex digest, never its text
  error_class() { node -e '
    const fs=require("node:fs"), c=require("node:crypto"); const p=process.argv[1];
    let m=""; try { const j=JSON.parse(fs.readFileSync(process.argv[2],"utf8")); m=typeof j.error==="string"?j.error:""; } catch {}
    if (!m) { console.log(p+"-error none"); process.exit(0); }
    console.log(p+"-error-sha256 "+c.createHash("sha256").update(m).digest("hex").slice(0,12));
    console.log(p+"-error-length "+Math.min(m.length,9999));
    const phrases={cluster:/cluster/i,kubernetes:/kubernetes|k8s/i,seat:/seat/i,container:/container|runtime|docker/i,gateway:/gateway/i,
      "not-ready":/not ready|not available|unavailable/i,engine:/engine|wicked-core/i,estate:/estate/i,garden:/garden/i,uv:/\buv\b/i,
      agent:/agent|claude|codex/i,workflow:/workflow/i,timeout:/time ?out|timed out/i,permission:/permission|denied|refus/i,
      "no-such":/no such|not found|missing/i,busy:/busy|already running/i,review:/review/i};
    for (const [k,r] of Object.entries(phrases)) console.log(p+"-error-mentions "+k+" "+(r.test(m)?"yes":"no"));
  ' "$1" "$2" >> "$SD" 2>/dev/null || st "$1-error unreadable"; }
  # Prerequisites crew's skills need: uv (crew's declared need, registry.json "wicked-crew" daemon needs {kind: uv};
  # the installer provisions it, src/index.ts:67-78 + src/uv.ts:101), a supported Python (>= 3.10, as registry.json
  # declares for Garden's scripts) and Garden. Resolved from a given PATH: the shell PATH before boot, then the PATH the
  # service unit really carries (launchd plist EnvironmentVariables.PATH). Fixed words only; never a path or version string.
  PLIST=$HOME/Library/LaunchAgents/com.wickedagile.wicked-crew.plist
  service_path() { plutil -extract EnvironmentVariables.PATH raw -o - "$PLIST" 2>/dev/null; }
  prereqs() {  # prereqs <tag> <PATH value>: uv, python >= 3.10, wicked-crew, and the Garden beside that crew, resolved in <PATH>
    local tag=$1 P=$2 uvp py pyv crew real g gv okall=yes
    [ -n "$P" ] && st "prereq-$tag-path present" || { st "prereq-$tag-path absent"; st "failed-check prereq-$tag-path"; return 1; }
    uvp=$(PATH=$P command -v uv 2>/dev/null) || uvp=""
    if [ -n "$uvp" ] && PATH=$P uv --version > /dev/null 2>&1; then st "prereq-$tag-uv yes"; else st "prereq-$tag-uv no"; okall=no; fi
    py=$(PATH=$P command -v python3 2>/dev/null) || py=""
    pyv=$( [ -n "$py" ] && "$py" -c 'import sys; print("ok" if sys.version_info[:2] >= (3,10) else "old")' 2>/dev/null) || pyv=""
    case "$pyv" in ok) st "prereq-$tag-python supported" ;; old) st "prereq-$tag-python too-old"; okall=no ;; *) st "prereq-$tag-python absent"; okall=no ;; esac
    crew=$(PATH=$P command -v wicked-crew 2>/dev/null) || crew=""
    if [ -n "$crew" ]; then st "prereq-$tag-crew yes"; else st "prereq-$tag-crew no"; okall=no; fi
    # Garden as crew resolves it: the wicked-garden package beside the resolved wicked-crew package (npm global layout)
    gv=""
    if [ -n "$crew" ]; then
      real=$(node -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' "$crew" 2>/dev/null) || real=""
      g=$(node -e 'const p=require("node:path");let d=p.dirname(process.argv[1]);while(d!==p.dirname(d)&&p.basename(d)!=="wicked-crew")d=p.dirname(d);console.log(p.join(p.dirname(d),"wicked-garden"))' "$real" 2>/dev/null) || g=""
      gv=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version' "$g/package.json" 2>/dev/null) || gv=""
      [ -f "$g/.claude-plugin/plugin.json" ] || gv=""
    fi
    if [ -z "$gv" ]; then st "prereq-$tag-garden-beside-crew absent"; okall=no
    elif [ "$gv" = "$EXPECT_GARDEN" ]; then st "prereq-$tag-garden-beside-crew match"
    else st "prereq-$tag-garden-beside-crew mismatch"; okall=no; fi   # a fixed word: the version itself is never written
    if PATH=$P command -v wicked-garden > /dev/null 2>&1; then st "prereq-$tag-garden-launcher yes"; else st "prereq-$tag-garden-launcher no"; okall=no; fi
    [ "$okall" = yes ] || { st "failed-check prereq-$tag"; return 1; }
  }
  # Skills: crew launches nothing (run-evals included: base_skill_ref) without a skills root. The supported 0.28.7 setup is
  # Crew with its matching Garden; both are pinned (START, EXPECT_GARDEN). Checked before the daemon starts, and live on
  # /diagnostics after the start and after each restart. Recorded in stage-diag.txt as fixed words only (never paths).
  garden_installed() {  # garden_installed <tag>: the global wicked-garden is EXPECT_GARDEN and is a plugin root crew can load
    local root v pj=no
    root=$(npm root -g 2>/dev/null) || root=""
    v=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version' "$root/wicked-garden/package.json" 2>/dev/null) || v=""
    [ -f "$root/wicked-garden/.claude-plugin/plugin.json" ] && pj=yes
    if [ -z "$v" ]; then st "skills-$1-garden-version absent"; elif [ "$v" = "$EXPECT_GARDEN" ]; then st "skills-$1-garden-version match"; else st "skills-$1-garden-version mismatch"; fi
    st "skills-$1-garden-plugin-json $pj"
    [ -n "$v" ] && [ "$v" = "$EXPECT_GARDEN" ] && [ "$pj" = yes ] || { st "failed-check skills-$1-garden"; return 1; }
  }
  skills_live() {  # skills_live <tag>: /diagnostics skills.state must become "published" (publishing is waited out, 60 s)
    local i d state="" body=$OUT/diag-skills-$1.json
    for i in $(seq 1 30); do
      d=$(http_to GET /diagnostics "$body")
      state=$(jget '(j.skills&&j.skills.state)||""' < "$body" 2>/dev/null) || state=""
      if [ "$d" = 200 ] && [ "$state" != publishing ]; then break; fi
      sleep 2
    done
    st "skills-$1-diagnostics-http $d"; st "skills-$1-polls $i"
    case "$state" in published|publishing|fallback|blocked|config-error|disabled) st "skills-$1-state $state" ;; "") st "skills-$1-state absent" ;; *) st "skills-$1-state other" ;; esac
    node -e 'const j=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); const s=j.skills||{};
      console.log(process.argv[2]+"-root "+(s.root?"present":"absent"));
      console.log(process.argv[2]+"-base-skill "+(s.baseSkill?"present":"absent"));
      for (const k of [...new Set((s.findings||[]).map(f=>String(f&&f.kind||"")))].filter(k=>/^skills\.[a-z][a-z.-]{0,40}$/.test(k)).sort()) console.log(process.argv[2]+"-finding "+k);' \
      "$body" "skills-$1" >> "$SD" 2>/dev/null || st "skills-$1-shape unreadable"
    [ "$d" = 200 ] && [ "$state" = published ] || { st "failed-check skills-$1"; echo "crew skills not published ($1)"; return 1; }
  }
  # outcome_class <value>: crew 0.28.7's lastOutcome values (launching launched refused completed failed cancelled skipped),
  # empty, or other
  outcome_class() { case "$1" in launching|launched|refused|completed|failed|cancelled|skipped) printf '%s' "$1" ;; "") printf empty ;; *) printf other ;; esac; }
  snapshot() { # snapshot <tag>: each read must succeed (HTTP 200); the codes and shapes go to stage-diag.txt
    local c rc=0
    c=$(http_to GET /schedules "$OUT/schedules-$1.json"); st "snapshot-$1-schedules-http $c"; keys_class "snapshot-$1-schedules" "$OUT/schedules-$1.json"
    [ "$c" = 200 ] || { st "failed-check snapshot-$1-schedules"; return 1; }
    c=$(http_to GET /testing/default-evals "$OUT/evals-$1.json"); st "snapshot-$1-evals-http $c"; keys_class "snapshot-$1-evals" "$OUT/evals-$1.json"
    [ "$c" = 200 ] || { st "failed-check snapshot-$1-evals"; return 1; }
    npm ls -g --depth=0 > "$OUT/npm-global-$1.txt" 2>&1 || rc=$?
    st "snapshot-$1-npm-ls-exit $rc"; [ "$rc" = 0 ] || { st "failed-check snapshot-$1-npm-ls"; return 1; }
  }
  # service-diag.txt (published): which s1 sub-step failed and why, as fixed words and counts only (no paths, no text).
  s1() {
    local D=$OUT/service-diag.txt rc=0 v code i reached=no p
    local -A http=()
    : > "$D"
    sd() { echo "$*" >> "$D"; }
    if launchctl print "gui/$(id -u)" > /dev/null 2>&1; then sd "launchctl-gui-domain yes"; else sd "launchctl-gui-domain no"; fi
    : > "$SD"; st "stage 10"
    # The supported, fully provisioned 0.28.7 setup: installed the way users had it, by the released installer 0.11.9
    # (crew, its Garden, Estate and uv; seatless, no agent credentials). 02-served pinned crew to START.
    npx -y wicked-installer@0.11.9 install wicked-crew > "$OUT/npm-crew.txt" 2>&1 || rc=$?
    cat "$OUT/npm-crew.txt"
    sd "npm-exit $rc"; fail_classes "$OUT/npm-crew.txt" | sed 's/^/provision-/' >> "$SD"
    LC_ALL=C grep -aoE '^npm (error|ERR!) code E[A-Z0-9_]{1,24}$' "$OUT/npm-crew.txt" | awk '{print "npm-error-code", $NF}' | LC_ALL=C sort -u | head -5 >> "$D" || true
    [ "$rc" = 0 ] || { sd "failed-substep npm-install"; exit 1; }
    v=$(crew_version) || v=""
    if [ -n "$v" ] && [ "$v" = "$START" ]; then sd "crew-version match"; else sd "crew-version mismatch"; sd "failed-substep crew-version"; exit 1; fi
    garden_installed before-start || { sd "failed-substep skills-before-start"; exit 1; }
    prereqs pre-boot "$PATH" || { sd "failed-substep prereq-pre-boot"; exit 1; }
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
    prereqs service "$(service_path)" || { sd "failed-substep prereq-service"; exit 1; }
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
    skills_live after-start || { sd "failed-substep skills-after-start"; exit 1; }
  }
  check 10-crew-and-service s1
  s2() {
    local run outcome="" i c rc present match last=empty polls=0
    local -A pc=()
    st "stage 11"
    # POST must answer 200 with a runId (assertions unchanged; only their reasons are now recorded)
    local t0 t1; t0=$(date +%s)
    c=$(http_to POST /schedules/run-evals/run "$OUT/run.json")   # crew runs the evals in-process before it answers
    t1=$(date +%s); st "s11-post-http $c"; st "s11-post-seconds $(( t1 - t0 ))"; keys_class s11-post "$OUT/run.json"
    if [ "$c" != 200 ]; then error_class s11-post "$OUT/run.json"; st "failed-check s11-post-http"; echo "run-evals POST answered $c"; exit 1; fi
    run=$(jget 'j.runId' < "$OUT/run.json") || run=""
    case "$run" in ""|undefined|null) st "s11-runid absent"; st "failed-check s11-runid"; echo "no runId"; exit 1 ;; esac
    if [[ "$run" =~ ^[A-Za-z0-9_.:-]{1,128}$ ]]; then st "s11-runid present"; else st "s11-runid other-shape"; fi
    echo "$run" > "$OUT/runid.txt"
    for i in $(seq 1 120); do   # up to 20 minutes
      polls=$i
      c=$(http_to GET /schedules "$OUT/schedules-poll.json"); pc[$c]=$(( ${pc[$c]:-0} + 1 ))
      if [ "$c" != 200 ]; then st "s11-poll-last-http $c"; st "failed-check s11-poll-http"; break; fi
      # each read stops the step when the answer cannot be read (as the original `|| exit 1` did)
      present=$(jget '((j.schedules??j).find?.(x=>x.id==="run-evals"))?"yes":"no"' < "$OUT/schedules-poll.json") || { st "s11-polls $polls"; st "failed-check s11-poll-json"; echo "schedules answer unreadable"; exit 1; }
      match=$(jget "((j.schedules??j).find?.(x=>x.id===\"run-evals\"))?.lastRunId===\"$run\"?\"yes\":\"no\"" < "$OUT/schedules-poll.json") || { st "s11-polls $polls"; st "failed-check s11-poll-json"; echo "schedules answer unreadable"; exit 1; }
      outcome=$(jget "(j.schedules??j).find(x=>x.id===\"run-evals\")?.lastRunId===\"$run\" ? ((j.schedules??j).find(x=>x.id===\"run-evals\").lastOutcome??\"\") : \"\"" < "$OUT/schedules-poll.json") || { st "s11-polls $polls"; st "failed-check s11-poll-json"; echo "schedules answer unreadable"; exit 1; }
      last=$(outcome_class "$outcome")
      [ "$outcome" = completed ] && break
      case "$outcome" in failed|cancelled) break ;; esac
      sleep 10
    done
    for c in "${!pc[@]}"; do echo "s11-poll-http-$c ${pc[$c]}"; done | LC_ALL=C sort >> "$SD"
    st "s11-polls $polls"; st "s11-schedule-present ${present:-none}"; st "s11-lastrunid-match ${match:-none}"; st "s11-outcome-class $last"
    keys_class s11-schedules "$OUT/schedules-poll.json"
    grep -q '^failed-check s11-poll-http' "$SD" && { echo "schedules poll answered non-200"; exit 1; }
    [ "$outcome" = completed ] || { st "failed-check s11-outcome"; echo "run-evals not completed (last: $last)"; exit 1; }
    rc=0; wicked-crew status --run "$run" > "$OUT/status-run-before.txt" 2>&1 || rc=$?
    st "s11-status-run-exit $rc"; [ "$rc" = 0 ] || { st "failed-check s11-status-run"; exit 1; }
    snapshot before || exit 1
    local count; count=$(jget '(j.runs??j).length' < "$OUT/evals-before.json") || count=""
    case "$count" in ""|undefined) st "s11-eval-history unreadable" ;; 0) st "s11-eval-history-empty yes" ;; *) st "s11-eval-history-empty no" ;; esac
    [ -n "$count" ] && [ "$count" != undefined ] && [ "$count" -ge 1 ] || { st "failed-check s11-eval-records"; echo "no eval record"; exit 1; }
    st "stage 11 passed"
  }
  check 11-seatless-run-evals-completed s2
  s3() {
    local rc=0 v
    st "stage 12"
    npm install -g "$IN/wicked-installer-0.11.10.tgz" || rc=$?
    st "s12-installer-npm-exit $rc"; [ "$rc" = 0 ] || { st "failed-check s12-installer-npm"; exit 1; }
    rc=0; wicked-installer install wicked-studio wicked-crew > "$OUT/0111x.txt" 2>&1 || rc=$?
    { st "s12-install-exit $rc"; fail_classes "$OUT/0111x.txt" | sed 's/^/s12-/' >> "$SD"; }
    [ "$rc" = 0 ] || { st "failed-check s12-install"; exit 1; }
    [ "$(crew_version)" = "$EXPECT_CREW" ] || { st "failed-check s12-crew-version"; exit 1; }
    restart || { st "failed-check s12-restart"; echo "service restart failed"; exit 1; }
    [ "$(daemon_version)" = "$EXPECT_CREW" ] || { st "failed-check s12-daemon-version"; echo "daemon after restart reports another version"; exit 1; }
    prereqs service-after-upgrade-restart "$(service_path)" || exit 1
    skills_live after-upgrade-restart || exit 1
    # the final dependencies the installer leaves, and the Garden launchd's crew resolves (published skills above)
    garden_installed after-upgrade || exit 1
    v=$(wicked-installer --version 2>/dev/null | tr -d '[:space:]v') || v=""
    if [ "$v" = 0.11.10 ]; then st "s12-installer-version match"; else st "s12-installer-version mismatch"; st "failed-check s12-installer-version"; exit 1; fi
    snapshot after || exit 1
    cmp -s "$OUT/evals-before.json" "$OUT/evals-after.json" || { st "failed-check s12-eval-history"; echo "eval history changed"; exit 1; }
    grep -qF "$(cat "$OUT/runid.txt")" "$OUT/schedules-after.json" || { st "failed-check s12-runid-kept"; echo "run id gone from schedules"; exit 1; }
    rc=0; wicked-crew status --run "$(cat "$OUT/runid.txt")" > "$OUT/status-run-after.txt" 2>&1 || rc=$?
    st "s12-status-run-exit $rc"; [ "$rc" = 0 ] || { st "failed-check s12-status-run"; exit 1; }
    st "stage 12 passed"
  }
  check 12-update-keeps-history s3
  s4() {
    local rc=0
    st "stage 13"
    wicked-installer install wicked-studio wicked-crew > "$OUT/0111x-again.txt" 2>&1 || rc=$?
    { st "s13-install-exit $rc"; fail_classes "$OUT/0111x-again.txt" | sed 's/^/s13-/' >> "$SD"; }
    [ "$rc" = 0 ] || { st "failed-check s13-install"; exit 1; }
    restart || { st "failed-check s13-restart"; exit 1; }
    prereqs service-after-second-restart "$(service_path)" || exit 1
    skills_live after-second-restart || exit 1
    snapshot again || exit 1
    cmp -s "$OUT/npm-global-after.txt" "$OUT/npm-global-again.txt" || { st "failed-check s13-global-packages"; echo "global packages changed"; exit 1; }
    cmp -s "$OUT/evals-after.json" "$OUT/evals-again.json" || { st "failed-check s13-eval-history"; echo "eval history changed"; exit 1; }
    [ "$(daemon_version)" = "$EXPECT_CREW" ] || { st "failed-check s13-daemon-version"; exit 1; }
    st "stage 13 passed"
  }
  check 13-second-run-changes-nothing s4
fi
redact
echo "ALL PASSED" | tee -a "$LOG"
