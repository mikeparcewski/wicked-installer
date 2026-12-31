# Changelog

All notable changes to wicked-installer are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow semver.

## [Unreleased]

## [0.12.0] - 2026-12-31

### Added

- Crew installs check for a stable Node.js 22.12 or later before installing dependencies. Readiness lists Git, commit identity and GitHub access separately so you can tell which tasks need attention.

### Changed

- **Remote access in the install guide.** The guide covers wicked-installer 0.12.0 and wicked-crew 0.29.0. It explains how to turn on sign-in and open Studio over an SSH tunnel, Caddy with your own certificate, or Tailscale HTTPS. It covers the public certificate record for Tailscale names and why chat can fail over remote HTTP. The guide still identifies the last versions checked end to end.

### Fixed

- **PATH line for wicked-estate.** When the directory holding `wicked-estate` is not on PATH, the installer prints the exact line for zsh, bash or fish and names the right directory: npm's global bin dir for an npm install, `~/.local/bin` for the release archive layout. The line puts the directory first on PATH through your own startup files: `~/.zprofile` and `~/.zshrc` for zsh (`~/.zprofile` runs after macOS's `path_helper`, so an older copy in a system folder cannot win), `~/.bashrc` and bash's login file (`~/.bash_profile`, else `~/.profile`) for bash, and `fish_add_path --prepend` for fish. A `command -v wicked-estate && wicked-estate --version` check and its expected output follow. Each line is added once, on a line of its own, even when the file has no final newline. The uv PATH advice and the install guide use the same lines. The installer still writes no shell file, and prints nothing when the directory is already on PATH. On macOS, only the release archive layout gets a note on the quarantine mark a hand-copied file can carry.
- An MCP update or uninstall preserves entries you created or edited. When an earlier Claude Code replacement has a saved original, the installer keeps it available for recovery. Codex recovery instructions now name the affected profile.
- A failed Crew upgrade in the picker leaves the cluster untouched even if a second coding tool successfully copies its assets. Required checks that could not run remain visible in the final message.
- Windows installs use the native ZIP extractor for Estate. Bare npm commands use executable extensions when the shell script and Windows launcher share a name.
- `uninstall` names the plugin copy that an install without the Claude Code CLI left in `plugins/<id>`, when it is in a config folder that `uninstall` checks: `--claude-home`, else `CLAUDE_CONFIG_DIR`, else `~/.claude`. It said "not installed" before. The copy is not deleted, because the installer cannot tell who put it there (#131).
- On Windows, the advice after a failed skills step lists the arguments of the retry, and prints no line to paste, when one of them holds `%` or `!`. cmd.exe could have changed the path in such a line: `%NAME%` when that variable is set, `!NAME!` when delayed expansion is on (#96).
- Before it installs or repairs Crew's part of a local cluster, the installer checks that the Docker CLI chosen by wicked-core has a working buildx plugin. Without buildx, it skips that step and says how to install buildx. The install guide explains how to add buildx for each kind of Docker install, check the launcher image, and remove only that image by its exact tag. The clean-install journey links your own buildx plugin into its scratch Docker config and checks it before the install step.

## [0.11.10] - 2026-12-29

Two repairs, and a note on a known limit in the install guide. Nothing else changes from 0.11.9.

### Fixed

- **Everything you choose is now in the plan, whatever the order.** If you chose a product that needs another one, and
  also chose that other one, the second could be left out. In the custom list, Studio with Crew left out Crew. With
  several names after `install`, it depended on their order: `wicked-crew wicked-garden` left out Garden.

**If you chose several products with 0.11.9 or older:** run `npx wicked-installer@latest status` to see what is installed, then
install what is missing, for example `npx wicked-installer@latest install wicked-crew`.

- **A failed cluster step for Crew is no longer reported as success.** When wicked-core refused to set up, or did not
  finish setting up, Crew's part of your local Kubernetes cluster, the run still ended normally. It now says that
  Crew's part was not installed and how to try again, and never ends with "Done!". If you named the cluster with
  `WICKED_K8S_ADMIN_CONTEXT`, the run also ends with an error (exit 1). A cluster step that is skipped (no kubectl, a
  cluster that is not ready, a dry run) still ends normally.

### Known limits

- When you choose several products at once, they are installed one after another. A product can come before one it
  needs: Garden before Vault, or Crew before Garden or Estate. If one install fails, the run carries on. A product can
  then be left without one it needs. The run ends with an error that names what failed. To stop at the first failure,
  install the needed product first, in its own run: Vault before Garden, and Garden and Estate before Crew. Then install
  the rest.

## [0.11.9] - 2026-12-17

Includes #125, #126, #127, #129 (addressing #128) and the cross-spawn lockfile bump #124. Published to npm `latest`.

### Added

- `scripts/clean-install-journey.mjs`: the automated clean-install journey. It installs wicked-crew (`--tag next` or `latest`) into a scratch home and prefix (whitelisted environment, scratch-only PATH), starts the daemon on a scratch port, and reports PASS/FAIL/SKIP per step: install, serve, health, roster, cluster, and the daemon's own namespace. It never signs a seat in and never touches the real home or port 7701. Refs #86.

### Fixed

- Host scripts copy from a global `node_modules` source root (#129, addressing #128).
- The garden installation is guarded when the registry lookup fails (#125).
- The Antigravity installer uses the Windows npm shim (#127).

### Changed

- Lockfile: `cross-spawn` 7.0.6 to 7.1.2 (#124).

## [0.11.8] - 2026-12-06

Includes #122, addressing #121.

### Fixed

- Retrying a Claude Code plugin installation no longer uninstalls a previously healthy registration when the native update fails. The update still fails and reports the current registration instead of clearing the enabled setting during rollback; failures before attempting a plugin mutation likewise leave existing state intact (#121).
- If a retry repairs a missing marketplace, a later update failure keeps that repaired marketplace when removing it would also delete a prior plugin record and its enabled setting. Fresh or incomplete installations retain rollback when no intact prior plugin would be removed (#121).

### Known limits

- Native update or download failures can still occur. The installer does not restore payload files or registration state changed by the native CLI.
- Run one installer per configuration directory at a time; concurrent installers are not serialized.

## [0.11.7] - 2026-11-29

Release on the train-21 cut c1bd586, carrying 4 PRs since 0.11.6: #112 (#100), #114 (#113), #116 (#115) and #119
(#117, #118). Pairs with wicked-crew 0.23.0 (wicked-core-ts 0.18.0, wicked-studio 0.20.0).

### Changed

- **docs/INSTALL.md is for wicked-installer 0.11.7 and wicked-crew 0.23.0.** Its "last checked end to end" line is
  unchanged until a train's cert runs the guide.

### Fixed
- **MCP entries you customized are kept (#117).** OpenCode re-install replaced an entry whole through `opencode mcp add`,
  dropping an `environment`, a timeout or other keys, and re-enabled a server you had disabled; it now changes only the
  command, in place, and leaves a disabled server disabled. The `mcp` verb no longer treats a Codex entry's env as
  drift. When OpenCode or Codex uninstall (or a Codex drift repair) drops an entry that has settings the installer did
  not write, a copy is kept first in `<home>/wicked-installer/kept-skills/` (mode 0600) and the report names it.
- **Claude keeps prior-era agents and commands aside instead of deleting them (#118).** Install purged
  product-prefixed `agents/` files and `commands/` dirs by name, including a file of your own under that prefix, with
  no copy. Each is now moved to `<config>/wicked-installer/kept-skills/` and reported as `collision-moved`.
- **Pi and OpenCode keep a hook adapter you edited (#115).** Pi's `extensions/<id>.ts` and `extensions/<id>-hooks/`, and
  OpenCode's `plugins/<id>.ts` and `plugins/<id>-hooks/`, were written over on every install and removed by name on
  uninstall, so an edit was lost with no backup. The markers now record each adapter's digest (`assetDigests`), and
  the same shared keep-aside used for skill dirs (`src/kept-skills.ts`, now for files and dirs) replaces or removes an
  adapter only while it is unchanged; an edited one is moved to `<host home>/wicked-installer/kept-skills/` and the
  report says where. A record from before this has no digest, so the first re-install or uninstall keeps the old
  adapter aside once.
- **OpenCode install says when it drops JSONC comments (#115).** Registering `skills.paths` rewrites an existing
  `opencode.jsonc` as JSON. The install report (and stderr) now says so, and names lost comments only when the file
  had some, as uninstall does.

- **Uninstall on Codex, OpenCode, Pi and Antigravity keeps a skill dir you edited (#113).** It used to delete a
  recorded skill dir whose `SKILL.md` body you had changed, with no backup. Now a recorded dir is removed only while it
  still has the digest its install recorded (`skillDigests`, #100), the same check install uses, through one shared
  `retireSkillDir`. A changed dir is moved to `<host home>/wicked-installer/kept-skills/`, and the report, stderr and
  the central `uninstall` output say where. A record from before #100 has no digest, so its dirs are kept aside rather
  than deleted, and so are dirs found by the legacy name-prefix guess.
- **Codex, OpenCode, Pi and Antigravity keep a skill dir you made (#100).** Their scripts overwrote a same-named skill
  dir the installer had not written, kept no backup and reported success. Now such a dir is moved to
  `<host home>/wicked-installer/kept-skills/<name>-<stamp>` first, by one shared move (`src/kept-skills.ts`). So is the
  installer's own recorded copy once you have edited it: these markers now record each skill dir's digest
  (`skillDigests`, the same digest Claude Code's marker uses since #104), and only an unchanged copy is replaced in
  place. A record from before this has no digest, so the first run after the upgrade keeps that copy aside once.
  `collision-moved` joins the report schema's action kinds. The move is a `collision-moved` action on the product's
  report whatever the outcome (a copy that fails after the move still names the kept path), it is printed on stderr
  as it happens, and both the direct path's step and the interactive summary say where the dir went. The direct
  path now delivers wicked-bus's skills to all five hosts, not only Claude Code.

## [0.11.6] - 2026-11-29

Release on the train-20 cut 0a977df9, carrying no PRs since 0.11.5. Pairs with wicked-crew 0.22.0 (wicked-core-ts
0.18.0, wicked-studio 0.19.0).

### Changed

- **docs/INSTALL.md is for wicked-installer 0.11.6 and wicked-crew 0.22.0.** Its "last checked end to end" line is
  unchanged until a train's cert runs the guide.

## [0.11.5] - 2026-11-28

Patch release on the train-19 cut 5afb04ce, carrying 1 PR since 0.11.4: #109. Pairs with wicked-crew 0.21.0
(wicked-core-ts 0.17.0). The entry was written from the PR's description.

### Fixed

- **`--dry-run` names the one garden install once (#95, #109).** When the npm-global wicked-garden is below crew's
  floor, the dry-run plan printed the same `npm install -g ... wicked-garden@latest` twice (the train step, then the
  floor step), while a real run executes it once. The plan now keeps one line, the floor step's, which says why: the
  copy is older than this crew's floor.

## [0.11.4] - 2026-11-27

Patch release on the train-18 cut 5cebad6a, carrying 6 PRs since 0.11.3: #94, #92, #102, #103, #106, #107. Pairs with
wicked-crew 0.20.1 (wicked-core-ts 0.16.2). The entries were written from each PR's description.

### Fixed

- **A garden is never paired with a crew older than its core-ts floor (wicked-garden#1600, #94).** The garden step
  refuses to install a wicked-garden whose core-ts floor the installed or selected wicked-crew does not meet, and says
  which crew it needs.
- **Claude Code gets wicked-bus's skills, and a same-named skill dir is kept, not lost (#87, #92).** The direct path
  delivers the bus skills to Claude Code (other hosts are held: #100). A skill dir the installer's marker does not
  record is moved to `<config>/wicked-installer/kept-skills/<name>-<stamp>` before the install, and the summary says
  where it went.
- **The kept-skills move never goes through a link (#101, #102).** `kept-skills`, the source dir and each candidate
  name are walked no-follow; a planted link (outside or dangling) is refused and the person's dir stays where it is.
  The move's detail counts relative links inside the dir that may dangle or point elsewhere after it.
- **A v1-marker uninstall keeps matching skill dirs, never deletes them (#99, #103).** A legacy marker records no
  skill paths, so a dir under the product's prefix or naming the product is moved to kept-skills, not removed. A
  refused move leaves the dir, keeps the record, and says why; each kept path is printed on stderr as it moves.
- **A recorded skill dir is replaced or removed only while it is still the installer's copy (#104, #106).** Each
  Claude skill dir record carries `sha256`, a digest of the dir as written. A reinstall, an uninstall or a `--force`
  takeover replaces or removes only a dir that still has it; a changed dir, or a record written before this release,
  is moved to kept-skills once. The marker schema declares the field; older installers ignore it.
- **The human output prints what to act on or recover (#105, #107).** Without `--json`, the standalone script and the
  central `uninstall` print every failed, skipped or moved-aside action as `<target>: <detail>` (kept paths, refusal
  reasons, "remove it manually"), and an install's kept path goes to stderr at move time.

## [0.11.3] - 2026-11-27

Patch release on the train-17 cut 35d86b17, carrying 1 PR since 0.11.2: #91. Pairs with wicked-crew 0.20.0
(wicked-core-ts 0.16.1). The entry was written from the PR's description.

### Fixed

- **The npm-global wicked-garden moves with the train, and the summary names the garden crew uses (#90).** When the
  install set includes wicked-crew and the npm-global `wicked-garden` crew falls back to is behind the published
  `wicked-garden@latest`, the installer runs `npm install -g --prefix <the prefix that owns that copy> wicked-garden@latest`
  and checks that the copy moved, even when a Claude Code plugin cache already satisfies crew in this shell. A run
  that leaves it behind fails the install. `--dry-run` spawns nothing; an offline registry gives a note; registry lag,
  `WICKED_CREW_SKILLS_SOURCE` and `--source-root` are the exceptions. The summary then names the copy crew will use
  (`crew will use wicked-garden <version> (<source>, <path>)`), by crew's floor rule, and the copy a crew started
  without this shell's `CLAUDE_CONFIG_DIR` would use when that differs. A view with no usable garden gets a `warning:` line.

## [0.11.2] - 2026-11-25

Patch release on the train-14 cut 898a882a, carrying 2 PRs since 0.11.1: #83, #88. Pairs with wicked-crew 0.18.22
(wicked-core-ts 0.15.50).

### Fixed

- **`status` and the install readiness check never download (#84).** The launcher check ran `wicked-garden doctor`,
  and on a host where the launcher's uv environment was not built yet, uv downloaded a Python runtime and wheels
  (about 28 MiB) and built a venv, from a command documented as read-only. The self-check now runs with
  `UV_OFFLINE=1`. A built environment still answers offline and stays `ready`; an unbuilt one is `pending`, says
  what first use fetches, and names `wicked-garden doctor` (once, online) as the fix. uv can still write under the launcher's cache dir
  offline (an empty environment, or the full one when uv's own cache already holds every package); it never fetches.

- **Claude Code installs garden's release, not main (garden#1413, garden#1562).** A new install adds garden's published catalog
  (`.claude-plugin/release-marketplace.json` on garden main, by URL), whose entry pins the release tag. It used to add
  `mikeparcewski/wicked-garden`, whose default-branch catalog installs main's tree under the release's version. `--source-root`
  still adds the checkout, which installs the checkout's own tree.

## [0.11.1] - 2026-11-24

Patch release on the train-13 cut c5401935, carrying 1 PR since 0.11.0: #81. Pairs with wicked-crew 0.18.21
(wicked-core-ts 0.15.49).

### Fixed

- **kind and k3s on native Linux (#76, #81).** The Kubernetes check now recognises a `kind-<cluster>` context and k3s's
  `default` context on native Linux (not WSL2), after `rancher-desktop` and `docker-desktop`. It never installs into a
  context it picked by name: it prints the `wicked-core cluster install` command to run instead. The pod process limit,
  stopped-cluster and no-local-context remedies now follow the cluster type (kind, k3s, or neither), and the
  `daemon_unreachable` remedy no longer says "start Rancher Desktop" when the cluster is already answering.

## [0.11.0] - 2026-11-22

Minor release on the train-11 cut cc7bab7a, carrying 7 PRs since 0.10.1: #69, #72, #73, #74, #75, #78, #79. Adds
`uninstall`, fixes the Kubernetes remedies and the first-run transcript, and ships the install guide. Pairs with
wicked-crew 0.18.20 (wicked-core-ts 0.15.48).

### Added

- **Install guide (`docs/INSTALL.md`).** Step-by-step setup for Wicked Crew on macOS and Windows (WSL2): prerequisites,
  the Rancher Desktop cluster with the pod process limit the installer checks, starting the installer and the daemon,
  keeping the daemon running, upgrading, and troubleshooting. Linked from the README's Quick start.

- **`wicked-installer uninstall <ids...> | --all` (#49, #75).** Removes what the installer put into Claude Code,
  Codex, OpenCode, Pi and Antigravity. The Codex, OpenCode, Pi and Antigravity scripts gain a marker-driven
  `uninstall` verb. Binaries stay installed.

### Fixed

- **Kubernetes readiness remedies name Rancher Desktop only (#68, #73).** Docker Desktop's Kubernetes cannot set the
  pod process limit. The pod process limit fix is given for the platform the installer runs on: macOS and Linux
  (Lima `override.yaml`), WSL2 and Windows (`wicked-pids.start` provisioning script).
- **A Rancher Desktop docker CLI in another home gets the context remedy (#67, #74).** When the docker CLI on PATH
  sits in another home (no `~/.rd` here), the "container runtime down" refusal prints a
  `docker context create rancher-desktop` command pointed at the socket next to that CLI, instead of "Start the
  runtime" and a retry that fails the same way.
- **OpenCode install leaves no service running (#54, #75).** It no longer runs `opencode mcp list`, which left
  `opencode serve --service` running, and it registers with `--global` on opencode 2.x instead of writing
  `opencode.json` into the current directory.
- **`CLAUDE_CONFIG_DIR` is honoured (#49, #75).** With it set (including to `~/.claude`), MCP entries go to
  `$CLAUDE_CONFIG_DIR/.claude.json`, where Claude Code reads them.
- **First run (#70, #71, #64, #79).** The pod process limit is set through a k3s drop-in
  (`/etc/rancher/k3s/config.yaml.d/wicked-pids.yaml`, `kubelet-arg+`) instead of replacing `config.yaml`, in the
  guide and in the installer's remedy. The guide's PATH steps are idempotent. When Claude Code is a target, a
  capability needs Python 3.10+, none is on PATH and uv is installed, the interactive installer offers
  `uv python install 3.12 --default --preview` (`install <ids>` never changes the default python3 unasked). A
  readiness row met through uv now says what is met.

### Docs

- **Install guide fixes from the wicked-crew 0.18.16 walk-through (J7).** The guide is now checked against wicked-crew
  0.18.16; macOS step 4 and WSL2 step 6 say how to put `~/.local/bin` on PATH (DOC8); the prerequisites table lists the
  optional whisper.cpp for voice (DOC9, wicked-crew#1568).

- **The install guide is checked against wicked-crew 0.18.19 (#77, #78).** A test keeps the guide's installer version
  equal to the package's.
- **README: the uninstall and legacy-copy sections match the shipped `uninstall` and `cleanup-legacy` (#44, #75).**

## [0.10.1] - 2026-11-12

The cluster install's refusal and fix command are usable as printed (#65). Patch: no readiness need changes. Pairs
with wicked-crew 0.18.12 (wicked-core-ts 0.15.41); works with crew 0.18.11 as 0.10.0 does.

### Fixed

- **Cluster install refusals keep the engine's full remedy (#62).** The first diagnostic line is retained
  within a larger bound, with credentials redacted. Runtime diagnosis honours
  `WICKED_CONTAINER_RUNTIME`; read-only Docker context probes account for `DOCKER_HOST` and `DOCKER_CONTEXT`
  overrides and print remedies using the resolved CLI (including the Docker.app fallback) and a quoted HOME socket.
- **Cluster install commands preserve paths outside this user's HOME (#63).** Pasteable engine, kubeconfig and
  crew home paths abbreviate only this user's HOME as `~`; other paths stay literal and are quoted when needed.

## [0.10.0] - 2026-11-12

The installer readies local Kubernetes for crew: its readiness checks kubectl, a local context, the kubelet's pod
process limit and crew's part on the cluster, and after install it runs `wicked-core cluster install` when the
cluster can hold seats. A garden older than crew's floor is upgraded (or the update steps printed) instead of kept,
and governed runs' checks floor builds before it tests. Minor because crew's readiness gains a need. Pairs with
wicked-crew 0.18.11, which depends on wicked-core-ts 0.15.40, whose `wicked-core cluster install` this runs; with an
older crew the `kubernetes` need is unmet (`engine_unanswered`: that wicked-core predates the Kubernetes runner) and
names `npm i -g wicked-crew@latest`.

On Rancher Desktop, choose the dockerd (moby) container engine (Preferences → Container Engine). With containerd,
crew's floor images aren't visible to the kubelet and seats won't start (wicked-core#1449); the installer warns
before the cluster install when the node runs containerd (read-only).

### Added

- **Local Kubernetes for crew (the Kubernetes runner, with the wicked-core k8s-swap train).** Crew's governed seats run
  in pods on a local cluster. The crew daemon's readiness gains a `kubernetes` need: kubectl installed, a LOCAL context
  (`rancher-desktop`, then `docker-desktop`, or `WICKED_K8S_ADMIN_CONTEXT`; never the current context) that answers, a
  kubelet pod process limit of 4096 or less (read from the node's `configz`; the fix for Rancher Desktop's k3s is
  given, never applied), and crew's part installed with its sandbox controller ready (`wicked-core cluster status`).
  After install, when the cluster can hold seats, the installer runs `wicked-core cluster install --admin-context <ctx>
  --home <crew's state home>`, which itself proves the pod process limit and NetworkPolicy enforcement and refuses a
  cluster that fails either. `--dry-run` spawns nothing for it.

### Fixed

- **A garden older than crew's floor is no longer kept (#56).** With wicked-crew in the install set, the installer
  compared nothing: any garden crew could find counted as present, so an old global `wicked-garden` made
  `wicked-crew serve` refuse every launch with 422 `garden_required`. The found garden is now compared with the
  floor of the crew being installed (read from the installed crew's `REQUIRED_GARDEN_VERSION`, else the pinned
  12.66.1). A stale npm package is upgraded once with `npm install -g wicked-garden@latest` and checked again; a
  stale Claude Code or Codex registration is left as it is and the exact update steps are printed. An explicit
  `WICKED_CREW_SKILLS_SOURCE` is still exempt, as it is for crew.
- **Governed runs' checks floor builds before it tests (#57).** The tests import the compiled `dist/`, so the floor's
  `npm run test` failed all 194 tests on the base and the change alike, and every governed run on the installer had
  a red floor it could not attribute. `.wicked/checks.json` now declares `test` (and `test_targeted`, used by
  the floor's targeted re-run) as `npm run build && npm test`, the same as CI. Seats' scratch `tmp/` is ignored.

## [0.9.0] - 2026-11-08

A fresh install of wicked-crew works: the installer makes sure uv is there, installs wicked-estate with crew
(it is now required, not optional), makes sure crew can find the garden it installed, says "ready" only when crew
can run a job (and, when garden's Python is not ready, names a command that fixes it), and ends by saying how
to start. Minor because crew's install set changed. Pairs with wicked-crew
0.18.0, which finds uv, estate and garden where this installer puts them.

### Fixed

- **Garden's Python check names a command you can run.** On a stock Mac (python3 3.9.6) the readiness line read
  "install Python 3.10+" with nothing to run. Garden's launcher already runs its scripts with a uv-managed Python
  when uv is on PATH, so for the script-backed skills (Codex, OpenCode, Pi, Antigravity) a uv 0.5.0 or newer on PATH now counts
  as ready. When it isn't ready the remedy is a real command: the PATH line when uv is installed off PATH, astral's
  install command when there is no uv, and `uv python install 3.12 --default` for Claude Code's hooks, which call
  python3 directly.
- **Installing wicked-crew makes sure uv is installed.** crew's daemon builds the skills environment every job
  uses with `uv sync`, so on a machine without uv every launch was refused and nothing said why. When crew is in
  the install set and uv is missing, the installer now runs astral's official installer
  (`curl -LsSf https://astral.sh/uv/install.sh | sh`; on Windows
  `powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"`) before anything else is
  installed. The interactive flow asks first; `install wicked-crew` runs it directly; `--dry-run` prints it. If it
  is declined or fails (or `--offline`), the installer stops before installing anything and prints that one command.
- **wicked-crew requires wicked-estate.** Adding a repository in Studio indexes it with estate, so a Quick Start
  install failed at the first repository. Quick Start and every other way of installing crew now install estate
  too, and estate is no longer described as optional for crew.
- **The readiness check no longer says "ready" when crew can't run a job.** crew's line now also checks uv,
  estate, and a wicked-garden crew can load (the places crew looks: Claude Code's and Codex's plugin caches, the
  wicked-garden npm package), with the fix for each. A host whose delivery failed (say, a failed Claude Code
  plugin registration) no longer gets a "ready" line, and `status` checks capabilities only for installed products.
  crew's needs are judged on crew's own PATH (it adds `~/.local/bin` and `~/.cargo/bin` at boot).
- **crew can always find the garden it was installed with.** When crew and garden are installed together and
  garden landed only where crew does not look (OpenCode, Pi or Antigravity skill copies, or a failed Claude Code
  registration), the installer also installs the wicked-garden npm package globally, which crew finds.
- **The end message says how to start.** With crew installed it ends with `wicked-crew serve` (or
  `npx wicked-crew serve`) and `http://127.0.0.1:7701`, and never says "Done!" while crew's needs are pending.
- **Wording.** The CLI picker no longer says "legacy direct install"; the summary grid says "skills added" instead
  of "copied" and explains its words in one line; a plugin's note no longer repeats its name; the macOS PATH fix
  writes to `~/.zprofile` (zsh does not read `~/.profile`). The README now names uv, estate and the PATH step.

## [0.8.2] - 2026-11-06

### Fixed

- **`pack add` no longer deletes your edits or your own skills (#48).** It used to delete each pack skill
  directory and copy the new one over it, so an upgrade or re-add lost local edits and added files, a same-named
  skill of your own was replaced, and `pack remove` then deleted it for good. Each Claude config dir now gets a
  record (`<config dir>/wicked-installer/packs/<name>.json`: installation id, source, version, destination, the
  sha256 of every file written). A local edit, a file added inside an installed skill, or a same-named skill the
  pack does not own holds the pack's update before anything changes, and the paths are listed with the installed
  and incoming versions; nothing is merged. A clean update repairs missing owned files and prunes obsolete files
  only while unchanged. `pack remove` keeps and lists edited or foreign files and says the cleanup is incomplete.
  Skills now go to `$CLAUDE_CONFIG_DIR` when it is set (they always went to `~/.claude/skills`). Packs that ship
  as Claude Code plugins keep the native path. A pack installed by 0.8.1 is adopted only in `~/.claude`, only where
  its skills are byte-identical to its installed copy; a skill you copied in yourself is never adopted. Links on an
  owned file's path are never followed, and the installed copy moves to the new version only after every skills
  dir has.
- **`status` reports wicked-garden per host.** It checked only a Claude Code plugin registration, so a Codex,
  OpenCode or Pi home the installer had just written to read "not installed" and exited 1. It now reads each
  host's install marker and checks the files it names (Codex's cached plugin payload and its current enable switch,
  every copied skill, OpenCode's `skills.paths`), and exits 1 only when garden is installed on no host or broken on
  one. The Pi, OpenCode and Antigravity scripts keep earlier products' marker entries (a later run erased them)
  and record each copied skill's name.
- **wicked-estate installs without Rust.** The knowledge and full bundles failed on any machine without a Rust
  toolchain, because estate came only from `cargo install`. Every install path (the central installer and the
  five host scripts) now installs the prebuilt binaries from estate's GitHub release, sha256-verified against its
  `SHA256SUMS`, into `~/.local/bin`; cargo is used only when the release has no binary for the platform, and its
  absence is reported with a fix that works. A re-run skips the download only while both binaries still hash as
  installed, and a failed replacement restores the previous pair. The OpenCode and Claude Code MCP entries run
  that verified install (OpenCode looked only in `~/.cargo/bin`; an older copy on PATH no longer wins), and
  `--purge-binaries` removes release binaries that still hash as installed. A failed product's reason now shows in
  the interactive summary, not only in `--json`.
- **`uninstall` never installs (#49).** On the Codex, OpenCode, Pi and Antigravity scripts, `uninstall --all`
  planned an install of every product. Those scripts now refuse `uninstall` and `status` and change nothing; every
  host script refuses a positional that is not a product id (with `--all`, `list` and the like used to install
  everything); and the central `wicked-installer uninstall` (and any unknown command) exits 1 instead of opening
  the install picker.
- **Readiness says when a host has no hooks.** On Codex and Antigravity it prints `n/a hooks — <host> has no
  hook events …`, and on Pi and OpenCode `n/a hooks — no <product> hook adapter was installed …` unless the
  product's own adapter was: nothing blocks on its own there, and the evidence gate runs only when a skill calls it.
- **Antigravity and Pi are detected from their CLIs** (`agy`, `pi` on PATH), not only from an existing home.

## [0.8.1] - 2026-11-05

### Changed

- **Product descriptions match the release-1104 set** (`registry.json`, shown by `npx wicked-installer`, and the
  README's product table). wicked-estate: 33 MCP tools (was 29) and 114 languages (was 103), in a local CLI and MCP
  server (not "one binary"), holding your data sources' structure but never their rows. wicked-studio: the ADE
  (agentic development environment), with Apps over your databases, Ask a question of your data and the Knowledge map
  (was "browser console"). wicked-crew: by default a different agent reviews the work, and a job no other agent can
  review stops unless it is launched as reduced assurance (was "Evaluator is never the creator"); Apps; agents read
  your databases only through one read-only gate.
- **Public copy says job, not run, and names Wicked Studio** (the quick-start bundle, the daemon capability label,
  the creative and full bundles and the README's bundle table): "launch a job", "first job", "daemon for governed
  jobs", and "Wicked Studio" where it said "the Studio console". The README's wicked-core row names the floor crew
  0.17.0 pins (core-ts >= 0.15.25; it said >= 0.7.26).

### Fixed

- **`mcp upsert` registers the server with opencode 2.x (installer#43).** opencode 2.x's `mcp add`
  writes the project config (`opencode.json` in the working directory, a git repository or not)
  unless it is given `--global`, and it writes the entry under `mcp.servers.<name>`. The installer
  ran it without `--global` and read `mcp.<name>` from the global file, so the add exited 0 and the
  check reported "does not hold the requested entry": the opencode seat never got the server, and
  a stray `opencode.json` appeared in the working directory. The installer now passes `--global`
  when `opencode mcp add --help` offers it (a read-only probe; a CLI without it is treated as 1.x,
  as before), reads the entry from `mcp.servers.<name>` and then `mcp.<name>`, treats a 2.x
  `disabled: true` as drift, reports the file the add actually wrote (2.x creates `opencode.json`
  in a home with no config), and keeps the numeric-argument guard for 1.x only (2.x writes a
  numeric-looking argument as a string). `remove` names every place the entry sits. A help probe that
  fails is reported, and nothing is written. A key registered in both shapes, or a drifted entry in
  the shape the installed opencode does not write, is handed back as manual rather than duplicated,
  and `mcp.servers` is read as 2.x's map unless it is a 1.x entry literally named "servers" (a 2.x add
  next to such an entry is handed back too: opencode would write into it).

## [0.8.0] - 2026-10-19

### Added

- **`install-codex` registers wicked-garden as a Codex plugin (codex-cli 0.163+).** When `codex
  plugin` is available and garden ships `.codex-plugin/plugin.json`, garden is added through a
  local marketplace at a durable copy of the package: a `--source-root` checkout, or the global
  npm package, which it now installs (`npm install -g wicked-garden`; only a product registry.json
  marks `install.codexPlugin: true` is installed this way). It is then installed with
  `codex plugin add wicked-garden@wicked-garden`, and its skills appear as `wicked-garden:<skill>`.
  A re-run re-adds the plugin only when the version changes. A plugin the user disabled (seen in either
  listing) is left exactly as it is: no repoint, no update (`codex plugin add` would re-enable
  it), no estate check, no shadowing estate entry, and its loose skills are not removed. Loose
  skills are removed only after an enabled plugin is verified. A failed `codex plugin list` changes nothing. A same-name marketplace this
  installer did not add is used as it is, not repointed, and its plugin still updates when that
  marketplace offers a new version. `--force` repoints a local one; a git one is never
  repointed. Older Codex
  versions, and garden releases without the manifest, keep the copy path.
- **The loose skills `install-codex` copied before are removed (they used to accumulate).**
  The plugin path removes every `wicked-garden-*` skill it can attribute to itself. The copy path
  removes the ones a release no longer ships. A skill is attributed through the skill names the
  marker now records. A marker written before names were recorded holds only a count, so the
  installer-named `<product>-*` dirs are counted and listed under `--dry-run`, but left in place
  unless `--prune-legacy-skills` is given. A symlink, or anything when the marker is unreadable,
  is never removed. An unreadable marker is kept aside rather than overwritten. Removed skills are moved under
  `$CODEX_HOME/wicked-installer/pruned-skills/<time>/`, so a removal can be undone.

### Fixed

- **The Codex `wicked-estate` MCP entry is repaired to the current binary** (other `mcp-binary`
  products still resolve their own binary by name). Registration used to
  hard-code `~/.cargo/bin/wicked-estate-mcp`. It now resolves the binary from
  `WICKED_ESTATE_MCP_BIN`, PATH, `~/.local/bin` and `~/.cargo/bin`, and picks the highest
  `wicked-estate --version` (an explicit `WICKED_ESTATE_MCP_BIN` wins). It repairs a config entry
  that points elsewhere by replacing only the `command = …` line of `[mcp_servers.<name>]` in
  `config.toml`. `codex mcp add` would rewrite the whole entry and drop `cwd`, `env_vars`,
  `enabled`, `required`, tool lists, approval modes and timeouts. The write is backed up, atomic,
  and read back through `codex mcp get --json`; the backup is restored unless everything but the
  command reads back unchanged. The file's permissions are kept, and a symlinked `config.toml`
  is edited at its target. An entry in another form (dotted keys, a key under `[mcp_servers]`,
  an inline or repeated table, only subtables, a line it cannot read) is left alone, with the edit
  to make, and is never mistaken for a missing one. Keys are read with a small TOML key scanner
  (escapes decoded, literal keys, comments and multi-line values skipped), so Windows project
  tables and backslashes in comments do not block a repair.
  garden's launcher (the plugin's server, or a config entry running it) is never replaced by a
  direct-binary entry. It is what adds `--readonly` for `WICKED_ESTATE_READONLY` and run markers,
  and when it would not start the current binary, the summary gives the PATH or
  `WICKED_ESTATE_MCP_BIN` fix. A direct-binary config entry is repaired, with a note that it
  overrides the launcher. Any other command (a wrapper such as `npx …`) is left alone. The edit
  is skipped if `config.toml` changed after it was read (checked again after the backup), and a
  failed read-back restores the backup only if the file is still exactly what the repair wrote.
  Codex offers no lock, so a writer in the instant before the rename is not detectable.
  Discovered paths are made absolute, and a renamed `WICKED_ESTATE_MCP_BIN` download still
  repairs a `wicked-estate-mcp` entry. It warns when an older `~/.cargo/bin`
  copy shadows the current one on PATH.
- **On Windows, `codex`/`npm` calls pick a candidate Windows can launch.** `where` can list an
  extensionless sh wrapper before `npm.cmd`, and the first `.exe`/`.cmd`/`.bat` is now used.
- **A failed run keeps the product's earlier marker entry whole** (with `lastFailure` beside it),
  so a failed migration does not erase the evidence a retry needs. A failed `codex plugin add`
  also rolls back the marketplace change made in the same run. An estate MCP problem after the
  plugin is registered is reported as a note, not as a failed install.
- **MCP servers are registered after every product of the run is in place.** Before this,
  `wicked-estate` followed by `wicked-garden` wrote a direct-binary entry that shadowed the
  plugin's launcher. For a Codex-plugin product the picker now passes Codex `--plugin-packages`
  next to `--skip-binaries`, so the package that is its marketplace is installed. No other CLI
  installs it, and no other binary is re-acquired. A garden found
  next to a globally installed wicked-installer is treated as the global npm package and
  refreshed. An installer-owned marketplace whose root was moved or deleted (Codex then refuses
  every listing) is removed and re-added. That happens only while the configured source is still
  the recorded one and `config.toml` shows the plugin enabled; otherwise the run stops and says
  why.
- **Every `codex` call `install-codex` makes now carries `CODEX_HOME` = `--codex-home`.** MCP
  registration used to run against the default home even when `--codex-home` named another.
- **The Codex marker keeps the entries of products a run did not touch.** It used to record only the
  last run. A run for one product therefore erased what an earlier run recorded about another, and
  ownership-based removal depends on that record.

## [0.7.1] - 2026-10-10

### Fixed

- **Under `--dry-run`, a capability whose needs were only found on PATH is `unchecked`, never
  `ready` (#39).** On 0.7.0 a dry run reported garden's Claude plugin-scripts `ready` because a
  `python3` was on PATH, even though that interpreter was 3.9.6, below the 3.10 floor; a dry run
  never runs the version check. A PATH-only result now marks the need unverified.

## [0.7.0] - 2026-10-10

### Fixed

- **A retired product is never installed, on any CLI path (EXP-02, #37).** `install-codex`,
  `install-opencode` and `install-pi` filtered `--all` on `design` alone, so `--all` acquired the
  retired wicked-testing and wicked-brain, and `install-codex wicked-testing` reported "installed".
  There is now one predicate, `isInstallable` + `retiredRefusal` in the import-free `src/types.ts`, and
  all five scripts, the central `install <ids>` and the interactive picker use it. Naming a retired
  product, or a product that requires one, exits 1 before anything is acquired and names its
  successors (registry `successors`).

### Added

- **Install results distinguish delivered from ready (EXP-01, #37).** Each per-CLI report carries
  `delivery` (`registered | copied | acquired | manual | planned`), plus `pending` for runtime it
  deliberately skipped. The summary grid shows `registered`/`copied` instead of `ok`. A readiness check
  (`src/readiness.ts`) then reads each product's registry `capabilities` and reports every capability
  `ready` or `pending`, with a reason and remedy per need: launcher on PATH with its `doctor`
  self-check, Python at the floor, backend on PATH. An `npx` fallback is never `ready`, because it
  fetches at first use and fails offline. The same check runs in `status` for detected CLIs.
  `--offline` skips the registry lookup, and `--dry-run` probes PATH only, spawning nothing.

## [0.6.1] - 2026-10-08

### Fixed

- **`status` says when a CLI's `--version` probe timed out instead of silently dropping the
  version (#34).** The display-only probe keeps its 3 s bound; a timeout now renders as
  `(version unknown — --version timed out)`. Detection itself was already load-safe (#28). The
  `garden-registration` status test accepts either rendering, and its invocation count is now an
  upper bound, since a killed probe may never reach the stub's log. Both checks were flaky on a
  loaded host.

## [0.6.0] - 2026-10-08

### Added

- **`wicked-installer cleanup-legacy [--claude-home <dir>]... [--dry-run] [--json]` removes the legacy,
  unregistered wicked-garden copies, and only where ownership is proven (#20, INTERFACE.md §12.6).**
  Opt-in; `install` still only reports these copies, and now names this verb. Per config dir it
  removes nothing unless the plugin registration there is re-derived as `registered`. Every marker
  record is validated before anything is touched: relative paths only, every component lstat'd (no
  symlink anywhere), realpath-contained; an allow-list of `skills/wicked-garden*` with the product
  signature and `wicked-installer/products/wicked-garden/`; `json-key` only for `/mcpServers/<name>`
  in this dir's own `.claude.json` and only while it still hashes to `wroteHash` (never the default
  home's `~/.claude.json`); `hooks-entry` only with the product's own owner key. The bare
  `plugins/wicked-garden` copy goes only when its plugin.json names the plugin. One refused entry
  removes nothing in that dir, keeps the marker record and exits 1. Config files are backed up
  before an atomic rewrite, and the marker record is dropped last. New `$defs.cleanupLegacyEnvelope`.

## [0.5.0] - 2026-10-08

### Added

- **`wicked-installer mcp upsert|remove <key>` — one ad-hoc MCP server into every CLI, idempotently
  by key** (INTERFACE.md §12.5). `mcp upsert <key> --command <bin> [--arg <a>]... [--cli ...]
  [--force] [--dry-run] --json` and `mcp remove <key>`; the key follows crew's registry rule
  (`^[a-z][a-z0-9-]{0,63}$`). `index.ts` dispatches through the new `src/mcp-verb.ts`, and each
  CLI's behaviour is a new verb mode of its own script (`install-<cli>.js mcp ...`). Claude:
  `mcpServers.<key>` written through `wireMcp`'s invariants (backup, atomic write, converge by name,
  foreign → `collision-skipped` unless `--force`) and recorded as `json-key` under the synthetic
  product id `mcp-server:<key>`, so `status` and `uninstall --all` see it; `remove` deletes only the
  value this installer wrote. Codex: `codex mcp get --json` / `mcp add` / `mcp remove`, with a notes
  line in the v1 marker. OpenCode: `opencode mcp add` (state read from its config, since
  `opencode mcp list` launches every server); `remove` is `manual` because opencode has no
  `mcp remove`, and a numeric-looking argument is `manual` because opencode's argv parser would
  write it as a number. Pi and Antigravity report `unsupported` (no stated MCP target, §8.3).
  **No `--env`:** an entry carries no environment and no secret value is ever written. One JSON
  envelope per invocation (`schemas/install-report.schema.json` `$defs.mcpEnvelope`); exit 0 unless
  a CLI failed, 2 for bad arguments.

### Fixed

- **`status` no longer reports installed products as "not installed" on a loaded host (#28).**
  Binary detection spawned `command -v` under a 2 s timeout and mapped every exception, the
  timeout included, to "absent" — at loadavg 133 it timed out 24/24. PATH is now walked
  in-process (stat + X_OK, PATHEXT on Windows): no subprocess, no timeout. A probe that still
  cannot check (an fs error other than "not there") renders as `? could not verify`, never as
  "not installed", and `detectClis` lists such a CLI as unverified instead of silently dropping it.

- **D1 — `plugin update` now passes `--scope <scope>` whenever the record is not user-scope.**
  A single user-scope record continues to use the scopeless form (backward-compatible). A single
  project- or managed-scope record, and all multi-scope cases, each get one targeted
  `update --scope <scope>` command per record — a scopeless update resolves to the user record
  only and silently no-ops any project/managed record (`src/claude-plugin.ts` `planForDir`,
  issue #21 item 1).

- **D2 — rollback always attempts `plugin uninstall` before `marketplace remove`.**
  Previously the catch block only ran `marketplace remove` (when `addedMarketplace` was true),
  leaving a partial install record in `installed_plugins.json` when install/update succeeded
  but the post-install verdict check failed.  The uninstall is best-effort (it exits non-zero
  gracefully when no record exists, e.g. a failed install) and always precedes the marketplace
  rollback (`src/claude-plugin.ts` `registerClaudePlugin`).

- **D3 — malformed install records are labelled `[malformed]` in the `planForDir` probe.**
  `describeRecord` previously used the same `(no version)` format for malformed entries as for
  records missing a version, giving no indication that the entry was structurally invalid.
  Malformed entries now render as `[malformed] (unknown); install record is malformed (not an
  object)` in the probe line (`src/claude-plugin.ts` `planForDir`).

- **D4 — `probe.bin` is shell-quoted in plan and log lines.**
  A binary path containing spaces was interpolated raw, splitting the `probe: <bin> --version`
  display line at the space.  Both `planClaudePlugin` and `registerClaudePlugin` now pass
  `shellQuote(probe.bin, opts.platform)` (`src/claude-plugin.ts`).

- **D5 — marketplace-present / no-install-record → `"partial"`, not `"absent"`.**
  `registrationVerdict` returned `"absent"` when `installed` was empty, even when a
  `known_marketplaces.json` entry existed.  The marketplace entry is evidence of a half-done
  registration, so the state is now `"partial"` with problem `"install record missing from
  installed_plugins.json"` (`src/claude-plugin.ts` `registrationVerdict`).

- **D6 — `detectLegacyCopies` accepts an explicit `productId` parameter.**
  The v1 and v2 install-marker lookups were keyed by `spec.pluginName` (the part of `pluginId`
  before `@`), which diverges from `product.id` when `install.pluginId` is set explicitly
  (e.g. `"custom@wicked-garden"` → `pluginName = "custom"` but marker key `"wicked-garden"`).
  Callers may now pass `productId` as a third argument; it defaults to `spec.pluginName` so
  existing call sites are unaffected (`src/claude-plugin.ts` `detectLegacyCopies`).

- **D7 — `CLAUDE_CONFIG_DIR` is exclusive in home-root detection.**
  `resolveHomeRoots` previously appended env-specified dirs to `["~/.claude"]`, so a
  `CLAUDE_CONFIG_DIR` pointing elsewhere still triggered `homeDetected` when `~/.claude`
  happened to carry markers from a prior install.  When the env var is set and resolves to at
  least one path, only those paths are checked — mirroring `resolveClaudeConfigDirs`' exclusive
  policy (`src/detector.ts` `resolveHomeRoots`).

## [0.4.3] - 2026-09-14

### Changed

- **The default install grounds the daemon: `wicked-crew` now `requires` `wicked-garden` (BC-74,
  F-W1-102 from the wave-1 gate P1 run).** A crew-only install booted a daemon that refuses every
  launch under the default `require` base-skill policy until garden's skills are present (crew #605
  surfaces that as a health warning naming the installer command; the better outcome is never landing
  there). The dependency is a property of crew, so it lives on `crew.requires` — every path that
  installs crew (the `quick-start` and `creative` bundles, `full`, and a bare `install wicked-crew`)
  now pulls garden; `quick-start.products` is unchanged (garden arrives through `requires`, expressed
  once). Garden moves from crew's `recommended` to `requires`. The `quick-start` description names the
  next step, `wicked-crew serve`.

## [0.4.2] - 2026-09-14

### Added

- `wicked-core` in the registry (wicked-core #405, F-009 / F-SMOKE-006 — FIX-IT-ALL L10-9): the
  execution engine + the per-tool-call governance hook binary, as a `manual` entry that `requires`
  `wicked-crew` — installed exactly when crew is, like `wicked-studio`, because core-ts >= 0.7.26 ships
  the stripped `wicked-core` binary inside each `wicked-core-ts-<platform>` package crew pins (stamped
  `wickedCoreVersion`). `wicked-installer status` now lists it; `install wicked-core` says what to do
  (install crew). Not standalone, in no bundle, not on crates.io.

## [0.4.1] - 2026-09-10

### Fixed

- `--dry-run` is now dry for **every** product type on the direct `install <ids>` path and the
  interactive zero-CLI path: it prints the exact plan (target dirs, commands) and runs nothing
  that writes — no `npm`/`npx`/`cargo`/`git` spawns, no GitHub downloads, no file copies
  (#18). Before this, `install wicked-garden --dry-run` ran `npm install -g wicked-vault` and
  garden's real `install.mjs`.
- `wicked-garden` is installed as a **registered Claude Code plugin** when the `claude` CLI is
  present (#18), on every path — `install <ids>`, the interactive Claude script
  (`install-claude.js`) and the interactive zero-CLI path. The active config dir(s) are resolved
  the same way everywhere (`--claude-home` → `CLAUDE_CONFIG_DIR` → `~/.claude`), and for each one
  the installer probes (`claude --version` + the on-disk registration state) and then runs only
  what that state calls for, with `CLAUDE_CONFIG_DIR=<target>` — `claude plugin marketplace add
  mikeparcewski/wicked-garden` when the marketplace is absent, then `claude plugin install
  wicked-garden@wicked-garden` (or `claude plugin update` for a healthy existing install) — and
  re-derives from disk that marketplace entry, install record and matching payload under
  `<target>/plugins/cache/wicked-garden/wicked-garden/<version>` all exist, the location Claude
  Code loads and wicked-crew reads. On the interactive path the picker hands `install-claude.js`
  the products *without* garden (the script never installs a plugin — handed one directly it
  reports a manual step and writes nothing; its `status` does not report plugins; it stays
  `node:`-only per INTERFACE.md §15) and registers garden itself. If the run added the marketplace
  and the install then fails, the add is rolled back with `claude plugin marketplace remove`; with
  several config dirs each is registered in order and reported (a later failure leaves earlier dirs
  registered). **Legacy copies are left in place**: a bare `~/.claude/plugins/wicked-garden` (from
  `npx wicked-garden install`) or a skills/hooks copy an earlier `install-claude.js` recorded in its
  marker is detected and reported ("legacy wicked-garden copy detected at … — left in place;
  removal will ship separately") — never removed; removal is tracked in
  [#20](https://github.com/mikeparcewski/wicked-installer/issues/20). The bare copy is now only the
  direct path's fallback when **no** Claude Code CLI exists, and the output says so ("copied to …;
  not registered — Claude Code not detected"); on the interactive Claude path (Claude Code was the
  chosen target) it is a manual step instead and nothing is copied. A present-but-broken Claude Code
  is an error. Per-product results stay independent (a garden failure never uninstalls estate or
  bus; the run exits non-zero if any product failed), and with several config dirs a failure in a
  later dir leaves earlier dirs registered — reported, not undone. `install-claude.js uninstall
  wicked-garden` removes nothing — it names `claude plugin uninstall wicked-garden@wicked-garden`
  for the registration it never owned and leaves any legacy copy and its marker record in place,
  byte-identical (#20). A v1 (array) install marker is upgraded to v2 with every legacy product
  entry carried forward (no file manifest, noted as such) instead of being dropped, and legacy
  detection recognises both marker shapes and runs before the script can upgrade the marker. An
  existing install marker that does not parse fails `install-claude.js` closed — exit 1 before any
  staging, copying, deletion or marker write, also under `--dry-run`, with the file and parse error
  named and its bytes left untouched (it used to be silently replaced by an empty v2 marker);
  `status` reports such a marker on stderr and exits 1 regardless of which products are selected
  (a plain `status` or `--all` used to exit 0 because the unparseable marker contributed no ids).
  One generic mechanism now guards every path `install-claude.js` touches below a config dir
  (`lstatChainNoFollow`: marker discovery/read/write, `skills/`, `agents/`, `commands/`, the hooks
  payload, `settings.json`, the MCP state file, backups): every component from the config dir down
  is lstat'd, a symlink anywhere — a symlinked `wicked-installer/` parent included — is refused
  with a typed error, and only a genuinely absent component reads as absent; a dangling marker
  link no longer makes discovery report "Claude not present".
- `--source-root` expands a leading `~` exactly like `--claude-home`. A local checkout's
  `.claude-plugin/marketplace.json` must declare `name` equal to the marketplace wicked-garden is
  installed from — a manifest naming anything else, no name, or invalid JSON is refused before any
  `marketplace add` (the install and rollback commands are addressed by that name). A selected
  `installed_plugins.json` entry that is not an object is reported as a malformed, unhealthy record
  (`partially registered`) instead of being dropped as "not installed"; path-segment validation also
  rejects DEL and C1 control characters.
- The same no-follow walk now covers the two copy paths: the backup file's exact destination leaf
  (a link or an existing file at the predictable `<name>.<stamp>.bak` is left alone and a fresh
  unique name is used; the copy is exclusive) and every directory and file `copyTree` creates under
  the config dir (a link anywhere is refused; symlinks in a product's source tree are never copied
  into the config dir and are reported instead).
- Fail-closed hardening from review: valid JSON of an unrecognised marker shape (`{"products": {}}`,
  an array, a `markerVersion: 2` without a products map …) is unusable like invalid JSON, never
  something a consumer crashes on; a selection that is plugins-only after dependency expansion
  creates no config dir and initialises/upgrades no marker; the picker resolves the Claude config
  dirs (a set-but-empty `CLAUDE_CONFIG_DIR` is an error) before the first dependency is installed;
  `--dry-run` describes every active config dir even when an earlier one is refused, failing the
  product afterwards exactly like the live run.
- Marker and source hardening: every v2 product record and file record is validated field by
  field at parse time (a malformed record makes the marker unusable — fail closed, byte-identical);
  the product's own source manifests (`hooks/hooks.json`, `skills/*/SKILL.md`, the
  `platform/claude` override, `package.json`) are walked no-follow from the staged source root —
  one behind a symlink is never read and the skill / hook set is skipped with a named action; a
  refused backup fails the config write it protects for every product touching that file (nothing
  is remembered as backed up until the exclusive copy succeeded).
- The interactive picker detects CLIs without starting any process (PATH lookup + home markers; no
  `command -v`/`where`, no `<bin> --version`), so a dry run never runs the user's other CLIs just to
  list them. A v2 marker must carry all five top-level fields and non-negative integer asset counts
  (a v1 upgrade drops anything else); a trailing `\` in a recorded plugin path is not forgiven on
  POSIX.
- Uninstall hardening: every recorded path is validated at parse time to be a non-empty relative
  path with no empty/`.`/`..` segment, no leading separator, no control characters, resolving
  strictly inside the config dir (`""`, `skills/..`, `/abs`, `a/../..` make the marker unusable —
  they would have reached a recursive removal of the config dir); owner keys must be substantive
  (≥ 8 chars), product ids/keys must be single safe segments; every removal call site additionally
  refuses anything not strictly inside the target. `uninstall` fails closed before removing anything
  anywhere when ANY selected target's marker is unusable, and a refused backup fails the config
  write it protects, the product and the run — the marker record is kept. A symlinked source
  `package.json` is refused and named (version unknown) like the other source manifests.
  Uninstall flushes or deletes only the markers that actually lost an entry (per target); every
  backup/write failure — refused path or plain I/O error — is a named `failed` action carrying the
  diagnostic; C1 control characters are rejected like C0; the empty-marker-dir housekeeping reports
  a refusal instead of silently returning.
- The `git-plugin` install path resolves its target config dirs through the shared resolver too
  (`--claude-home` wins; `CLAUDE_CONFIG_DIR` exclusive when set; `~/.claude` only when unset) — the
  legacy additive `configDirs()`, which always added `~/.claude`, is gone.
- Printed `claude …` commands (dry-run plan, logs, errors) are shell-quoted per platform — POSIX
  `CLAUDE_CONFIG_DIR='…' claude …`, cmd.exe `set "CLAUDE_CONFIG_DIR=…" && claude …` — so a config
  dir with spaces, `$` or `&` reads back correctly; every path component below the config dir is
  lstat'd, so a symlinked `plugins/`, `cache/`, `<marketplace>/`, `<plugin>/`, `<version>/`,
  `plugin.json` or state file makes the registration `unreadable` (error, exit 1) rather than
  merely partial; the recorded `installPath` must equal the expected cache path byte for byte, only trailing
  separators forgiven — no normalisation before the comparison, so `<expected>/alias/..` or an alias
  that merely resolves to it is `partial`; the recorded version must be a single path segment (a value
  such as `alias/1.0.0` is `partial`, never a path); any selected install record without a real version makes the
  dir `partial` ("install record has no version (<scope> scope)") regardless of other entries — never
  completed with a placeholder (the recorded string is kept raw — a padded `" 1.0.0 "` is not
  `1.0.0`); every selected install record must verify — a healthy user-scope record does not excuse
  a project/managed record whose payload is missing or mismatched — and the repair plan chooses
  `update` only when every record is complete, `install` otherwise. The
  dry-run plan applies the same launch-shape validation as the live spawn (a `.cmd`-shim `claude`
  with `%`/`!` in an argument fails the plan too), and on Windows a config dir or argument holding
  `%`/`!` is rendered structurally (argv + env) rather than as a `set "…" && claude …` line that
  cmd.exe would expand to a different path.
- `CLAUDE_CONFIG_DIR` that is set but names no directory ("", blanks, a bare `:`/`,`) is an error
  (exit 1, nothing written) instead of a silent fall-through to `~/.claude` — in the installer and
  in `install-claude.js`.
- `install <ids>` exits 1 when any product failed to install (it previously exited 0).

### Added

- `status` prints, per active Claude config dir, wicked-garden's registration state — marketplace
  present (and its source), installed version/scope, cached versions, enable switch — with one
  verdict shared by install, status and detection: **registered** (marketplace entry + install
  record + the payload at the expected `plugins/cache/<marketplace>/<plugin>/<version>` path with a
  matching `plugin.json` version), **partially registered (…)** naming what is missing, **copy
  only (unregistered)** for a bare `plugins/wicked-garden` copy, **not installed**, or
  **unreadable (…)** when a state file (or any path component) is a symlink, resolves outside the
  config dir, or cannot be read. The **overall** line is the worst state across the active dirs and
  `status` exits 1 unless wicked-garden is registered in every one of them; the product list's
  "installed" means the same. Read from disk without following symlinks; `status` runs no `claude
  plugin` command (its CLI detection runs the read-only `claude --version` probe, which writes
  nothing).
- `--claude-home <dir>` (repeatable) on the direct `install` and `status` paths, and
  `--source-root <dir>` on the direct `install` path (registers the local checkout
  `<dir>/wicked-garden` as the marketplace instead of GitHub; `status` is read-only and takes no
  source). Both are also passed through to the per-CLI install scripts on the interactive path
  (`--claude-home` to the Claude script only).
- Registry: optional `install.marketplace` / `install.pluginId` fields for `claude-plugin`
  products (defaults `mikeparcewski/<id>` / `<id>@<id>`).
- `wicked-garden` detection (`status` product list) now means *registered with Claude Code* in every
  active config dir (honouring `--claude-home`) — a bare copy under `~/.claude` or a stale install
  record no longer counts, so the product list agrees with the registration detail.
- `--source-root` without Claude Code fails on the direct and zero-CLI paths instead of silently
  installing the published package through the `npx` fallback (the interactive Claude-target path
  is a manual step that copies nothing either way), and a root without
  `.claude-plugin/marketplace.json` fails fast — before the first dependency is installed, on every
  path and also under `--dry-run` — so an invalid invocation never leaves a partial install behind. On Windows, a `.cmd`-shim `claude` is refused `%`/`!`-bearing arguments (cmd.exe
  would expand them; INTERFACE.md §1.1) rather than passing a rewritten path to Claude Code.
