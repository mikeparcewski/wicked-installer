#!/usr/bin/env bash
# redact-gate.sh [--check-only] <folder>
# Last check before an upload. Redacts sign-in values in every file of <folder> in place, then refuses (exit 1) if
# any value other than the exact placeholder REDACTED is left, if key material is present, if a file is larger
# than 5 MB, or if any file or folder cannot be read. It never prints a matched value: only file name and line number.
# What it covers (and only this; the upload allowlist is the main protection):
#  - link parameters ?/&/# with t, code, key, sig, signature or any key name below, e.g. ?t=v &sig=v #token=v;
#  - a URL path segment after /token/, /tokens/, /auth/, /signin/ or /t/;
#  - KEY=value and KEY: value, JSON "key": "value", Bearer <value>, for the key names: any NAME_TOKEN, NAME_KEY,
#    NAME_SECRET, X-Api-Key, token, access_token, refresh_token, id_token, api_key/apikey, client_secret, secret,
#    password, authorization, session, signin, auth (letter case ignored);
#  - raw tokens shaped ghp_/gho_/ghu_/ghs_/ghr_…, github_pat_…, npm_… (20+ characters).
set -uo pipefail
CHECK_ONLY=0; [ "${1:-}" = --check-only ] && { CHECK_ONLY=1; shift; }
D=${1:?folder}
[ -d "$D" ] || { echo "redact-gate: no folder $D (nothing to upload)"; exit 0; }
[ -r "$D" ] && [ -x "$D" ] || { echo "redact-gate: cannot read $D"; exit 1; }
list=$(mktemp) || exit 1
find "$D" -type f -print0 > "$list" 2> /dev/null || { echo "redact-gate: cannot list every folder under $D"; rm -f "$list"; exit 1; }
files=()
while IFS= read -r -d '' f; do
  [ -r "$f" ] || { echo "redact-gate: cannot read $f"; rm -f "$list"; exit 1; }
  files+=("$f")
done < "$list"
rm -f "$list"
[ "${#files[@]}" -gt 0 ] || { echo "redact-gate: $D is empty"; exit 0; }
KEYS='(?:[A-Za-z0-9]+_(?:token|key|secret)|x-api-key|access_token|refresh_token|id_token|token|api_?key|client_secret|secret|password|authorization|session|signin|auth)'
RAW='(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,})'   # well-known raw token shapes
OKV='REDACTED(?=[\s"&,;}#]|$)'        # the placeholder counts only when it is the whole value
OKVP='REDACTED(?=[\s"&,;}#/?]|$)'     # the same for a URL path segment
REDACT='
  s/([?&#](?:t|code|key|sig|signature|'"$KEYS"')=)(?!'"$OKV"')[^\s&"#]+/${1}REDACTED/gi;
  s~(/(?:token|tokens|auth|signin|t)/)(?!'"$OKVP"')[^/\s?#"]+~${1}REDACTED~gi;
  s/\b'"$RAW"'/REDACTED/g;
  s/("'"$KEYS"'"\s*:\s*")(?!REDACTED")[^"]*/${1}REDACTED/gi;
  s/(Bearer\s+)(?!'"$OKV"')[A-Za-z0-9._~+\/=-]+/${1}REDACTED/gi;
  s/(?<![?&#"\w])('"$KEYS"'\s*[=:]\s*)(?!'"$OKV"'|Bearer\s)(?!")[^\s"&,;}]+/${1}REDACTED/gi;
'
LEFT='
  m/[?&#](?:t|code|key|sig|signature|'"$KEYS"')=(?!'"$OKV"')[^\s&"#]/i ||
  m~/(?:token|tokens|auth|signin|t)/(?!'"$OKVP"')[^/\s?#"]~i ||
  m/\b'"$RAW"'/ ||
  m/"'"$KEYS"'"\s*:\s*"(?!REDACTED")[^"]/i ||
  m/Bearer\s+(?!'"$OKV"')[A-Za-z0-9._~+\/=-]/i ||
  m/(?<![?&#"\w])'"$KEYS"'\s*[=:]\s*(?!'"$OKV"'|Bearer\s)(?!")[^\s"&,;}]/i
'
if [ "$CHECK_ONLY" = 0 ]; then
  # -i on a file it cannot open only warns; every file was checked readable above, and warnings make it fail here.
  perl -Mwarnings=FATAL,all -pi -e "$REDACT" "${files[@]}" 2> /dev/null || { echo "redact-gate: redaction failed"; exit 1; }
fi
# Check: open each file explicitly (an unreadable file is an error), print only file:line of a hit.
hits=$(perl -e '
  my $re = shift; my $n = 0;
  for my $f (@ARGV) {
    open(my $h, "<", $f) or do { print STDERR "cannot read\n"; exit 3 };
    while (my $line = <$h>) { local $_ = $line; if (eval $re) { print "$f:$.\n"; $n++ } }
    close $h or exit 3;
  }' "$LEFT" "${files[@]}" 2> /dev/null)
rc=$?
[ "$rc" = 0 ] || { echo "redact-gate: check could not read every file"; exit 1; }
bad=0
[ -z "$hits" ] || { echo "redact-gate: unredacted value at (values not shown):"; printf '%s\n' "$hits" | head -20; bad=1; }
km=0
for f in "${files[@]}"; do
  grep -qE 'client-key-data|client-certificate-data|BEGIN ([A-Z]+ )?PRIVATE KEY' "$f"; g=$?
  [ "$g" -le 1 ] || { echo "redact-gate: cannot read $f"; exit 1; }
  [ "$g" = 0 ] && { echo "redact-gate: key material in $f"; km=1; }
done
[ "$km" = 0 ] || bad=1
big=$(find "$D" -type f -size +5M) || { echo "redact-gate: cannot list $D"; exit 1; }
[ -z "$big" ] || { echo "redact-gate: file over 5 MB: $big"; bad=1; }
[ "$bad" = 0 ] || exit 1
echo "redact-gate: ${#files[@]} files clean"
