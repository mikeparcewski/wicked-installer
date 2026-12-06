```
 _      _            _ 
 __      _(_) ___| | _____  __| |
 \ \ /\ / / |/ __| |/ / _ \/ _` |
  \ V  V /| | (__|   <  __/ (_| |
   \_/\_/ |_|\___|_|\_\___|\__,_|

  _           _        _ _           
 (_)_ __  ___| |_ __ _| | | ___ _ __ 
 | | '_ \/ __| __/ _` | | |/ _ \ '__|
 | | | | \__ \ || (_| | | |  __/ |   
 |_|_| |_|___/\__\__,_|_|_|\___|_|
```

> Registry-driven installer for the wicked-\* AI developer ecosystem.

[![npm version](https://img.shields.io/npm/v/wicked-installer)](https://www.npmjs.com/package/wicked-installer)
[![license](https://img.shields.io/npm/l/wicked-installer)](LICENSE)

---

## Quick start

```
npx wicked-installer
```

Interactive TUI — pick a bundle or select products individually. Detects which AI coding CLIs you have installed and guides you from there. When it asks **"Add the tools to which coding agents?"**, selecting none skips per-agent setup: the command-line tools install once for the machine, and Wicked Garden goes to Claude Code if it is installed.

Step-by-step setup for Wicked Crew on macOS and Windows (WSL2), including the local Kubernetes cluster it needs: [Install guide](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/INSTALL.md).

---

## CLI

```
npx wicked-installer                 Interactive install
npx wicked-installer list            List available products
npx wicked-installer install <ids>   Install specific products (space-separated)
npx wicked-installer pack <verb>     Third-party skill packs (add/remove/list/check)
npx wicked-installer mcp upsert|remove <key>   Write/remove one MCP server in your CLIs
npx wicked-installer status          Show detected CLIs, installed products, capability
                                     readiness, and where wicked-garden is installed (per host)
npx wicked-installer --version

Flags:
  --dry-run              Print the exact plan (target dirs, commands) and write nothing
                         into any target — no npm/npx/cargo/git installs, no downloads,
                         no copies (per-CLI scripts may stage into the OS temp dir, §13)
  --claude-home <dir>    Claude Code config dir to register wicked-garden into
                         (repeatable; default: $CLAUDE_CONFIG_DIR, else ~/.claude)
  --source-root <dir>    Register wicked-garden from the local checkout
                         <dir>/wicked-garden instead of the published marketplace
  --force                Passed through to the per-CLI install scripts (interactive)
  --offline              Readiness check makes no network lookup (an npx fallback is
                         reported as not checked)
```

`install <ids>` resolves required dependencies first (garden pulls in wicked-vault; crew pulls in
wicked-estate, wicked-garden and wicked-vault),
installs each product directly, and exits 1 if any of them failed. With `--dry-run`
every product type prints its plan and nothing is installed or written — the only process
a dry run may start is the read-only `claude --version` probe the Claude plugin plan is
derived from.

A **retired** product (`wicked-testing`, `wicked-brain`) is never installed: no `--all`, bundle
or default selects one on any CLI path, and naming one — or a product that requires one —
exits 1 with what replaced it, before anything is acquired.

### Delivered is not ready

The summary grid says what each CLI got: `registered` (wired into the host — a Claude Code
plugin, an MCP server, a settings hook), `copied` (skill files placed, nothing registered),
`acquired` (a binary), `manual`, or `planned` (`--dry-run`). Then a **readiness check** reads
each delivered product's `capabilities` (registry.json) and reports every capability `ready` or
`pending`, with the reason and the fix for each unmet need:

- **launcher** — on PATH, and its read-only self-check passes (`wicked-garden doctor`). Garden
  skills on Codex / OpenCode / Pi / Antigravity reach their scripts only through it. The check
  runs the self-check with `UV_OFFLINE=1`, so it never downloads: when the launcher's uv Python
  environment is not built yet, the need is `pending` (uv fetches about 28 MiB at first use),
  and running `wicked-garden doctor` once online builds it. uv may still write locally: it
  leaves an empty environment under the launcher's cache dir when it cannot build one offline,
  and it builds the full environment from uv's own cache when that already holds every package. Only
  `install-codex` on a Codex with `codex plugin` installs it (`npm install -g wicked-garden`,
  because that package is the plugin's marketplace); the others do not.
- **python** — `python3` / `python` (`py -3` on Windows) at the floor (3.10 for garden).
- **backend** — on PATH: `wicked-vault` for garden's evidence gate, `wicked-estate-mcp` for
  mem/search (optional), `wicked-crew` for the daemon. An estate binary the installer put in
  `~/.local/bin` (or `~/.cargo/bin`) off PATH still counts: the MCP entries use its absolute
  path, and the line says how to put the dir on PATH.
- **hooks** — `n/a` on Codex and Antigravity, which have no hook events (INTERFACE.md §8.4),
  and on Pi and OpenCode unless the product shipped its own adapter (`hooks/pi-extension.ts`,
  `hooks/opencode-plugin.ts`) and the script installed it: no hook is installed there and
  nothing blocks on its own; the evidence gate runs only when a skill calls it.

An `npx` fallback is never `ready`: it fetches the package at first use, so it fails offline.
A missing launcher whose registry answers reads `pending — only the npx fallback is available`;
with the registry unreachable, `pending — the npx fallback cannot resolve it`. Pending never
fails the install; the closing line says how many capabilities still need something.
`--offline` skips the registry lookup, `--dry-run` checks PATH only (spawns nothing — a need found
on PATH but not run makes the capability `unchecked`, never `ready`), and
`status` runs the same check for the CLIs it detects.

### wicked-estate without Rust

wicked-estate (the knowledge and full bundles) installs from its GitHub release: the prebuilt
archive for your platform (macOS arm64/x64, Linux x64/arm64 glibc, Windows x64), checked
against the release's `SHA256SUMS`, with `wicked-estate` and `wicked-estate-mcp` placed in
`~/.local/bin`, recorded (with each binary's sha256) in
`~/.local/share/wicked-installer/releases/<name>.json`. A re-run downloads nothing only while
both binaries still hash as installed. A checksum mismatch, a missing checksum file or a failed
download installs nothing and says why, and a failed replacement restores the previous pair.
The Claude Code and OpenCode MCP entries run that verified install, even when an older copy is
on PATH; `node <installer>/dist/install-claude.js uninstall wicked-estate --purge-binaries` removes
only binaries that still hash as installed (a file that was in `~/.local/bin` before the first
release install, and was not put there by this installer, is kept as `<name>.replaced-<time>`). `cargo install` is used only when the release has no archive for your
platform; without a Rust toolchain that case fails with the fix (install Rust from
https://rustup.rs, then `cargo install wicked-estate wicked-estate-mcp`). When `~/.local/bin`
is not on PATH, the Claude Code and OpenCode MCP entries use the absolute path, and the install
says how to add the dir to PATH.

### wicked-crew: uv, the start command, and readiness

wicked-crew's daemon builds its skills environment with `uv sync` (once per skills baseline), so
**uv** must be present before a job can launch. When wicked-crew is being installed and `uv` is
missing, the installer installs it with [astral's official installer](https://docs.astral.sh/uv/getting-started/installation/):
the interactive flow asks first, and `npx wicked-installer install wicked-crew` runs it directly. If
that is declined or fails, the installer **stops before installing anything** and prints the one
command to run yourself:

- **macOS / Linux:** `curl -LsSf https://astral.sh/uv/install.sh | sh`
- **Windows:** `powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"`

Installing wicked-crew in any way also installs **wicked-estate** (crew requires it: adding a
repository in Studio runs onboarding's index phase on the `wicked-estate` tool), and pulls in
wicked-garden and wicked-vault — the skills every governed worker follows.

estate's binaries, and uv when astral's installer places it, land in `~/.local/bin`, which is **not**
on macOS's default PATH. Put the directory on PATH so the daemon and your shell find them:

- **macOS (zsh):** `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile`, then open a new terminal.
- **Linux (bash):** the same line into `~/.profile`.
- **Windows:** `%USERPROFILE%\.local\bin` — astral's uv installer adds it to the user PATH; otherwise add it via Environment Variables.

The install's end message names the start command (`wicked-crew serve`) and the Studio URL
(`http://127.0.0.1:7701`), and the readiness check lists wicked-crew as **pending** (not ready)
while `uv`, wicked-estate or wicked-garden is still missing.

### wicked-crew: local Kubernetes

Crew's governed seats run as pods on a local Kubernetes cluster: Rancher Desktop. Docker Desktop's Kubernetes
can't set the pod process limit crew needs. The readiness check's `kubernetes` need reads kubectl, a local context
(`rancher-desktop`, then `docker-desktop`, or `WICKED_K8S_ADMIN_CONTEXT`; never the current context), the kubelet's pod process limit
(4096 or less) and whether crew's part of the cluster is installed. After install, when the cluster can hold
seats, the installer runs `wicked-core cluster install --admin-context <ctx> --home ~/.wicked-crew` with the
engine crew carries; the engine proves the pod process limit and NetworkPolicy enforcement and refuses a cluster
that fails either. A stopped, remote or unlimited cluster is left as it is, with the fix printed.

On native Linux (not WSL2), a single-node kind or k3s cluster works too: after the desktop contexts, the check
tries `kind-<cluster>` contexts and then k3s's `default`, and prints that cluster's own fixes (see "Kubernetes on
Linux" in the wicked-core README). A loopback API server can be a tunnel to another machine, so the installer
never installs crew's part into a context it picked by name: it prints the `wicked-core cluster install` command
to run, or installs when you name the context with `WICKED_K8S_ADMIN_CONTEXT`.

On Rancher Desktop, choose the dockerd (moby) container engine (Preferences → Container Engine). With
containerd, crew's floor images aren't visible to the kubelet and seats won't start (wicked-core#1449). The
installer reads the node's engine (read-only) and prints this line before the cluster install when it finds
containerd; it never changes the setting.

### Uninstall

Remove a product's integrations from every bundled host, or select hosts with `--cli`:

```sh
npx wicked-installer uninstall wicked-garden
npx wicked-installer uninstall --all --cli codex,pi --dry-run
npx wicked-installer uninstall --all --json
```

`--all` selects every product recorded in each host's install marker. Home overrides are
`--claude-home <dir>` (repeatable), `--codex-home <dir>`, `--opencode-home <dir>`,
`--pi-home <dir>` and `--gemini-home <dir>` (alias `--antigravity-home`). Each script also
supports `node <installer>/dist/install-<cli>.js uninstall <ids...> | --all` with
`--dry-run`, `--json` and its home flag. A script with no marker exits 2; the central command
reports that host as not installed. A removal failure exits 1 and keeps the failed marker entry.

Removal checks recorded skill names and their `SKILL.md` signatures, leaving symlinks and
changed skills in place. Old markers without skill names use the product prefix and the same
signature check. OpenCode and Pi hook adapters are removed when recorded and unchanged since the
install; an edited one is moved to `wicked-installer/kept-skills/` and reported. OpenCode MCP entries
are removed only when they run the product binary directly; other commands need manual removal.
An OpenCode or Codex MCP entry with settings the installer did not write (an environment, a timeout) is copied to
`wicked-installer/kept-skills/` before it is removed, and the report names the copy. A re-install changes only an
OpenCode entry's command and keeps the rest.
Removing an OpenCode MCP entry rewrites its config as JSON and drops JSONC comments, as the
install-time `skills.paths` write does; the install and removal reports both state when this happens.
Codex removes recorded plugins and removes a marketplace only when the installer added it and
no remaining marker entry uses it. Claude plugins are unregistered through `claude plugin uninstall`
with the config dir pinned; the Claude marketplace stays, with its removal command reported.
OpenCode `skills.paths` stays because its addition was not recorded.

Shared, machine-scoped binaries stay installed. `--dry-run` reports planned removals and writes
nothing. The four Codex, OpenCode, Pi and Antigravity scripts still refuse `status`; use
`npx wicked-installer status` for host status. Legacy copies reported during install can be
removed with `npx wicked-installer cleanup-legacy` after its registration and ownership checks.

### Codex — wicked-garden as a plugin

On a Codex with `codex plugin` (codex-cli 0.163+), the Codex script registers garden as a
**plugin** instead of copying its skills into `$CODEX_HOME/skills`. Run it by picking Codex in
`npx wicked-installer`, or directly with
`node "$(npm root -g)/wicked-installer/dist/install-codex.js" wicked-garden [--dry-run]`:

1. The plugin source is a durable copy of garden that ships `.codex-plugin/plugin.json`: a
   `--source-root` checkout, else the global npm package (`npm install -g wicked-garden`, then
   `$(npm root -g)/wicked-garden`; registry.json marks garden `install.codexPlugin: true`, and no
   other product is installed globally this way). It is never a temp staging dir, because Codex keeps reading
   the marketplace root.
2. `codex plugin marketplace add <that root>` registers the local marketplace `wicked-garden`.
   A marketplace of that name that this installer did not add is used as it is; `--force`
   repoints a local one (never a git one, whose ref and sparse paths a re-add would lose). Then `codex plugin add wicked-garden@wicked-garden` installs the plugin (Codex
   copies it to `plugins/cache/wicked-garden/wicked-garden/<version>/`). The plugin is re-added
   only when the version changes.
3. Every loose skill the marker records this installer copying for garden is removed. A removed
   skill is moved to `$CODEX_HOME/wicked-installer/pruned-skills/<time>/`. A marker written before
   skill names were recorded holds only a count, which proves garden was installed but not which
   directories. In that case the `<product>-*` directories named the way the installer names them
   (`SKILL.md` name = directory name) are counted and listed under `--dry-run`, but left in place.
   `--prune-legacy-skills` removes them. A symlink is never removed. When the marker is unreadable,
   nothing is removed and the file is kept aside as `codex-install.json.unreadable-<time>`.
4. `wicked-estate` MCP: the plugin declares the server itself, and its launcher finds the binary at
   start, looking at `WICKED_ESTATE_MCP_BIN`, then PATH, then `~/.local/bin`. The current binary is
   the highest `wicked-estate --version` among those locations and `~/.cargo/bin`, unless
   `WICKED_ESTATE_MCP_BIN` is set, in which case that one wins. A `wicked-estate` entry in your
   Codex config takes precedence over the plugin's. So:
   - an entry pointing elsewhere gets only its `command = …` line replaced in
     `$CODEX_HOME/config.toml`, so every other setting stays (`codex mcp add` would rewrite the
     whole entry). The file is backed up and written atomically; if `codex mcp get` does not read
     back the new command with everything else unchanged, the backup is restored;
   - an entry written in any other form (dotted keys, a key under `[mcp_servers]`, an inline
     table, a repeated table) is not touched and is never treated as missing; the summary says
     what to change. The file's permissions are kept, and a symlinked `config.toml` is edited
     at its target;
   - garden's launcher stays in the path. It is what adds `--readonly` for
     `WICKED_ESTATE_READONLY` and run markers, and what refuses an unpinned governed unit. So the
     plugin's own server, or a config entry running `wicked-garden run scripts/estate_mcp.mjs`, is
     never replaced by a direct-binary entry. When the launcher would not start the current binary
     (for example, it sits only in `~/.cargo/bin` off PATH), the summary says how to fix PATH or
     set `WICKED_ESTATE_MCP_BIN`. A config entry that already runs the binary directly is
     repaired, and the summary notes that it overrides the plugin's launcher. Any other command
     (a wrapper such as `npx …`) is left alone.

   An older `~/.cargo/bin` copy that shadows the current binary on PATH is reported.

A re-run with nothing new changes nothing and says so line by line. A Codex without
`codex plugin`, or a garden release without `.codex-plugin/`, gets the copy path as before. On
the copy path, skills are now recorded by name, so a skill a later release drops is removed.
Every `codex` call carries `CODEX_HOME` = the target home (`--codex-home`). After another CLI,
the picker runs Codex with `--skip-binaries --plugin-packages`: binaries are not re-acquired,
but garden's npm package (the plugin's marketplace) is installed. An installer-owned
marketplace whose checkout was moved or deleted is removed and re-added, but only while the
plugin is enabled.

### `cleanup-legacy` — remove old unregistered wicked-garden copies

```
npx wicked-installer cleanup-legacy --dry-run   # what would be removed
npx wicked-installer cleanup-legacy
```

Earlier installers left copies Claude Code never loads: a bare `~/.claude/plugins/wicked-garden/` and
skills/hooks recorded by an older `install-claude.js`. `install` only reports them. This verb removes
them, per config dir, only once the plugin is registered there and every entry is proven to be
garden's own. One refused entry removes nothing in that dir and exits 1. Nothing outside the config
dir is touched. Contract: INTERFACE.md §12.6.

### `mcp` — one MCP server, every CLI

```
npx wicked-installer mcp upsert acme-notes --command node --arg ~/acme/dist/server.js --json
npx wicked-installer mcp remove acme-notes --json
```

Writes one MCP server (not a registry product) into each detected CLI, idempotently by key
(`^[a-z][a-z0-9-]{0,63}$`): a re-run with the same command and args reports `converged` and
writes nothing. `--cli all|claude,codex,opencode,antigravity,pi` picks targets (default: every
detected CLI), `--dry-run` writes nothing, `--force` lets claude overwrite a same-name entry
this installer did not write, and `--<cli>-home <dir>` points at a non-default home.

| CLI | How |
|---|---|
| Claude Code | `mcpServers.<key>` in `.claude.json` (backup, atomic write, recorded as `mcp-server:<key>` so `status`/`uninstall` see it) |
| Codex | `codex mcp add` / `codex mcp remove`; an entry's own settings (env, timeouts) are copied to `wicked-installer/kept-skills/` before codex drops them |
| OpenCode | `opencode mcp add` for a new entry; an existing entry gets its command updated in place, other settings kept; remove is a manual step (opencode has no `mcp remove`) |
| Pi, Antigravity | `unsupported` — no stated MCP target |

There is no `--env`: an entry this creates carries no environment (an existing entry's own settings are
kept, as above), and the CLI launches the server with
your shell environment — export the secret the server's documentation names there. `--json`
prints one envelope `{verb, key, command, args, dryRun, clis: [{cli, result, target, detail}]}`;
exit 0 unless a CLI failed, 2 for bad arguments. Contract: INTERFACE.md §12.5.

---

## wicked-garden is a registered Claude Code plugin

Claude Code only loads plugins it has **registered** — a marketplace entry plus an
install record whose payload lives in `<configDir>/plugins/cache/<marketplace>/<plugin>/<version>/`.
That cache is also the first place wicked-crew's skills discovery reads (crew 0.18+ then falls back to the
npm-global `wicked-garden` package; see below). A bare copy
under `~/.claude/plugins/wicked-garden/` (what `npx wicked-garden install` produces,
always into `~/.claude` whatever `CLAUDE_CONFIG_DIR` says) is loaded by nothing.

So when the `claude` CLI is present, every garden install path — `install wicked-garden`,
the interactive path with Claude Code selected (the picker hands `install-claude.js` the
other products, then registers garden itself), and the interactive zero-CLI path —
resolves the active config dir(s) the same way: `--claude-home` flags,
else `CLAUDE_CONFIG_DIR` (a list split on `:` or `,`; on Windows on `;` or `,`;
authoritative when **set** — a set-but-empty value is an error, not a fall-through),
else `~/.claude`. For **each** dir it probes (`claude --version`, plus the on-disk
registration state) and then runs only what that state calls for, with
`CLAUDE_CONFIG_DIR=<target>`:

```
claude plugin marketplace add https://raw.githubusercontent.com/mikeparcewski/wicked-garden/main/.claude-plugin/release-marketplace.json   # only when the marketplace is absent
claude plugin install wicked-garden@wicked-garden   # or `update` when a healthy install exists
```

then re-derives from disk that the marketplace entry, the install record (with a real
version) and the payload under `<target>/plugins/cache/wicked-garden/wicked-garden/<version>/`
(with a matching `plugin.json` version) all exist. If the run added the marketplace and the
install then fails, the add is rolled back (`claude plugin marketplace remove wicked-garden`)
unless rollback would touch unreadable state or remove an intact prior plugin or a currently healthy registration.
Native marketplace removal also deletes its plugin records and enabled settings, so a repaired marketplace
is kept when needed to preserve the pre-existing plugin; the failed update still exits with an error.
After a failed update the installer does not uninstall a previously healthy plugin, and still exits with an error. The
error reports the current registration from disk; it does not claim an update succeeded or
that a payload damaged by the native CLI is healthy. Fresh/repair attempts with no healthy prior record
clean up a readable partial record; failures before attempting install/update do not uninstall existing state.
With several config dirs each is registered in order and reported — a failure in a later dir
leaves earlier dirs registered. A marketplace already registered from another source (say,
a local checkout) is kept as-is. `--source-root <dir>` registers `<dir>/wicked-garden` as the
marketplace instead of GitHub. `--dry-run` prints the same probes (`probe:` lines) and exactly
the commands a live run would execute (`dry-run:` lines); the only thing it spawns is
`claude --version`.

The URL in the `marketplace add` above is garden's published catalog: its entry pins the release tag (`v<version>`), so Claude Code installs the tree npm ships under that version, and a refresh moves it to the next release. With `--source-root <dir>`, the checkout's own `.claude-plugin/marketplace.json` (`"./"`) is added instead, so the checkout itself is installed.

**Install leaves legacy copies in place and reports them.** A bare
`~/.claude/plugins/wicked-garden/` (from `npx wicked-garden install`) or a skills/hooks copy
an earlier `install-claude.js` recorded in its marker is detected and reported.
`wicked-installer cleanup-legacy` removes those copies after its registration and ownership checks.

**The garden crew reads moves with the train.** Which copy crew loads depends on the daemon's own
environment. A crew started with this shell's `CLAUDE_CONFIG_DIR` reads that plugin cache. One started
without it (a service or login item) reads `~/.claude`, then the npm-global `wicked-garden`, then Codex's
plugin cache. `WICKED_CREW_SKILLS_SOURCE`, when set, is the only source. Except for that override, crew
passes over a copy older than its floor.

So whenever the install set includes wicked-crew and an npm-global `wicked-garden` exists that is older
than the published `wicked-garden@latest`, the installer runs
`npm install -g --prefix <the prefix that owns that copy> wicked-garden@latest` and checks that the copy
moved. It does this even when a plugin cache already satisfies crew here. A run that leaves the copy behind
fails, and so does the whole install.

There are three exceptions:
- **Registry lag:** when the published version is still older than crew's floor (just after a publish), the
  train step skips the npm copy. The floor check then installs once only if no copy crew accepts exists;
  otherwise the npm copy stays as it is until the next install.
- **No published version:** when npm cannot say what is published (offline), the summary notes that the
  copy was not checked.
- **Opt-outs:** `WICKED_CREW_SKILLS_SOURCE` and `--source-root` skip the step.

Except under `--dry-run`, where nothing has changed yet, the summary then names the copy crew will use (`crew will use wicked-garden <version> (<source>, <path>)`),
judged by crew's floor rule. When `CLAUDE_CONFIG_DIR` is set, it also names the copy a crew started without
it would use, if that is a different one. A view with no usable garden gets a `warning:` line.

State is read from `plugins/known_marketplaces.json` / `plugins/installed_plugins.json`
(what `claude plugin marketplace list --json` / `claude plugin list --json` print) rather
than by running those commands, because they initialise `<configDir>/.claude.json` as a
side effect. Nothing is written into `skills/`, `settings.json` or `.claude.json` for
garden — those writes remain only for products that need them (wicked-estate's MCP block).

When **no** Claude Code CLI is present the direct path (`install wicked-garden`) falls
back to `npx wicked-garden install` and says so: *copied to ~/.claude/plugins/wicked-garden;
not registered — Claude Code not detected*. On the interactive path, where you chose Claude
Code as the target, garden is instead reported as a **manual step** and nothing is copied —
a copy Claude Code never loads is not an install of what you selected. A Claude Code that is
present but fails `claude --version` is
an **error**, never a fallback. Per-product results stay independent — a garden failure never
uninstalls estate or bus, and the run exits non-zero if any product failed; with several config
dirs a failure in a later dir leaves earlier dirs registered (reported, not undone). Install leaves
legacy copies in place and reports them; `wicked-installer cleanup-legacy` removes them after its
registration and ownership checks. `--source-root` never falls back either:
the bare copy would install the published package, not your checkout. `install-claude.js`
itself never installs a plugin (handed one directly, it reports a manual step and writes
nothing) and imports nothing outside `node:` builtins.

`status` prints, per active config dir, the marketplace (and its source), the
installed version/scope, the cached versions, the enable switch, and a verdict:
**registered** only when the marketplace entry, the install record (every selected record
carrying a real version) and a payload whose `plugin.json` version matches the record all
exist; **partially registered (…)** naming what is missing; **copy only (unregistered)**
for a bare `plugins/wicked-garden` copy; **not installed**; **unreadable (…)** when a
state file — or any path component below the config dir — is a symlink, resolves outside
the config dir, or cannot be read. The **overall** line is the worst state across the
active dirs (unreadable > not installed > copy only > partial > registered); Claude Code
counts as installed only when every active dir is registered.

wicked-garden is installed **per host**. For Codex, OpenCode, Pi and Antigravity, `status`
reads the host's install marker (`<home>/wicked-installer/<cli>-install.json`) and checks the
files it names: Codex's cached plugin payload (`plugins/cache/<marketplace>/<plugin>/<version>/`
with a manifest at the recorded version and every skill it counted, and the plugin configured in
Codex's `config.toml`; a plugin that is disabled there or no longer configured falls back to the
loose skills the installer kept), or every copied skill
directory the marker names (OpenCode also needs them registered in `skills.paths`). A marker
whose files are gone is **broken**, never installed. The Pi, OpenCode and Antigravity scripts now
keep earlier products' marker entries and record each copied skill directory's name.
The product list shows the hosts garden is installed on, and `status` exits 1 when garden is
installed on no host, or is broken (partially registered, unreadable, files gone) on any. `status` runs no `claude plugin …`
command. Its CLI detection is read-only: the `claude --version` probe (verified to write
nothing) plus the pre-existing product-status probes (`<cli> --version` for the other
detected CLIs) — no install, no write.

---

## Skill packs (the wicked-garden extension contract)

Third parties extend the wicked-garden catalog with **packs** — a
`wicked-pack.json` manifest plus a `skills/` tree following the
`{vendor}-{domain}` router / `{vendor}-{domain}-{role}` worker contract.
This command is the single acquisition path (garden's own
`npx wicked-garden pack install` delegates here):

```
npx wicked-installer pack add acme-seo-pack        # npm package spec
npx wicked-installer pack add ./acme-seo-pack      # local directory
npx wicked-installer pack remove acme-seo          # the MANIFEST name (wicked-pack.json "name"),
                                                   # not the npm spec — see `pack list`
npx wicked-installer pack list                     # what garden's runtime discovers
npx wicked-installer pack check ./acme-seo-pack    # conformance gate only
```

`pack add` fetches the source, runs wicked-garden's shipped conformance
gate (fail-closed; `--force` to override), copies the pack to
`~/.something-wicked/wicked-garden/packs/installed/<name>`, makes its
skills visible to **Claude Code** (`<config dir>/skills/` of every active
config dir — `$CLAUDE_CONFIG_DIR` when set, else `~/.claude` — or skips the
copy when the pack ships as a Claude Code plugin), and registers it with the
garden runtime (catalog + crew specialist routing + peer-floor probe).

**Your edits are never overwritten (issue #48).** Each config dir gets a
record, `<config dir>/wicked-installer/packs/<name>.json`: the installation
id, source, version, destination and the sha256 of every file written.
Before anything changes, `pack add` compares every destination with it.
A file you edited, a file you added inside an installed skill, or a
same-named skill the pack does not own **holds** the whole update: nothing
is changed (installed copy, skills and registration stay as they were), and
the paths are listed with the installed and incoming versions. Nothing is
merged; back up or move those paths and re-run. A clean update re-creates
owned files you deleted and removes obsolete files only while they are
unchanged. `pack add --dry-run` prints the same classification (unchanged,
missing, new, obsolete, edited, added, foreign). `pack remove` deletes only
unchanged files it wrote, keeps and lists the rest, and says the cleanup is
incomplete (exit 1). A pack installed by 0.8.1 or earlier (no record) is
adopted only in `~/.claude` (the one place that installer wrote), only for
skill dirs byte-identical to the pack's installed copy and claimed by no
other pack; anything else is held. Identical bytes alone are not ownership:
a skill you copied in by hand is never adopted or removed. A link on an
owned file's path is never followed. Install provenance is kept outside the
pack's own files, in `~/.something-wicked/wicked-garden/packs/recorded/<name>.json`; it
keeps the inventory of a pre-record `~/.claude` install until a run that covers
`~/.claude` migrates it, and `pack remove` from another config dir reports
those old copies instead of calling the cleanup complete.
Validation and registration are wicked-garden's own tooling — this command
never re-implements them.

**Honest scope note:** skill visibility for the *other* supported CLIs
(Codex, Antigravity, OpenCode, Pi) is not wired for packs yet; the per-CLI
install-script seam (INTERFACE.md) is where that lands. Provenance is
recorded (source URL + content hashes) but packs are **not signed** —
install only from sources you trust, as with any npm dependency.

Pack authoring guide: wicked-garden's `docs/extending.md`.

---

## Bundles

| Bundle | What it installs | Best for |
|---|---|---|
| `quick-start` | wicked-crew + wicked-bus, plus crew's requirements wicked-estate + wicked-garden + wicked-vault (and uv, if missing) | Fastest path to a governed multi-agent session — daemon up, Wicked Studio open, first job in under five minutes |
| `garden` | wicked-bus + wicked-garden | Recommended starting point for Claude Code users — evidence-gated work, graph-aware refactoring, and the full 40-specialist QE domain |
| `knowledge` | wicked-bus + wicked-estate | Persistent memory, knowledge, and code-graph layer — everything else queries it |
| `creative` | wicked-interactive + wicked-crew | The document & render engine (HTML/PDF/PPTX), driven through Crew + the AI workflow console (Studio ships inside Crew) |
| `full` | wicked-bus + wicked-estate + wicked-garden + wicked-interactive + wicked-crew | The complete wicked-\* experience |

Required dependencies resolve automatically: wicked-garden requires **wicked-vault** (the evidence backend its gate re-derives against), and **wicked-crew** requires **wicked-estate** (adding a repository in Studio runs onboarding's index phase on the `wicked-estate` tool) and pulls in **wicked-garden** (and so **wicked-vault**) — the skills every governed worker follows. So any selection containing garden installs vault, and installing **wicked-crew** in any way also installs wicked-estate, wicked-garden and wicked-vault. When crew is installed and `uv` is missing, the installer also installs uv — see [wicked-crew: uv, the start command, and readiness](#wicked-crew-uv-the-start-command-and-readiness).

---

## Products

| Product | Status | What it does |
|---|---|---|
| [wicked-estate](https://github.com/mikeparcewski/wicked-estate) | stable | What your agents know: a code graph over 114 languages, memory and knowledge, in a local CLI and MCP server (33 MCP tools across 3 domains). Holds your data sources' structure, never their rows. |
| [wicked-bus](https://www.npmjs.com/package/wicked-bus) | stable | Durable event fabric for agents — restart-durable at-least-once delivery with dead-lettering and replay. Zero infra (embedded SQLite), single-host. |
| [wicked-garden](https://github.com/mikeparcewski/wicked-garden) | active | Curated toolkit for what coding agents can't do alone. Claude Code plugin. Includes the 40-specialist QE domain (acceptance testing, evidence-gated, no self-grading). |
| [wicked-interactive](https://github.com/mikeparcewski/wicked-interactive) | stable | Foundation-plane document & render engine (HTML/PDF/PPTX + version lineage) that wicked-crew spawns and proxies — surfaced through studio, not visited directly. |
| [wicked-studio](https://github.com/mikeparcewski/wicked-studio) | active | The ADE (agentic development environment) for running a team of coding agents: jobs started from a chat, the decisions that need you, Apps over your databases built in a chat, Ask a question of your data, and the Knowledge map. Ships bundled inside wicked-crew. |
| [wicked-core](https://github.com/mikeparcewski/wicked-core) | active | The execution engine + governance hook binary behind wicked-crew. Ships inside the `wicked-core-ts` platform package wicked-crew pins (crew 0.17.0 pins core-ts >= 0.15.25); nothing to install separately. |
| [wicked-crew](https://www.npmjs.com/package/wicked-crew) | active | The harness for the coding agents you already use: sandboxed agents, and by default a different agent reviews the work. Gates report the checks that actually ran. Runs Apps, and agents read your databases only through one read-only gate. Includes Wicked Studio. |

> **Skills on every host:** wicked-bus ships skills for every agent host (registry `install.hostSkills`). The direct `install <products>` path delivers them to every detected host (Claude Code, Codex, OpenCode, Pi, Antigravity) through that host's own script (installer#87, installer#100). A same-named skill dir you made is moved to `wicked-installer/kept-skills/` under that host's home first, never overwritten, and the summary names where it went, even when the install then fails. The interactive path delivers them to the hosts you pick, and to none when you pick none. Under `--dry-run` the plan is printed and nothing is spawned. A host that fails gets a warning with the command to re-run; the bus itself works without them.

> **Dependency, not a product:** `wicked-vault` (npm) is in the registry only so dependency resolution can install it — it is wicked-garden's required evidence backend, not a standalone pick.

<!-- historical -->
> **Retired products** — do not install:
> - `wicked-testing` (retired 2026-08, v0.11.0 final): QE capabilities moved to wicked-garden's `qe` domain; acceptance gate is now wicked-crew.
> - `wicked-brain` (retired 2026-08): memory + knowledge absorbed into wicked-estate. npm package deprecated.
<!-- /historical -->

---

## Supported CLIs

Claude Code · Cursor · Codex · Kiro · OpenCode · GitHub Copilot · Antigravity · Pi

---

## License

MIT
