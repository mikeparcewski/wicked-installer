#!/usr/bin/env bash
# publish-allowlist.sh <out folder> <public folder>
# Builds the ONLY folder that is uploaded: structured, non-sensitive results. No step logs, no HTML, no
# diagnostics, no installer or daemon output. Allowed (each copied only if present, from the top of <out>):
#   steps.txt      PASS/FAIL per step, STOPPED, ALL PASSED
#   platform.txt   OS name and version, uname -sm, date
#   served.txt     package versions npm served at run time
#   *.exit         recorded exit codes ("status exit 1")
#   sha256sum-amd64.txt   the k3s release's public checksum list (t9 only)
#   live-diag.txt  t9-cluster step 05: fixed words, counts, yes/no, bare snake_case codes (never installer text)
#   access-diag.txt t9-cluster steps 02b and 07: fixed words and yes/no (k3s loader, socket ACL, restore)
#   old-diag.txt   t8-fault step 04: 0.11.9's exit code, its four conditions, fixed-phrase counts, npm error codes
#   stage-diag.txt t8-over-crew steps 10-13: prerequisites and skills checks, failed sub-check, HTTP codes, response key names,
#                  outcome class, poll and exit counts
#   service-diag.txt t8-over-crew step 10: failed sub-step, npm/service exit codes and classes, launchd gui domain, HTTP counts
#   names-diag.txt t7-names step 05: the live install's exit code and bounded failure classes
#   picker-diag.txt t7-picker step 04: last prompt reached, how expect ended, its exit code, fixed-phrase counts
# Plus, generated here: SHA256SUMS (sum of every file left in <out>, so the full evidence stays bound to the run
# without being published) and SUMMARY.txt (counts of PASS and FAIL lines, and whether the run stopped).
set -uo pipefail
OUT=${1:?out}; PUB=${2:?public}
mkdir -p "$PUB" || exit 1
[ -d "$OUT" ] || { echo "no $OUT: publishing an empty summary"; printf 'pass 0\nfail 0\nstopped unknown\nout missing\n' > "$PUB/SUMMARY.txt"; exit 0; }
for f in steps.txt platform.txt served.txt sha256sum-amd64.txt live-diag.txt access-diag.txt old-diag.txt picker-diag.txt names-diag.txt service-diag.txt stage-diag.txt; do
  [ -f "$OUT/$f" ] && { cp "$OUT/$f" "$PUB/$f" || exit 1; }
done
for f in "$OUT"/*.exit; do [ -f "$f" ] && { cp "$f" "$PUB/" || exit 1; }; done
( cd "$OUT" || exit 1; find . -type f -print0 | sort -z | xargs -0 shasum -a 256 ) > "$PUB/SHA256SUMS" || exit 1
p=0; q=0; st=no
if [ -f "$OUT/steps.txt" ]; then
  p=$(grep -c '^PASS ' "$OUT/steps.txt"); q=$(grep -c '^FAIL ' "$OUT/steps.txt")
  grep -q '^STOPPED' "$OUT/steps.txt" && st=yes
  grep -q '^ALL PASSED' "$OUT/steps.txt" || [ "$st" = yes ] || st=unfinished
fi
printf 'pass %s\nfail %s\nstopped %s\nfiles-in-out %s\n' "$p" "$q" "$st" "$(grep -c . "$PUB/SHA256SUMS")" > "$PUB/SUMMARY.txt" || exit 1
ls "$PUB"
