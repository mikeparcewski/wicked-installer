#!/usr/bin/env bash
# T7 step 6 "cluster on" and T9, on a GitHub-hosted Linux x64 runner only (a fresh, throwaway machine).
# Use: t9-cluster.sh <in folder> <out folder>   (in: wicked-installer-0.11.10.tgz, expected.env)
# k3s (pinned version) runs from a binary that must match BOTH the reviewed SHA-256 and the release's own list
# before any sudo. Kubelet pod process limit 4096; the installer is pointed at k3s's `default` context with
# WICKED_K8S_ADMIN_CONTEXT. Then: dry run announces the cluster step; live Studio+Crew installs Crew's part
# exactly once; a second run finds it. Each step stops the script on its first failing command.
set -uo pipefail
shopt -s inherit_errexit || { echo "needs bash 4.4 or newer"; exit 2; }
IN=$1; OUT=$2
mkdir -p "$OUT"; LOG=$OUT/steps.txt; : > "$LOG"
# --- check begin
# check <name> <function>: runs as a plain command (never under if, ||, &&), so set -e holds inside;
# its exit code decides; the first failure stops the whole script.
check() {
  local name=$1; shift
  [ $# -gt 0 ] || { echo "check $name: no command given" | tee -a "$LOG"; exit 2; }
  ( set -e; "$@" ) >> "$OUT/$name.log" 2>&1
  local rc=$?
  if [ "$rc" -ne 0 ]; then echo "FAIL $name (exit $rc, see $name.log)" | tee -a "$LOG"; echo "STOPPED" | tee -a "$LOG"; exit 1; fi
  echo "PASS $name" | tee -a "$LOG"
}
# --- check end
# Platform gate, before any sudo, global install or service: GitHub-hosted Linux x86_64 only.
platform() {
  [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || { echo "not a GitHub-hosted runner"; exit 1; }
  [ "${RUNNER_OS:-}" = Linux ] || { echo "RUNNER_OS is not Linux"; exit 1; }
  [ "$(uname -s)" = Linux ] || exit 1
  [ "$(uname -m)" = x86_64 ] || exit 1
}
( platform ) || { echo "refusing: GitHub-hosted Linux x86_64 only" | tee -a "$LOG"; exit 2; }
# Plain text for every output the steps match: chalk 5.6.2 (supports-color) gives level 0 for FORCE_COLOR=0.
# Without it, output to a file is already plain (non-TTY check before the CI check); this makes it explicit.
# The picker runs in a real terminal and keeps its own setting (see pick).
export FORCE_COLOR=0
# shellcheck disable=SC1091
. "$IN/expected.env"
[ -n "${K3S_VERSION:-}" ] && [ -n "${K3S_AMD64_SHA256:-}" ] || { echo "K3S_VERSION and K3S_AMD64_SHA256 must be set" | tee -a "$LOG"; exit 2; }
export PATH="$HOME/.local/bin:$PATH"
WORK=$(mktemp -d)                      # never inside $OUT: the binary and the kubeconfig are not uploaded
K3S=$HOME/.local/k3s/bin/k3s
WAIT=${K3S_WAIT_SECONDS:-5}

k3s_fetch_and_verify() {   # no sudo in here
  local v base got
  v=$(printf %s "$K3S_VERSION" | sed 's/+/%2B/') || exit 1
  base="https://github.com/k3s-io/k3s/releases/download/$v"
  curl -fsSL "$base/sha256sum-amd64.txt" -o "$WORK/sha256sum-amd64.txt" || exit 1
  curl -fsSL "$base/k3s" -o "$WORK/k3s" || exit 1
  got=$(shasum -a 256 "$WORK/k3s" | cut -d' ' -f1) || exit 1
  echo "k3s sha256 $got"
  [ "$got" = "$K3S_AMD64_SHA256" ] || { echo "sum differs from the reviewed pin"; exit 1; }
  grep -Eq "^$got +k3s\$" "$WORK/sha256sum-amd64.txt" || { echo "sum not in the release's list"; exit 1; }
  cp "$WORK/sha256sum-amd64.txt" "$OUT/sha256sum-amd64.txt" || exit 1
  mkdir -p "$(dirname "$K3S")" || exit 1
  install -m 0755 "$WORK/k3s" "$K3S" || exit 1          # into the runner's home, owned by the runner user
  echo verified
}
check 01-k3s-fetch-and-verify k3s_fetch_and_verify

k3s_start() {              # first sudo of the script, only after 01 passed
  sudo mkdir -p /etc/rancher/k3s || exit 1
  printf 'kubelet-arg:\n  - "pod-max-pids=4096"\n' | sudo tee /etc/rancher/k3s/config.yaml > /dev/null || exit 1
  # No install script and no system service: the server runs in the background of this job only.
  sudo sh -c "'$K3S' server --config /etc/rancher/k3s/config.yaml > /var/log/k3s-server.log 2>&1 &" || exit 1
  local ready=0 nodes
  for _ in $(seq 1 60); do
    nodes=$(sudo "$K3S" kubectl get nodes 2>/dev/null) || nodes=
    if grep -q ' Ready' <<<"$nodes"; then ready=1; break; fi
    sleep "$WAIT"
  done
  [ "$ready" = 1 ] || { echo "k3s node not Ready"; exit 1; }
  mkdir -p "$HOME/.kube" || exit 1
  sudo install -o "$(id -u)" -g "$(id -g)" -m 0600 /etc/rancher/k3s/k3s.yaml "$HOME/.kube/config" || exit 1
  local mode; mode=$(stat -c %a "$HOME/.kube/config" 2>/dev/null || stat -f %Lp "$HOME/.kube/config") || exit 1
  [ "$mode" = 600 ] || { echo "kubeconfig mode $mode"; exit 1; }
  [ "$(kubectl config current-context)" = default ] || exit 1
  kubectl get nodes || exit 1
}
check 02-k3s-start k3s_start

installer() {
  echo "$TGZ_SHA256  $IN/wicked-installer-0.11.10.tgz" | shasum -a 256 -c - || exit 1
  npm install -g "$IN/wicked-installer-0.11.10.tgz" || exit 1
  local v; v=$(wicked-installer --version) || exit 1
  [ "$(printf %s "$v" | tr -d '[:space:]v')" = 0.11.10 ] || exit 1
  local c; c=$(npm view wicked-crew version) || exit 1
  [ "$c" = "$EXPECT_CREW" ] || { echo "served wicked-crew $c, expected $EXPECT_CREW"; exit 1; }
}
check 03-installer installer

export WICKED_K8S_ADMIN_CONTEXT=default
dry() {
  wicked-installer install wicked-studio wicked-crew --dry-run > "$OUT/dry.txt" 2>&1 || exit 1
  [ "$(grep -c "^Would install crew's part of the local Kubernetes cluster (wicked-core cluster install) \[dry-run\]\.$" "$OUT/dry.txt")" = 1 ] || exit 1
}
check 04-dry-announces dry
# live-diag.txt (published): fixed words, counts, yes/no and bare snake_case codes only; never live.txt's text.
live() {
  local rc=0 D=$OUT/live-diag.txt e=$HOME/.local/bin/wicked-estate f=""
  wicked-installer install wicked-studio wicked-crew > "$OUT/live.txt" 2>&1 || rc=$?
  n() { grep -c "$1" "$OUT/live.txt" || true; }
  {
    echo "installer-exit $rc"
    echo "cluster-installed-exact $(n "^Installed crew's part of the .* cluster (pod process limit and NetworkPolicy enforcement proven by wicked-core)\.$")"
    echo "cluster-installed-any $(n "^Installed crew's part")"
    echo "cluster-already $(n '^Kubernetes for crew: ')"
    echo "cluster-guessed-context $(n 'The installer chose the .* context by its name')"
    echo "cluster-not-ready $(n '^Kubernetes for crew is not ready')"
    echo "cluster-refused $(n '^wicked-core cluster install refused')"
    echo "cluster-timeout $(n '^wicked-core cluster install did not finish')"
    echo "cluster-no-kubectl $(n '^No local Kubernetes yet')"
    echo "crew-pending $(n "^Installed, but Wicked Crew can't run jobs yet")"
    grep -E "^(Kubernetes for crew|wicked-core cluster install)" "$OUT/live.txt" \
      | perl -ne 'print "code $1\n" while /(?<![\/\w.@=:-])([a-z]+(?:_[a-z]+)+)(?![\w\/.@=:-])/g' | sort -u | head -20 || true
    if [ -L "$e" ]; then echo "estate-symlink yes"; else echo "estate-symlink no"; fi
    if [ -x "$e" ]; then echo "estate-executable yes"; else echo "estate-executable no"; fi
    [ ! -e "$e" ] || f=$(file "$e") || f=""
    if grep -q 'x86-64' <<<"$f"; then echo "estate-file-x86-64 yes"; else echo "estate-file-x86-64 no"; fi
  } > "$D"
  [ "$rc" = 0 ] || { echo "failed-check installer-exit" >> "$D"; exit 1; }
  [ "$(n "^Installed crew's part of the .* cluster (pod process limit and NetworkPolicy enforcement proven by wicked-core)\.$")" = 1 ] || { echo "failed-check cluster-installed-once" >> "$D"; exit 1; }
  [ -x "$e" ] || { echo "failed-check estate-executable" >> "$D"; exit 1; }
  grep -q 'x86-64' <<<"$f" || { echo "failed-check estate-x86-64" >> "$D"; exit 1; }
}
check 05-live-installs-crews-part-once live
again() {
  wicked-installer install wicked-studio wicked-crew > "$OUT/again.txt" 2>&1 || exit 1
  [ "$(grep -c '^Kubernetes for crew: .*\.$' "$OUT/again.txt")" = 1 ] || exit 1
  [ "$(grep -c "^Installed crew's part" "$OUT/again.txt")" = 0 ] || exit 1
  [ "$(grep -c '^Kubernetes for crew is not ready' "$OUT/again.txt")" = 0 ] || exit 1
}
check 06-second-run-already again
echo "ALL PASSED" | tee -a "$LOG"
