#!/bin/bash
# T7 step 6 "cluster on" and T9, on a HOSTED Linux x64 runner only (a fresh, throwaway machine; never a real one).
# Use: t9-cluster.sh <in folder> <out folder>     (in: wicked-installer-0.11.10.tgz, expected.env)
# Runs k3s (pinned K3S_VERSION, binary checked against a reviewed SHA-256 and the release list) with the kubelet's pod process limit 4096, points the installer at k3s's
# `default` context with WICKED_K8S_ADMIN_CONTEXT (the documented operator choice), then:
#   dry run announces the cluster step; live Studio+Crew installs Crew's part exactly once and names it;
#   a second run finds it already there. Uses sudo on the RUNNER only.
set -uo pipefail
IN=$1; OUT=$2; mkdir -p "$OUT"; LOG=$OUT/steps.txt; : > "$LOG"; FAILS=0
ok()  { echo "PASS $*" | tee -a "$LOG"; }
bad() { echo "FAIL $*" | tee -a "$LOG"; FAILS=$((FAILS+1)); }
check(){ local name=$1; shift; if ( "$@" ) >> "$OUT/$name.log" 2>&1; then ok "$name"; else bad "$name (see $name.log)"; fi; }
# shellcheck disable=SC1091
. "$IN/expected.env"
: "${K3S_VERSION:?set K3S_VERSION (e.g. v1.34.x+k3s1) in expected.env}"
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "refusing: hosted runner only"; exit 2; }
export PATH="$HOME/.local/bin:$PATH"

k3s_up() {
  set -e
  : "${K3S_AMD64_SHA256:?K3S_AMD64_SHA256 not set: read it from the official release page first}"
  local v; v=$(printf %s "$K3S_VERSION" | sed 's/+/%2B/')
  local base="https://github.com/k3s-io/k3s/releases/download/$v"
  curl -fsSL "$base/k3s" -o "$OUT/k3s"
  curl -fsSL "$base/sha256sum-amd64.txt" -o "$OUT/sha256sum-amd64.txt"
  got=$(sha256sum "$OUT/k3s" | cut -d' ' -f1); echo "k3s sha256 $got"
  test "$got" = "$K3S_AMD64_SHA256"                                   # the pin reviewed before the push
  grep -E "^$got +k3s\$" "$OUT/sha256sum-amd64.txt"                  # and the release's own list
  sudo install -m 0755 "$OUT/k3s" /usr/local/bin/k3s
  sudo mkdir -p /etc/rancher/k3s
  printf 'kubelet-arg:\n  - "pod-max-pids=4096"\nwrite-kubeconfig-mode: "0644"\n' | sudo tee /etc/rancher/k3s/config.yaml
  # No install script and no system service: the server runs in the background of this job only.
  sudo sh -c '/usr/local/bin/k3s server --config /etc/rancher/k3s/config.yaml > /var/log/k3s-server.log 2>&1 &'
  for _ in $(seq 1 60); do [ -f /etc/rancher/k3s/k3s.yaml ] && kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml get nodes 2>/dev/null | grep -q ' Ready' && break; sleep 5; done
  mkdir -p "$HOME/.kube" && cp /etc/rancher/k3s/k3s.yaml "$HOME/.kube/config"
  kubectl get nodes -o wide
  kubectl config current-context | grep -qx default
}
check 01-k3s k3s_up
inst() {
  set -e
  echo "$TGZ_SHA256  $IN/wicked-installer-0.11.10.tgz" | shasum -a 256 -c -
  npm install -g "$IN/wicked-installer-0.11.10.tgz"
  test "$(npm view wicked-crew version)" = "$EXPECT_CREW"
}
check 02-installer inst
export WICKED_K8S_ADMIN_CONTEXT=default
dry() { set -e; wicked-installer install wicked-studio wicked-crew --dry-run > "$OUT/dry.txt" 2>&1; grep -q "Would install crew's part" "$OUT/dry.txt"; }
check 03-dry-announces dry
live() {
  set -e
  wicked-installer install wicked-studio wicked-crew > "$OUT/live.txt" 2>&1
  test "$(grep -c "Installed crew's part" "$OUT/live.txt")" = 1
  test -x "$HOME/.local/bin/wicked-estate" && file "$HOME/.local/bin/wicked-estate" | tee -a "$OUT/estate-file.txt" | grep -q x86-64
}
check 04-live-installs-crews-part-once live
again() { set -e; wicked-installer install wicked-studio wicked-crew > "$OUT/again.txt" 2>&1; grep -q "Kubernetes for crew:" "$OUT/again.txt"; ! grep -q "Installed crew's part" "$OUT/again.txt" || exit 1; }
check 05-second-run-already again
kubectl get ns > "$OUT/namespaces.txt" 2>&1 || true
echo "FAILS=$FAILS" | tee -a "$LOG"
[ "$FAILS" -eq 0 ]
