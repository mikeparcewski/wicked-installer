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

# wicked-core imports its floor image into k3s with `k3s ctr --namespace k8s.io images import` as the runner user:
# the loader must be on the PATH crew uses and the user needs the k3s containerd socket (wicked-core README "Kubernetes
# on Linux"). Throwaway runner only: the socket's actual path and owner are checked first, the runner user gets a scoped
# ACL (never a group or mode change), and the original owner, mode and ACL are restored at the end (07, and on exit).
# access-diag.txt (published): fixed words and yes/no only.
SOCK=/run/k3s/containerd/containerd.sock
ACL_PIN=2.3.2-1build1.1                   # Ubuntu 24.04 (noble-updates) acl, only if the image lacks getfacl/setfacl
ACL_SAVED=$WORK/k3s-acl.saved            # outside $OUT: never uploaded
ACL_PATHS=("$SOCK" /run/k3s/containerd /run/k3s)
AD=$OUT/access-diag.txt
restore_k3s_access() {
  [ -s "$ACL_SAVED" ] || return 0
  sudo setfacl --restore="$ACL_SAVED" || return 1
  local now; now=$(sudo getfacl -p -n "${ACL_PATHS[@]}") || return 1
  [ "$now" = "$(cat "$ACL_SAVED")" ] || return 1
  rm -f "$ACL_SAVED"
}
trap 'restore_k3s_access || echo "k3s access NOT restored" | tee -a "$LOG"' EXIT
k3s_access() {
  local me owner link
  ad() { echo "$*" >> "$AD"; }
  no() { ad "failed-check $1"; echo "$2"; exit 1; }
  : > "$AD"
  me=$(id -un) || exit 1
  # Prerequisites: sudo (as in 02), the socket k3s created, and getfacl/setfacl (installed pinned only if missing).
  if command -v setfacl > /dev/null && command -v getfacl > /dev/null; then ad "acl-tools-before yes"
  else
    ad "acl-tools-before no"
    command -v apt-get > /dev/null || no acl-no-apt "getfacl/setfacl missing and no apt-get"
    sudo apt-get install -y --no-install-recommends "acl=$ACL_PIN" > /dev/null || no acl-install "pinned acl=$ACL_PIN did not install"
    [ "$(dpkg-query -W -f='${Version}' acl 2>/dev/null)" = "$ACL_PIN" ] || no acl-version "acl is not the pinned $ACL_PIN"
    ad "acl-installed-pinned yes"
  fi
  command -v setfacl > /dev/null && command -v getfacl > /dev/null || no acl-tools "getfacl/setfacl still missing"
  sudo test -S "$SOCK" || no socket-present "no containerd socket at $SOCK"
  ad "socket-present yes"
  owner=$(sudo stat -c '%U:%G %a' "$SOCK") || no socket-stat "cannot stat $SOCK"
  echo "socket owner and mode before: $owner"
  [ "${owner%% *}" = root:root ] || no socket-owner-root "unexpected socket owner ${owner%% *}"
  ad "socket-owner-root yes"
  # Save socket and parent directories' ACL, owner and group (getfacl -p keeps absolute names), then grant the user.
  sudo getfacl -p -n "${ACL_PATHS[@]}" | tee "$ACL_SAVED" > /dev/null || no acl-save "cannot save the current ACL"
  [ -s "$ACL_SAVED" ] || no acl-save "empty ACL save"
  for d in /run/k3s /run/k3s/containerd; do sudo setfacl -m "u:$me:x" "$d" || no acl-grant-dir "setfacl on $d failed"; done
  sudo setfacl -m "u:$me:rw" "$SOCK" || no acl-grant-socket "setfacl on the socket failed"
  [ "$(sudo stat -c '%U:%G' "$SOCK")" = root:root ] || no socket-owner-kept "socket owner changed"
  ad "acl-granted yes"
  # The loader: ~/.local/bin may not exist yet (01 creates only ~/.local/k3s/bin); never replace another k3s.
  if [ -d "$HOME/.local/bin" ]; then ad "local-bin-existed yes"; else ad "local-bin-existed no"; mkdir -p "$HOME/.local/bin" || no local-bin "cannot create ~/.local/bin"; fi
  if [ -e "$HOME/.local/bin/k3s" ] || [ -L "$HOME/.local/bin/k3s" ]; then
    link=$(readlink "$HOME/.local/bin/k3s" 2>/dev/null || true)
    [ "$link" = "$K3S" ] || no k3s-link-other "a different k3s is already at ~/.local/bin/k3s; not replaced"
    ad "k3s-link already-ours"
  else
    ln -s "$K3S" "$HOME/.local/bin/k3s" || no k3s-link "cannot link k3s into ~/.local/bin"
    ad "k3s-link created"
  fi
  [ "$(command -v k3s)" = "$HOME/.local/bin/k3s" ] || no k3s-first-on-path "another k3s comes first on the PATH"
  ad "k3s-first-on-path yes"
  k3s ctr --namespace k8s.io images ls -q > /dev/null || no ctr-as-user "the runner user cannot use the k3s containerd socket"
  ad "ctr-as-user yes"
  echo "k3s loader on PATH; runner user can import into k8s.io"
}
check 02b-k3s-loader-and-socket-access k3s_access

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
    echo "cluster-partial-line $(n "^Crew's part of the local Kubernetes cluster was NOT installed")"
    echo "cluster-named-failed $(n 'cluster you named (WICKED_K8S_ADMIN_CONTEXT) was not installed')"
    echo "not-done $(n "^Not done: crew's part")"
    # wicked-core's fixed stage phrases (counts only), in the order its install runs them.
    local p
    for p in "manifest-not-applied|agent-sandbox manifest did not apply" "controller-not-available|controller did not become available" \
             "admission-not-enforced|admission policy did not enforce" "no-image-builder|an image builder is required" \
             "k3s-loader-not-found|image loader was not found" "image-save-failed|image save -o" "image-import-failed|image.tar failed:" \
             "pids-probe|pids-limit probe" "not-single-node|single-node local cluster" \
             "cannot-hold-seats|cannot hold governed seats" "undone-cleanly|nothing of this daemon was left"; do
      echo "engine-stage ${p%%|*} $(grep -cF "${p#*|}" "$OUT/live.txt" || true)"
    done
    if command -v k3s > /dev/null; then echo "k3s-on-path yes"; else echo "k3s-on-path no"; fi
    # Codes: bare snake_case words, also when followed by ':' (the engine writes "image_unavailable: ...").
    grep -E "^(Kubernetes for crew|wicked-core cluster install)" "$OUT/live.txt" \
      | perl -ne 'print "code $1\n" while /(?<![\/\w.@=:-])([a-z]+(?:_[a-z]+)+)(?![\w\/.@=-])/g' | sort -u | head -20 || true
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
restore() {
  restore_k3s_access || { echo "restore-ok no" >> "$AD"; echo "the k3s socket's owner, mode or ACL differs from before"; exit 1; }
  echo "restore-ok yes" >> "$AD"; sudo stat -c '%U:%G %a' "$SOCK"
}
check 07-restore-k3s-access restore
echo "ALL PASSED" | tee -a "$LOG"
