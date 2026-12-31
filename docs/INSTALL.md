# Install Wicked Crew on macOS or Windows (WSL2)

This guide is for wicked-installer 0.12.0 and wicked-crew 0.29.0. It was last checked end to end against wicked-installer 0.11.4 and wicked-crew 0.20.1.

Wicked Crew is provided as-is. There's no committed support, SLA or production-readiness claim.

You're responsible for your environment and your AI usage. You choose where it runs, which code and documents it sees, and which AI accounts it uses. Claude Code and Codex use your own subscriptions or API entitlements, so any provider costs are yours. Get your organization's approval for those accounts and for the data you'll use with them before you start.

## Contents

- [Overview](#overview)
- [Security and data: read before installing](#security-and-data-read-before-installing)
- [Before you start](#before-you-start)
- [macOS install](#macos-install)
- [Windows install (WSL2)](#windows-install-wsl2)
- [Keeping it running](#keeping-it-running)
- [Opening Studio to another machine](#opening-studio-to-another-machine)
- [Upgrading](#upgrading)
- [Troubleshooting](#troubleshooting)

## Overview

Install Crew, the job engine, on the computer that will run the work. It includes
Studio, the team workspace, and uses Core internally. For a local trial use `wicked-crew serve`.
For a shared service, require a separate identity for each person. Connect from
other computers using HTTPS or an SSH tunnel to loopback. Read the
[team setup steps](#opening-studio-to-another-machine)
before sharing. The anonymous checks below assume a local trial with sign-in off.

This walkthrough uses two helpers for independent review. You can start a conversation
with one. If a job needs another reviewer, Studio shows the available choices. A second
model on the same CLI does not count as an independent reviewer.

[How to read the install plan](architecture.md) · [What’s tested, and the limits](whats-tested.md)

The installer also prints "Run /wicked-garden-core setup in Claude Code to complete configuration". That step is for using Wicked Garden in your own Claude Code sessions; Wicked Crew doesn't need it.

In a fresh Claude Code session you can also type `wicked-garden setup` as a
chat message. Finish the prompts there. See the [Garden guide](https://github.com/mikeparcewski/wicked-garden/blob/main/docs/getting-started.md) for the next step.

| | |
|---|---|
| Installer | `wicked-installer` |
| Walkthrough selection | `wicked-crew` and `wicked-interactive`. Crew brings Studio, Core, `wicked-estate`, `wicked-garden` and `wicked-vault`. The commands use `@latest` for the installer and can select newer packages than the versions above. |
| Default address | `http://127.0.0.1:7701` on the service host. For shared use, [configure sign-in first](#opening-studio-to-another-machine). |
| Helpers used in this walkthrough | Claude Code and Codex |
| Local Kubernetes | Rancher Desktop |

**How agents run.** This walkthrough uses a local single-node Kubernetes cluster for agent containers. It sets the repository checks to run in containers on WSL2. Inspect the job record to see which tests, reviews, acceptance checks and rules ran. Check the reviewer’s identity and any skipped checks before accepting the result. [Troubleshooting](#fallbacks-when-the-containers-wont-work) explains the fallbacks and what each one gives up.

**What to verify.** The end-to-end check above covers earlier versions. Record the versions selected for this install. Check readiness, the running service, helper sign-ins and a small job with a known result. The complete Windows and WSL2 setup still needs a live trial. For a newer service see [current sign-in and storage details](architecture.md#sign-in-to-the-right-thing).

**Why Rancher Desktop.** The installer checks for a local single-node cluster with a kubelet process limit of 1 through 4096 per pod. This guide uses Rancher Desktop with dockerd and sets `pod-max-pids` to 4096. Docker Desktop’s Kubernetes cannot set this limit, so the installer’s check fails there even though it recognizes the context name.

## Security and data: read before installing

| Boundary | What it means | What we recommend |
|---|---|---|
| Agent and repository access | This walkthrough runs agents in containers. With the [local fallback](#fallbacks-when-the-containers-wont-work), agents run as processes with your user permissions. Repository checks run in containers on Windows. On macOS they try a container first and fall back to the macOS sandbox if one cannot start. | Use a dedicated development machine or VM, test accounts and only the repositories you intend to use. Keep production access and customer data off that host. |
| Code and documents go to AI providers | Claude Code and Codex send the code, documents and prompts they work on to Anthropic and OpenAI under your accounts. | Use only accounts your organization has approved, and only code and documents you're allowed to share with those providers. |
| Studio is local by default | The daemon listens on 127.0.0.1:7701 only. It answers only requests addressed to `127.0.0.1` or `localhost`, and refuses changes from other websites. Sign-in is off, so anyone who can reach the port on your machine can use Studio with full rights. | Don't forward the port while sign-in is off. To use Studio from another machine, turn sign-in on first: see [Opening Studio to another machine](#opening-studio-to-another-machine). |
| Pull requests | A job configured to deliver a pull request can push a branch and open a PR under the configured GitHub account. | Check the target repository, branch, GitHub account and Git identity before starting work. |

## Before you start

Prepare the computer that will run the jobs. For Windows, use Ubuntu under WSL2 for the commands and install Rancher Desktop on Windows. People connecting to an existing Studio service can skip this host setup. If you only need a command or library, [install the individual product](integrating-products.md).

| Tool | Version | Why |
|---|---|---|
| Node.js | 22.12 or newer for Crew | The installer itself runs on Node.js 20 or newer. For CSV, XLSX or SQLite data source uploads, run Crew on Node 24.12+ in the 24 series, 25.1+ in the 25 series, or a later major. Node 22 supports the walkthrough without those uploads. |
| Python | 3.10 through 3.15 | Garden’s hooks and scripts |
| uv | any recent | crew runs garden's Python tools through it |
| git | any recent, with your name and email set | jobs work in git worktrees and commit the result |
| GitHub CLI (`gh`) | current, signed in for GitHub delivery | Used when delivering a pull request to GitHub. |
| Claude Code CLI (`claude`) | used in the walkthrough | The examples install it for local use. With current Crew container workers, Studio signs Claude Code in through a temporary login container. A personal host login alone does not prepare that worker. |
| Codex CLI (`codex`) | current on the service host | The second helper for review. Current Crew uses this host CLI for Codex sign-in. Complete browser callbacks where they can reach the service host. |
| whisper.cpp | optional for voice input (beta) | Install `whisper-cli` on the service host. On macOS, use `brew install whisper-cpp`. For Ubuntu, use a package or build of whisper.cpp. Check that `whisper-cli --version` reports 1.8.0 or newer. Set `WICKED_CREW_WHISPER_BIN` for a custom path. Studio asks before downloading the speech model. |
| bubblewrap (`bwrap`) | Linux/WSL2 only | not needed on the main path; only for the local fallback on Windows (see [Troubleshooting](#fallbacks-when-the-containers-wont-work)) |
| Docker buildx (`docker buildx version`) | when Crew builds its images with Docker | Rancher Desktop (dockerd), Docker Desktop and OrbStack include it. Other Docker installs may need it added. See [Docker image builder (buildx)](#docker-image-builder-buildx). |

Use approved Claude and OpenAI accounts for the walkthrough. Sign the helpers in from Studio. The GitHub login is for delivery. Skip that step if you won’t open GitHub pull requests. Check [other helpers and account requirements](architecture.md#sign-in-to-the-right-thing) if your team uses different tools.

## macOS install

These commands assume Homebrew. Replace the Git identity examples first or omit those lines if you have configured Git.

### 1. Install the prerequisites

If `node --version` already reports a version suitable for the features you plan to use, keep it and skip the first block. For the walkthrough, select Homebrew’s Node 22 in your shell. Use a compatible newer Node instead if you plan to upload data sources.

```bash
brew install node@22
NODE_BIN="$(brew --prefix node@22)/bin"
for f in ~/.zprofile ~/.zshrc; do grep -qsxF "export PATH=\"$NODE_BIN:\$PATH\"" "$f" || printf '\n%s\n' "export PATH=\"$NODE_BIN:\$PATH\"" >> "$f"; done
export PATH="$NODE_BIN:$PATH"
```

Now check the selected version and install the remaining tools.

```bash
node --version
brew install python@3.12 uv git gh
PY312="$(brew --prefix python@3.12)/libexec/bin"
for f in ~/.zprofile ~/.zshrc; do grep -qsxF "export PATH=\"$PY312:\$PATH\"" "$f" || printf '\n%s\n' "export PATH=\"$PY312:\$PATH\"" >> "$f"; done
export PATH="$PY312:$PATH"
python3 --version
npm install -g @anthropic-ai/claude-code @openai/codex
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
gh auth login
```

- `python3 --version` must show Python 3.10 through 3.15 (Homebrew's 3.12). Homebrew puts only `python3.12` in its main `bin` directory (its `python3` is in `python@3.12/libexec/bin`), and macOS's own `python3` is older, so the `PY312` lines put Homebrew's `python3` first on your PATH, now and in new Terminal windows. Running the lines again doesn't add the line twice.
- Each `for f in ~/.zprofile ~/.zshrc` line adds one `export PATH=…` line to both files, which puts the folder first on your PATH. `~/.zprofile` is read by zsh, macOS's default shell, when it starts as a login shell, which is how Terminal opens new windows. It runs after macOS's `path_helper`, which puts the system folders first, so a folder added there stays ahead of an older copy in a system folder. A terminal app that starts a non-login zsh reads only `~/.zshrc`, so the same line goes there too. Neither file is read by a non-interactive `zsh -c`.
- Put your own name and email in the two `git config` lines. Delivered jobs commit with them. Skip them only if Git already has the correct name and email for both the author and the committer in the account and environment where Crew runs.
- `gh auth login` signs GitHub CLI in to your account. Follow its prompts and choose to log in with a web browser.

### 2. Install Rancher Desktop and turn on Kubernetes

Install [Rancher Desktop](https://rancherdesktop.io/) and change these settings in **Preferences**:

| Setting | Value |
|---|---|
| Container Engine | dockerd (moby), not containerd |
| Kubernetes | Enable Kubernetes |
| Virtual Machine → Hardware | 8 GB of memory or more |

### 3. Limit processes per pod

Run this once, after Rancher Desktop has started at least once. It adds a startup script that sets the kubelet's `pod-max-pids` to 4096. If you already have an `override.yaml`, add the `provision` entry to it instead of replacing the file. The script writes `/etc/rancher/k3s/config.yaml.d/wicked-pids.yaml` inside Rancher Desktop's VM. k3s merges that file with `config.yaml` and adds its `kubelet-arg` entry to any you already have there, so your own settings stay.

```bash
mkdir -p ~/Library/Application\ Support/rancher-desktop/lima/_config
cat > ~/Library/Application\ Support/rancher-desktop/lima/_config/override.yaml <<'EOF'
provision:
- mode: system
  script: |
    #!/bin/sh
    mkdir -p /etc/rancher/k3s/config.yaml.d
    cat > /etc/rancher/k3s/config.yaml.d/wicked-pids.yaml <<'K3S'
    kubelet-arg+:
      - "pod-max-pids=4096"
    K3S
EOF
```

Quit Rancher Desktop and start it again. When it says Kubernetes is running, check the node and its limit:

```bash
kubectl --context rancher-desktop get nodes
kubectl --context rancher-desktop get --raw "/api/v1/nodes/$(kubectl --context rancher-desktop get nodes -o jsonpath='{.items[0].metadata.name}')/proxy/configz" | python3 -c 'import json,sys; print(json.load(sys.stdin)["kubeletconfig"]["podPidsLimit"])'
```

One node should show `Ready`, and the second command should print `4096`.

### 4. Run the installer

```bash
NPM_BIN="$(npm prefix -g)/bin"
for f in ~/.zprofile ~/.zshrc; do
  grep -qsxF "export PATH=\"$NPM_BIN:\$PATH\"" "$f" || printf '\n%s\n' "export PATH=\"$NPM_BIN:\$PATH\"" >> "$f"
  grep -qsxF 'export PATH="$HOME/.local/bin:$PATH"' "$f" || printf '\n%s\n' 'export PATH="$HOME/.local/bin:$PATH"' >> "$f"
done
export PATH="$HOME/.local/bin:$NPM_BIN:$PATH"
npx -y wicked-installer@latest install wicked-crew wicked-interactive
wicked-crew version
```

In a new terminal, confirm `wicked-crew version` finds the same installation. If your global npm directory is missing from that shell’s `PATH`, repeat the export after selecting Node and add the directory to your shell setup before installing a login service.

The installer puts the prebuilt `wicked-estate` and `wicked-estate-mcp` in `~/.local/bin`. An npm install of Estate puts them in npm's global bin folder (`$(npm prefix -g)/bin`). The installer never edits your shell files. If the folder that holds them, or uv, is not on your `PATH`, it prints the line for your shell (zsh, bash or fish) that puts that folder first, then a check to run in a new terminal: `command -v wicked-estate && wicked-estate --version` should print the full path of `wicked-estate` in the folder you added, then its version line. For uv the check is `command -v uv && uv --version`. Each line adds the `export PATH=…` line on a new line of its own, once, so running it again changes nothing. In step 4, the npm line is added before the `~/.local/bin` line, so new shells put `~/.local/bin` first, the same order as the `export` for this shell. Check the paths reported for them and for uv. If the installer used Cargo, also check `~/.cargo/bin`. Confirm the local Kubernetes line says ready. If the installer reports pending requirements, follow the [readiness instructions](cli.md#read-the-result) before starting a job. If it asks you to confirm a cluster, check that the named context is on this computer.

### 5. Start the daemon and sign in

```bash
wicked-crew serve
```

Open http://127.0.0.1:7701 and choose **Governance → Helpers**. Open Claude Code and Codex in turn. Sign in where needed. If the sign-in card stays open, choose **I’ve signed in: check again**. Otherwise use **Check now** when offered.

In a second Terminal window, `curl -s http://127.0.0.1:7701/api/v1/health` should report `"status":"ok"`.

Choose a small repository with a test command you can verify. Under **Repositories**, choose **Add a repository**. For the map alone, clear **Then capture learnings from it** if offered.

- For **On this computer**, enter the full folder path on the Mac and check the name. Choose **Register and onboard**.
- For **From a URL**, enter a Git URL and check the name. Make sure the account running Crew can clone it on the Mac without an interactive prompt. Choose **Clone and onboard**. If the repository needs a prompt, clone it yourself first and use **On this computer**.

Wait for setup to finish. Choose **New** and open **Context**. Outside a project, a new chat starts with **Platform context**, which includes no repositories. Select your repository by name, choose a helper and ask for the test command and its source file. Compare the answer with the file.

For a separate installation check from a clone of wicked-installer, review [the journey script](../scripts/clean-install-journey.mjs) first. `node scripts/clean-install-journey.mjs --tag latest` uses a scratch home and starts a service on port 7791 by default. It can change resources in the selected cluster. Confirm the `--context` target first and read the cleanup instructions afterward. A skipped check still needs attention. Sign in to helpers separately.

## Windows install (WSL2)

> **Experimental on Windows.** The complete Windows and WSL2 path still needs a live trial. If you’re trying it, [tell us what you see](#if-youre-testing-on-windows-tell-us-about).

This walkthrough targets Windows 10 22H2 or 11 with WSL2, Ubuntu 24.04 and 16 GB of RAM or more. It runs Crew in Ubuntu and uses Rancher Desktop’s Kubernetes cluster for agent containers. Open Studio in your Windows browser.

### 1. Install WSL2 and Ubuntu

In PowerShell as Administrator:

```powershell
wsl --install -d Ubuntu-24.04
```

Restart when asked, open Ubuntu from the Start menu and create your Linux user. Run later commands in this Ubuntu window unless a step says otherwise. The next block downloads and runs installers for nvm and uv. Review them first, skip installers for tools you already manage and replace or omit the example Git identity.

### 2. Install the prerequisites

```bash
sudo apt update && sudo apt install -y git gh python3 python3-venv curl build-essential wslu
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.bashrc && nvm install 22
node --version
curl -LsSf https://astral.sh/uv/install.sh | sh
npm install -g @anthropic-ai/claude-code @openai/codex
echo 'export BROWSER=wslview' >> ~/.bashrc
echo 'export WICKED_FLOOR_RUNNER=container' >> ~/.bashrc
source ~/.bashrc
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
gh auth login
```

- Put your own name and email in the two `git config` lines. Delivered jobs commit with them.
- `gh auth login` signs GitHub CLI in to your account. Follow its prompts and choose to log in with a web browser.
- `wslu` provides `wslview`, `wslvar` and `wslpath`, used below. `BROWSER=wslview` lets command-line sign-ins such as `gh auth login` open your Windows browser.
- `WICKED_FLOOR_RUNNER=container` makes each repository's own checks run in an isolated container too.

### 3. Install Rancher Desktop and turn on Kubernetes

On Windows, install [Rancher Desktop](https://rancherdesktop.io/) and change these settings in **Preferences**:

| Setting | Value |
|---|---|
| Container Engine | dockerd (moby), not containerd |
| Kubernetes | Enable Kubernetes |
| WSL → Integrations | turn on Ubuntu-24.04 |

### 4. Limit processes per pod

Run this once, after Rancher Desktop has started at least once. It adds a startup script to Rancher Desktop's provisioning folder that sets the kubelet's `pod-max-pids` to 4096. Writing it from Ubuntu keeps the Unix line endings Rancher Desktop needs. The script writes `/etc/rancher/k3s/config.yaml.d/wicked-pids.yaml` inside Rancher Desktop's VM. k3s merges that file with `config.yaml` and adds its `kubelet-arg` entry to any you already have there, so your own settings stay.

```bash
RDP="$(wslpath "$(wslvar LOCALAPPDATA | tr -d '\r')")/rancher-desktop/provisioning"
mkdir -p "$RDP"
cat > "$RDP/wicked-pids.start" <<'EOF'
#!/bin/sh
mkdir -p /etc/rancher/k3s/config.yaml.d
cat > /etc/rancher/k3s/config.yaml.d/wicked-pids.yaml <<'K3S'
kubelet-arg+:
  - "pod-max-pids=4096"
K3S
EOF
```

Quit Rancher Desktop (File → Exit) and start it again.

### 5. Check the cluster from Ubuntu

When Rancher Desktop says Kubernetes is running, close and reopen Ubuntu, then:

```bash
kubectl --context rancher-desktop get nodes
kubectl --context rancher-desktop get --raw "/api/v1/nodes/$(kubectl --context rancher-desktop get nodes -o jsonpath='{.items[0].metadata.name}')/proxy/configz" | python3 -c 'import json,sys; print(json.load(sys.stdin)["kubeletconfig"]["podPidsLimit"])'
```

One node should show `Ready`, and the second command should print `4096`.

- If Ubuntu says `kubectl: command not found`, WSL integration isn't on for Ubuntu-24.04: turn it on (step 3), close and reopen Ubuntu, and try again.
- If Ubuntu reports no configuration, check for an existing `~/.kube/config` first. The following copy replaces that file. Use it only in a fresh Ubuntu setup with no configuration to preserve, then try the commands again.

  ```bash
  WINHOME="$(wslpath "$(wslvar USERPROFILE | tr -d '\r')")"
  mkdir -p ~/.kube && cp "$WINHOME/.kube/config" ~/.kube/config && chmod 600 ~/.kube/config
  ```

- The installer accepts limits from 1 through 4096. If the value is zero, negative or above 4096, check that step 4’s file exists and that Rancher Desktop was restarted after it.

### 6. Install and start

A prebuilt Estate install normally uses `~/.local/bin`. Ubuntu's own `~/.profile` can add that directory to `PATH` at login. The export below adds it to this shell. If a folder is still off `PATH`, the installer prints a bash line that adds it first in `~/.bashrc` and in the login file bash reads (`~/.bash_profile` if you have one, else `~/.profile`), plus a `command -v` check. If the installer reports a Cargo build, also check `~/.cargo/bin`. Read the readiness report before continuing. `wicked-crew serve` stays in this window.

```bash
export PATH="$HOME/.local/bin:$(npm prefix -g)/bin:$PATH"
npx -y wicked-installer@latest install wicked-crew wicked-interactive
wicked-crew version
wicked-crew serve
```

Check the installer’s readiness report for local Kubernetes. If the context is missing, repeat step 5 until `kubectl --context rancher-desktop get nodes` shows `Ready`. If the installer selected a context by name, verify it is local before following its instructions. Run the installer again after fixing the issue. Reserve [fallbacks](#fallbacks-when-the-containers-wont-work) for a machine where the main path fails.

### 7. Open Studio and sign in

In the Windows browser, open http://localhost:7701. Go to **Governance → Helpers** and sign in to Claude Code and Codex where needed. If a sign-in page doesn’t open, use its link in your Windows browser. If the sign-in card stays open, choose **I’ve signed in: check again**. Otherwise use **Check now** when offered.

In a second Ubuntu window, `curl -s http://127.0.0.1:7701/api/v1/health` should report `"status":"ok"`.

Choose a small repository with a test command you can verify. Under **Repositories**, choose **Add a repository**. For the map alone, clear **Then capture learnings from it** if offered.

- For **On this computer**, enter the full folder path in Ubuntu and check the name. Choose **Register and onboard**.
- For **From a URL**, enter a Git URL and check the name. Make sure the account running Crew can clone it in Ubuntu without an interactive prompt. Choose **Clone and onboard**. If the repository needs a prompt, clone it yourself first and use **On this computer**.

Wait for setup to finish. Choose **New** and open **Context**. Outside a project, a new chat starts with **Platform context**, which includes no repositories. Select your repository by name, choose a helper and ask for the test command and its source file. Compare the answer with the file.

Use a folder inside Ubuntu, such as `~/code`, to keep Git and its worktrees on the same Linux filesystem as Crew. Do not use a folder under `/mnt/c` or another Windows drive: container workers refuse it.

### If you're testing on Windows, tell us about

Open an issue on this repository with what you saw for any of these:

- **WSL version.** `wsl -l -v` (in PowerShell) should show VERSION 2 for Ubuntu-24.04. Did the install need a restart, admin rights, or virtualization turned on in the BIOS/UEFI?
- **Pod process limit.** Did `wslvar LOCALAPPDATA` find your folder, and did the `wicked-pids.start` script take effect (the limit check printed `4096` after the restart)?
- **WSL integration.** After you turned it on, did `command -v kubectl docker` find both in Ubuntu? Did `~/.kube/config` have a context named `rancher-desktop`? (By default crew looks only for `rancher-desktop` or `docker-desktop`, never the current context.)
- **Copied kubeconfig.** If you had to copy it, did `kubectl get nodes` work right after the copy?
- **Browser to `localhost:7701`.** Did Studio load from Windows? If not, did `http://127.0.0.1:7701` work, or a change to `localhostForwarding` (or mirrored networking) in `.wslconfig` followed by `wsl --shutdown` in PowerShell?
- **Sign-in links.** Could you finish the Claude Code and Codex sign-ins from Studio in your Windows browser?
- **systemd.** Does `systemctl --user status` work without changes? Does WSL shut Ubuntu down when idle and take the daemon with it?
- **Security software.** Did Smart App Control or Defender block or slow the Rancher Desktop installer, `wsl.exe`, or downloads?
- **Repository checks.** With `WICKED_FLOOR_RUNNER=container`, did verify gates run, or were they all denied? If denied, what does `command -v docker` print in Ubuntu?

Share only the relevant lines. Remove names, paths, repository details, URLs, tokens, sign-in links and other private information before you post them.

## Keeping it running

On Windows, `WICKED_FLOOR_RUNNER=container` must be set when the daemon starts; step 2 adds it to `~/.bashrc`. If you use a fallback from [Troubleshooting](#fallbacks-when-the-containers-wont-work), its variables must be set every time too.

**Run it as a login service (recommended on macOS).** Stop the hand-started daemon (Ctrl+C), then run this from the shell you normally start it in:

```bash
wicked-crew serve --install-service
```

Crew writes a LaunchAgent on macOS or a systemd user unit on Linux or WSL2. It saves selected settings such as `PATH`, `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GH_ACCOUNT` and eligible `WICKED_*` variables. Review any omitted settings. Reinstall the service from your shell after changes, preserving the sign-in policy and data paths. Keep secrets out of service arguments. Check `daemon-stdout.log` in the state directory. Use `wicked-crew serve --uninstall-service` to remove the login service.

**Or start it by hand** each time with `wicked-crew serve`. It then logs to that terminal.

**On Windows (WSL2)**, check that your Ubuntu session supports systemd user services. If systemd reports a bad unit file setting, see [Troubleshooting](#troubleshooting).

- It needs systemd: `systemctl --user status` must not say "Failed to connect to bus". If it does, add these two lines to `/etc/wsl.conf`, then run `wsl --shutdown` in PowerShell and reopen Ubuntu:

  ```ini
  [boot]
  systemd=true
  ```

- To keep it running after you close the Ubuntu window, run `sudo loginctl enable-linger $USER` once.
- The service still runs only while the Ubuntu VM is running: open Ubuntu once after a Windows restart.

## Opening Studio to another machine

By default only this computer can reach Studio, and there is no sign-in. To use Studio from another machine, turn sign-in on first, then choose how the other machine connects. In every way below the daemon itself stays on `127.0.0.1`.

| Way | Good for | Privacy |
|---|---|---|
| [SSH tunnel](#ssh-tunnel) | you, from your other computer | Private. No certificate, and Studio isn't opened to the network. |
| [Caddy with its own certificate](#caddy-with-its-own-certificate) | other people | Private. Each person's machine must trust your certificate once. |
| [Tailscale HTTPS](#tailscale-https) | other people in your Tailscale network | **Your machine and network names go into a public log.** Browsers accept the certificate without setup. |

**Use HTTPS or an SSH tunnel when you open Studio from another machine.** Over plain HTTP, Studio may load and sign you in, but the browser can block starting a chat or sending a message. This applies to both `wicked-crew serve --host 0.0.0.0` over HTTP and `tailscale serve --http`. A direct HTTP connection also carries access tokens in clear text.

**Give access only to people you trust with this computer.** Someone with `operator` rights can start work that runs code on it.

### Turn sign-in on

**1. Create an access token for yourself.** You need wicked-crew 0.28.0 or later. Run these commands as the service user. Replace the example labels and IDs. Choose a distinct, stable `--actor` for each person. Crew uses it to identify the owner of a chat. If you omit it, Crew derives the ID from the label, so repeating a label can give two people the same identity.

```bash
wicked-crew token create --label "First administrator" --actor alex --kind human --trust admin
```

It prints the token once; only a hash is stored. Keep it in a password manager. This token has `admin` rights.

**2. Create one token per teammate.** Replace `sam` each time. Use `operator` for someone you trust to run jobs on this machine. Use `observer` for someone who only follows shared work. Give each person their token privately.

```bash
wicked-crew token create --label "Project operator" --actor sam --kind human --trust operator
```

**3. Require sign-in.** Stop the daemon (Ctrl+C), or remove the service (`wicked-crew serve --uninstall-service`). Then run:

```bash
export WICKED_CREW_AUTH=required
wicked-crew serve
```

Or, for the login service, which saves `WICKED_CREW_AUTH`:

```bash
export WICKED_CREW_AUTH=required
wicked-crew serve --install-service
```

Open http://127.0.0.1:7701 in a new tab. At **Sign in to this daemon**, paste your token. Before opening a network connection, confirm the service requires sign-in. In a second shell on the service host, export your own token as `WICKED_CREW_TOKEN` through your secret store. Keep shell tracing off.

```bash
printf 'Authorization: Bearer %s\n' "${WICKED_CREW_TOKEN:?Set your client token}" |
  curl --silent --show-error --fail-with-body --header @- http://127.0.0.1:7701/api/v1/whoami
```

Check that `authMode` is `required` and that `actor.id`, `actor.kind` and `actor.trust` match the account. Stop if you see `local` or the wrong identity. Repeat this check after a restart. For another person, have them check their own account through the tunnel or HTTPS address they use.

### SSH tunnel

You need an account on this computer that you can reach with SSH. On macOS, turn on **System Settings → General → Sharing → Remote Login**.

On the other machine, run this with your user name and this computer's name, and leave it running:

```bash
ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:7701:127.0.0.1:7701 you@my-mac
```

Open http://127.0.0.1:7701 on the other machine and sign in. SSH encrypts everything between the two machines. If port 7701 is already in use there, the command stops with an error. Then choose another one: `-L 127.0.0.1:7711:127.0.0.1:7701`, and open http://127.0.0.1:7711.

To close it, press Ctrl+C in that terminal.

### Caddy with its own certificate

[Caddy](https://caddyserver.com/docs/) can create a certificate from an authority that exists only on your computer, so no name is published. Save this as `Caddyfile`, with the name the other machines use for this computer:

```
{
	auto_https disable_redirects
}

https://my-mac:8443 {
	tls internal
	reverse_proxy 127.0.0.1:7701
}
```

Start it with `caddy run --config Caddyfile`. Port 8443 is used because Rancher Desktop can already hold 80 and 443.

Each other machine must trust Caddy's root certificate once. On macOS the file is `~/Library/Application Support/Caddy/pki/authorities/local/root.crt`, on Linux `~/.local/share/caddy/pki/authorities/local/root.crt`. Copy only `root.crt`, never the key next to it. [Caddy's guide](https://caddyserver.com/docs/running) shows how to trust it on macOS, Linux and Windows. Then open `https://my-mac:8443` there and sign in.

Limit who can reach port 8443 with a firewall. Don't log request headers in the proxy: they carry access tokens. If you have your own certificate, use `tls /path/to/cert.pem /path/to/key.pem` instead of `tls internal`.

To close it, stop Caddy with Ctrl+C.

### Tailscale HTTPS

**Decide this first:** Tailscale's HTTPS certificates are issued publicly. The name of each machine that gets one, and your Tailscale network's name, appear in a public certificate log and can't be removed. If they should stay private, use one of the two ways above.

In Tailscale's admin console, under **DNS**, turn on **MagicDNS** and **HTTPS Certificates**. Then run on this computer:

```bash
tailscale serve --bg --https=443 7701
tailscale serve status
```

On macOS, if `tailscale` isn't found, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale` instead. `status` shows the address, for example `https://my-mac.example.ts.net`. Open it on the other machine and sign in. If you already serve something on 443, choose another port, such as `--https=8443`; the address then ends in `:8443`.

Use `serve`, not `tailscale funnel`: `funnel` puts Studio on the public internet.

To close it, use the port you chose. Tailscale keeps serving after a restart until you do this:

```bash
tailscale serve --https=443 off
```

### Good to know

- The token stays in that browser tab only. Reloading or closing the tab asks for it again.
- When you start the daemon by hand, `WICKED_CREW_AUTH=required` must be set every time. Never leave one of these ways open while sign-in is off. (`WICKED_RUNTIME=team` also requires sign-in.)
- If you keep the token file somewhere else with `WICKED_CREW_TOKENS`, start the daemon by hand: the login service doesn't save that variable.
- 7701 is the default port. If you start the daemon with another one, use that.
- To connect an MCP server that signs in through the browser, open Studio on this computer at http://127.0.0.1:7701.
- Voice isn't covered here: use it on this computer.
- With sign-in on, use the [identity check](#turn-sign-in-on) for other `curl` checks too. Replace `whoami` with `health` or `diagnostics`. The local CLI reads `WICKED_CREW_TOKEN`. For example, `wicked-crew status --port 7711` connects to the tunnel if you forwarded local port 7711.
- To return to a local trial, close all remote access first. A team profile always requires sign-in. On a private local profile, stop the daemon or remove the service, unset `WICKED_CREW_AUTH` and restart it on loopback.

Rights, revoking a token and signing in through your own identity provider are covered in crew's [identity and auth guide](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/auth.md).

## Upgrading

1. Let running jobs finish or stop at a question. Close remote access during the upgrade. Record the service account, sign-in policy, startup options and any custom state paths before removing the service.
2. Stop the daemon (Ctrl+C), or remove the service (`wicked-crew serve --uninstall-service`). Include the original `--port` if you chose a different port.
3. Preserve the [service’s state and data](architecture.md#check-persistence-after-a-restart). Keep the same account, database path and sign-in policy when restarting. For this walkthrough, update Crew and Interactive together.

   ```bash
   npx -y wicked-installer@latest install wicked-crew wicked-interactive
   ```

4. Restore the original environment and startup options, including any custom port and database path. For named accounts, follow [Require sign-in](#turn-sign-in-on) from step 3 and verify the identity before restoring remote access. For a default local trial use `wicked-crew serve`, or `wicked-crew serve --install-service` for the login service.
5. Check the versions: `curl -s http://127.0.0.1:7701/api/v1/diagnostics` lists crew's under `components`.

For a service that requires sign-in, use your authorized client for diagnostics. A `401` on the anonymous command can mean authentication is working. Check the running versions, repositories and a known job. If you reset Kubernetes, check each container helper’s sign-in under **Governance → Helpers**. This is separate from signing in to Studio.

## Troubleshooting

**Installing several components at once.** The direct install command and the picker without a coding tool install prerequisites first. If a prerequisite fails, the installer holds dependent work and continues with unrelated installs. Fix the first failure and rerun the command. If you selected coding tools, check each tool’s report. Crew checks its own Garden copy before setting up the cluster, even if Claude Code registration needs a manual step.

| You see | Cause | Fix |
|---|---|---|
| Chat says "No helper is signed in yet." | A helper may be missing or signed out on this installation. | Open **Governance → Helpers** and sign in where needed. Use **I’ve signed in: check again** on the sign-in card or **Check now** in the helper details. |
| Installer says "kubectl is not installed" or "No local Kubernetes yet" | kubectl isn't on PATH | macOS: install Rancher Desktop and turn on Kubernetes. Windows: turn on WSL integration for Ubuntu-24.04 (Windows step 3) and reopen Ubuntu. Then run the installer again. |
| Installer says "no kubeconfig defines a local context (rancher-desktop or docker-desktop)" | Your kubeconfig has no `rancher-desktop` context | Check that `kubectl config get-contexts` lists `rancher-desktop`, then make `kubectl --context rancher-desktop get nodes` show `Ready` (Windows: copy the kubeconfig, step 5). Then run the installer again. |
| Installer says the kubelet "sets no pod process limit of 4096 or less" | `pod-max-pids` isn't set | Set it (macOS step 3, Windows step 4), restart Rancher Desktop, check the limit prints `4096`, then run the installer again |
| Installer says Kubernetes isn't ready, or jobs say "Kubernetes isn't running" | Rancher Desktop isn't running, or Kubernetes is off | Start it, enable Kubernetes, and check `kubectl --context rancher-desktop get nodes` shows `Ready`. On Windows, run that in Ubuntu. Still failing: see the fallbacks below. |
| Installer warns that Rancher Desktop runs the containerd engine | Container Engine is set to containerd | Preferences → Container Engine → dockerd (moby), then run the installer again |
| Installer says the Docker CLI chosen by wicked-core has no working buildx plugin, the buildx check timed out, or DOCKER_BUILDKIT disables BuildKit | Docker would build crew's launcher image with its legacy builder, which leaves the launcher empty | Install buildx and check it as in [Docker image builder (buildx)](#docker-image-builder-buildx), then run the installer again |
| Install succeeded, but no worker ever starts, including after you added buildx later | wicked-core is reusing a launcher image that was built without buildx | [Check the launcher](#docker-image-builder-buildx) and remove that one image by its exact tag |
| Jobs refused because an agent "did not arm" or a container couldn't start | Most often the cluster is short of memory, or the engine is containerd. The message names the cause. | Follow the message. For memory, give Rancher Desktop 8 GB or more; for the engine, use dockerd (moby). Restart it, then retry. |
| Windows: every verify gate denied | `WICKED_FLOOR_RUNNER=container` isn't set, or the checks container can't start | Run `source ~/.bashrc`, check `echo $WICKED_FLOOR_RUNNER` prints `container` and `command -v docker` finds docker, then restart the daemon. The gate's checks report says which it was. |
| Windows reports a bad unit file setting for the service | An old generated service file can cause this error. | Stop the daemon, follow [Upgrading](#upgrading) steps 1–3, then run `wicked-crew serve --uninstall-service` and `wicked-crew serve --install-service`. Check the result before relying on automatic startup. |
| Windows: browser can't open http://localhost:7701 | The daemon isn't running in Ubuntu | Start `wicked-crew serve` in Ubuntu. If it still fails, try http://127.0.0.1:7701, or run `wsl --shutdown` in PowerShell, reopen Ubuntu, and start it again. |
| The helper’s sign-in page doesn’t open | The browser didn’t follow the provider link. | Use **Copy link** in the sign-in window and open it in your browser. |
| After signing in to Codex, the browser can’t load the final localhost page | The browser and Crew may be on different computers. | If the same sign-in window offers **Browser page didn’t load? Paste its address here**, use that field for the final address and choose **Send**. Keep the address private. |
| `npm` refuses wicked-crew, or a syntax error at start | Node older than 22.12 | Choose a compatible Node in the shell that starts Crew. See [macOS prerequisites](#1-install-the-prerequisites) or [WSL2 prerequisites](#2-install-the-prerequisites), then check `node --version` and `wicked-crew version` |
| Delivery fails at the commit step | git has no name or email | `git config --global user.name "Your Name"` and `git config --global user.email "you@example.com"`, then retry the deliver step |
| Delivery fails with a 403 when pushing | `gh` is signed in to a different GitHub account | Run `gh auth status` and sign in to an account with access. Set `export GH_ACCOUNT="your-github-login"` in the shell you use to start Crew. Close remote access before restarting the daemon or reinstalling the service. Keep the original service account, sign-in policy, database, state paths and startup flags. Verify the signed-in account with `/api/v1/whoami` before reopening access. |

### Docker image builder (buildx)

Crew's container workers start through a small launcher image. wicked-core builds it the first time it needs it. With Docker, that build needs BuildKit, which comes from the buildx plugin. Without buildx, Docker falls back to its legacy builder. The build reports success, but the launcher inside the image is empty and no worker can start. Before the installer installs crew's part of the cluster, it checks the Docker CLI that wicked-core will use.

**Install buildx** for the Docker you use:

| How Docker is installed | buildx |
|---|---|
| Rancher Desktop (dockerd), Docker Desktop, OrbStack | Included. If `docker buildx version` fails, update or reinstall the app. |
| Docker Engine from Docker's apt repository | `sudo apt-get install docker-buildx-plugin` |
| Ubuntu's or Debian's `docker.io` package | `sudo apt-get install docker-buildx`. Install it explicitly: it may not come with `docker.io`, and never comes with `--no-install-recommends`. |
| Homebrew's `docker` (for example with Colima) | `brew install docker-buildx`, then add `"cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"]` to `~/.docker/config.json` (`/usr/local/lib/docker/cli-plugins` on Intel Macs). |

Then check in the shell that starts Crew:

```bash
docker buildx version
echo "${DOCKER_BUILDKIT-unset}"
```

The first command must print a buildx version. The second must not print `0` or `false`. If it does, remove that `DOCKER_BUILDKIT` setting from your shell profile, then reinstall the service from that shell (see [Keeping it running](#keeping-it-running)).

**Find the launcher image.** wicked-core reuses the image it built, so installing buildx later does not repair an image that was built without it. Ask wicked-core for the exact name:

```bash
wicked-core seat-image status
```

The `runtime:` line names the container CLI wicked-core uses. The `floor:` line names the launcher image, for example `floor: wicked-floor:3f9a1c present`. Use the tag your output shows in the commands below. If the `runtime:` line names a different docker, such as `~/.rd/bin/docker`, use that path instead of `docker`.

**Check the launcher.** The image carries its own busybox, so you can read the launcher without starting a worker:

```bash
docker run --rm --entrypoint /busybox wicked-floor:3f9a1c wc -c /launch
docker run --rm --entrypoint /busybox wicked-floor:3f9a1c tail -n 1 /launch
```

A healthy launcher is a couple of kilobytes, so the first command prints a number well above 0. The second prints `exec "$@"`. If the first prints `0 /launch`, or the second prints anything else, the image was built without BuildKit.

**Remove only that image**, by its exact tag:

```bash
docker image rm wicked-floor:3f9a1c
```

Do not remove images by label, and do not run `docker image prune` or `docker system prune` for this. Those can delete images other work depends on. If Docker says a container is using the image, stop running jobs and the Crew daemon, then try again without `--force`. With buildx working, the next install or job builds the launcher again. Check it again with the two commands above.

### Fallbacks when the containers won't work

Use these only if the main path can't run on your machine. Each one gives up isolation, so use them on a machine with nothing sensitive on it. Set the variables in the shell that starts the daemon, or in `~/.zshrc` / `~/.bashrc` (on Windows, remove the `WICKED_FLOOR_RUNNER=container` line from `~/.bashrc`), then restart it.

**Check what you would lose.** Selecting `WICKED_FLOOR_RUNNER=sandbox`
leaves acceptance cases unrun because they need a pod, even when repository
checks pass. The `qe-author-tests` workflow’s separate verification step
runs repository tests on the service host without a sandbox. Use a trusted
checkout on a dedicated machine.

**1. Run the agents locally (no Kubernetes).** Agents run as ordinary processes on your machine, with your user's permissions.

```bash
export WICKED_SEAT_FLOOR=host
export WICKED_FLOOR_RUNNER=sandbox
wicked-crew --version
wicked-crew serve
```

- On the host, governed steps need Claude Code with its gate hook active or Codex with a bounded sandbox. A job bound to a repository also excludes Codex, including for judging. Use the container setup for independent review of repository work. Building apps is refused in this mode. An assistant available for chat can be unavailable for repository work. The installer’s local Kubernetes requirement can stay pending.
- Check **Governance → Helpers** again. Sign in on the host where needed.
- Recent Crew versions ignore `WICKED_CODEX_WORKTREE_OK`. If startup reports that it has been retired, remove it from your environment. For repository jobs that need Codex, restore the container setup and restart Crew.
- Repository checks run in the macOS sandbox on macOS. On Windows (WSL2) they need bubblewrap (`sudo apt install -y bubblewrap`), or fallback 2.

**2. Run repository checks without a sandbox.** If every verify gate is still denied because no sandbox is available:

```bash
export WICKED_FLOOR_RUNNER=sandbox
export WICKED_REPO_CHECKS_UNSANDBOXED=1
```

When no sandbox can start, this setting allows repository scripts to run with your user’s permissions and no write boundary. Check the reported isolation level. Use only trusted scripts in an isolated test environment and remove the setting before returning to normal work.

### Where to look

- For a manual start, read the terminal running `wicked-crew serve`. For a login service, look for `daemon-stdout.log` in the Crew state directory, normally `~/.wicked-crew`.
- `curl -s http://127.0.0.1:7701/api/v1/diagnostics` shows component versions, recent errors, the cluster and the skills status.

Include the affected versions, the step that failed and the smallest relevant excerpt. Remove private details, paths, sign-in links, URLs and credentials before sharing any output.
