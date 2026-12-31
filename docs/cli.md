# Installer commands and host setup

[Start here](../README.md) · [Crew host guide](INSTALL.md) · [Use products in a build](integrating-products.md) · [Coverage](whats-tested.md)

## Preview the work

Run the installer as the account that will use the tools. Check that npm’s
global installation directory is writable by that account and its executable
directory is on `PATH`. A shell, a desktop application and a background agent
can have different search paths.

```sh
npx wicked-installer --version
npx wicked-installer list
npx wicked-installer install wicked-crew wicked-interactive --dry-run
```

The preview above asks for Crew and Interactive. Look for the additional
requirements Garden, Vault and Estate. A manual entry such as Studio or Core
gives instructions after resolving Crew. Retired IDs fail with a replacement.
Use product IDs separated by spaces. Name the products you need directly
and let the installer add dependencies. Check that all of them appear in
the plan. The interactive menu holds the [bundles](../README.md#bundles).

- `--dry-run` on a direct product install prints the plan and leaves targets
  unchanged. It can probe Claude Code’s version. A preview of host scripts
  can involve temporary files. The outer `npx` may need to fetch the installer.
- `--offline` skips readiness lookups for missing `npx` fallbacks. A Crew
  install without uv stops in offline mode. Package acquisition and version
  matching can still need the network. For a disconnected machine, arrange
  packages and runtimes in advance.
- To repeat a particular installer version, put its version after the package
  name, as in `npx wicked-installer@0.12.0 list`. That selects the installer.
  Products acquired from npm or release archives can change separately.

For a walkthrough of the resolver, manual entries and readiness checks,
see [how installation works](architecture.md#read-a-plan).

## Choose the hosts

Run `npx wicked-installer` and choose a bundle or individual products. Read
the dependencies and confirm. At **Add the tools to which coding agents?**
use Space to toggle and Enter to confirm. Check preselected hosts carefully.
An executable or a configuration directory can be enough for detection.
Selecting an absent tool can create settings before its CLI is available.

| Path | Garden | Bus |
|---|---|---|
| Picker with one or more hosts | Configure the chosen hosts using the integrations below. | Add skills for the selected hosts. |
| Picker with no hosts | Use the direct installation path, which still tries Claude Code. | Install the command and skip adding skills to coding tools. |
| `install` followed by product IDs | Try Claude Code directly. This command doesn’t select a Codex plugin installation. | After successful acquisition, try skills on every detected supported host. A failed host step prints a warning and retry instructions. |

### What each integration does

| Host | Garden delivery and verification |
|---|---|
| Claude Code | Register through the Claude CLI. Check that the active configuration reports a registered plugin and open a fresh session. |
| Codex | With plugin support and a compatible Garden package, register through a local marketplace. Otherwise check for copied skills. A disabled plugin can stay disabled. |
| OpenCode | Check for the copied skills and the corresponding entry in `skills.paths`. |
| Pi | Check that the recorded skill directories exist in the target home. |
| Antigravity | Check the skill copies in the detected target. |

The **Detected CLIs** list in `status` can include other tools such as
GitHub Copilot, Kiro and Cursor. Only bundled integration scripts appear in
the picker. Studio has a separate list of helpers available to Crew.

Installing skills doesn’t imply a host will run a hook on every tool call.
Check the hooks entry in readiness. Where no adapter is installed, an
evidence check may depend on invoking the relevant skill.

### Claude Code configuration and updates

For a specific profile, preview the target before installing. Point this
example at your own configuration directory.

```sh
npx wicked-installer install wicked-garden --claude-home "$HOME/.claude" --dry-run
```

Repeated `--claude-home` options take precedence over `CLAUDE_CONFIG_DIR`.
With neither set, the default is `~/.claude`. A set but empty environment
value is an error. A repeat installation can update a healthy registration
or repair a missing payload.

On the direct path, a missing Claude Code CLI can leave a bare Garden copy.
In that case the installer invokes `npx wicked-garden install` without forwarding
`--claude-home`. Check Garden’s own configuration directory in the output.
That copy won’t load as a registered plugin. If you explicitly targeted
Claude Code in the picker, a missing CLI gives a manual step instead. Repair
a broken `claude --version` before retrying. For local development, give
`--source-root` the directory containing the `wicked-garden` checkout. It needs
a valid marketplace and Claude Code for this registration path.

For personal Claude Code sessions, finish the setup in a fresh session.
The [host guide](INSTALL.md#overview) explains the scope of the setup prompt.
If the installer reports an incompatible Garden and Crew pair, update Crew
before retrying the Garden install. Check the version found on the service
host and the version in the shell where you run the installer.

### OpenCode configuration

Back up a commented OpenCode configuration before changing skills or MCP
entries. When the installer rewrites this file for a skills path, an MCP
command update or product removal, it writes plain JSON. JSONC comments
are lost. Compare the saved copy before restoring anything.

### Codex updates and existing skills

Use the picker to update the plugin on Codex. An unchanged installation
can be reused. The installer can retain a user-managed marketplace and leave
a disabled plugin alone. It uses its records to decide which loose skills
to retire. Older records can leave copies for manual review. Before pruning
anything, compare the files with changes you need to keep.

When adding Bus skills, the installer moves an unowned same-named directory
aside under `wicked-installer/kept-skills/` in that host’s home. Keep the path
from the report, including after a failed copy. Check the individual host’s
result before assuming all tools received their skills.

## Read the result

An installation reports what reached the machine or host. Readiness checks
whether the relevant pieces can be used. Run the check again after a repair.

```sh
npx wicked-installer status
npx wicked-installer status --offline
```

| Result | Next step |
|---|---|
| Registered, skills added or acquired | Check which host got a plugin, skill files or an executable. Check its readiness separately. |
| Manual or planned | Follow the printed instruction or review the preview before installing. |
| Ready | Exercise that capability under the account that will use it. |
| Pending | Follow the named remedy. A package available only via `npx` may still need a first download. |
| Unchecked | The installer found a requirement without verifying it. Repeat the real readiness check. |
| n/a | The capability doesn’t apply to that host or hook setup. |

An install can finish successfully with pending or unchecked capabilities.
When you pick several coding tools, the first installer handles the shared
binaries. If it cannot confirm Crew and its dependencies, setup stops before
changing the cluster. A later tool can still receive its own skills. Fix the
first failure and rerun the selection. Let active jobs finish before restarting
an existing Crew service, then verify the version it is running.

Separately,
`status` exits 1 when Garden is absent on all hosts or broken on a checked
host. For a standalone tool, test the command or library your build will
actually call. Treat an unreadable configuration differently from a missing
installation.

- **Platform.** Estate archives and Crew’s native Core packages target macOS
  and glibc Linux on x64 and arm64, plus Windows x64. An Estate source build
  cannot supply a missing Core package. For governed repository work on
  Windows, follow the [WSL2 instructions](INSTALL.md#windows-install-wsl2).
- **Estate.** A supported release archive supplies both binaries in
  `~/.local/bin`. The installer verifies checksums. If an archive is unavailable
  for the platform, a source build can use Cargo and `~/.cargo/bin`. A
  checksum mismatch stops installation. Use the reported path and check
  `wicked-estate --version` before retrying.
- **Garden.** The registry requires Python 3.10 or newer for the Claude Code
  hooks. Use Python 3.10 through 3.15 for this Garden release. Script-backed skills in other hosts use the Garden launcher and can
  use a uv-managed Python runtime. An unbuilt environment stays pending during
  the offline self-check. When online, run `wicked-garden doctor` if the
  launcher is installed, then repeat `status`. Check `wicked-vault` for the
  evidence backend and `wicked-estate-mcp` for optional graph searches.
- **Crew.** Prepare the cluster first. The installer can offer uv in the picker
  or run its installer directly for a noninteractive Crew install. It also
  checks for a Garden installation Crew can load. This can update a stale
  global npm copy of Garden even when a working plugin is installed.
  `--source-root` or `WICKED_CREW_SKILLS_SOURCE` skips that global version
  check. A stale Claude registration can require a manual fix.
- **Kubernetes.** Prepare a local single-node cluster with a pod process limit
  from 1 through 4096. The installer checks the context and can install Crew’s
  components on a confirmed local cluster. When it inferred the target by
  name on Linux, it only prints the command. Confirm the context is on
  this computer first. To select it explicitly, set `WICKED_K8S_ADMIN_CONTEXT`
  for the installer process. When you name the context and the cluster install
  runs, a failure or timeout gives exit code 1. With automatic selection you
  can get a warning and exit code 0. Check readiness either way. A missing
  cluster or a stopped controller can leave Crew pending even if npm succeeded.
  See [host setup](INSTALL.md).

A ready install still needs an account for each helper you intend to run.
For a service, check [where helper login happens](architecture.md#sign-in-to-the-right-thing),
then confirm a small job can use the selected worker. A teammate who only
opens an existing Studio service can skip the cluster and local host setup.

## Configure an MCP server

Use this for a local server command that already works. For example, open
the directory holding the sample `graph.db` from the
[Estate walkthrough](../README.md#check-a-result). With the server on
`PATH`, preview a read-only connection for Claude Code.

```sh
npx wicked-installer mcp upsert receipt-graph --cli claude \
  --command wicked-estate-mcp --arg=--db --arg "$PWD/graph.db" \
  --arg=--readonly --dry-run --json
```

With `--readonly`, an existing local memory store can still accept a pending
proposal. Check the server’s available tools before sharing the connection.

Verify the target, file path, command and arguments. Remove `--dry-run` to
apply the change. Reopen the host and inspect its MCP tools. Use a lowercase
key starting with a letter, up to 64 letters, digits or hyphens. The command
can be a bare executable name or an absolute path. Repeat `--arg` for each
argument. Keep credentials out of the command. This verb rejects `--env`.

Without `--cli`, MCP changes target detected tools or explicitly supplied
homes. Choose a comma-separated list to narrow that selection. Review every
host in the JSON result, including manual, skipped and unsupported entries.

| Target | Behavior |
|---|---|
| `claude` | Update an entry the installer wrote. When it finds a conflicting value, it skips the change unless you request replacement with `--force`. |
| `codex` | Keep your commands and settings unless you explicitly replace or remove them. Read the proposed action and backup location first. |
| `opencode` | Registration depends on the CLI version and configuration. Remove a server by hand following the path in the report. |
| `pi` and `antigravity` | Report unsupported for this MCP command. |

Preview removal with the same target. Read the individual results even on
exit 0. Bad MCP arguments return 2. A failed target or no detected target
returns 1.

```sh
npx wicked-installer mcp remove receipt-graph --cli claude --dry-run --json
```

### Keep your settings when you remove a server

If you use several profiles, preview the change with the same `--claude-home`
or `--codex-home` you used when adding the server. Check the file name and
server key in the report before you continue.

- **Claude Code** keeps an entry when an older installation record cannot
  prove who wrote it. If you replaced a server with `--force` and later edited
  it, uninstall keeps the edited entry and the saved original. To recover
  the original, first save your edits, restore the value the installer wrote
  and repeat the uninstall for that profile.
- **Codex** keeps a changed entry during ordinary removal. If you choose
  `--force`, check that the profile is correct. The installer saves the entry
  in that profile’s `wicked-installer/kept-skills/` folder before removing it.
  If the installer cannot isolate the entry safely, edit it by hand.
- **OpenCode** leaves removal to you. Use the location in its report. A
  configuration with comments may also need a manual update.

An incomplete uninstall can exit with an error while keeping your settings
intact. Review the recovery instructions before retrying.

## Add a skill pack

Use a trusted local directory containing `wicked-pack.json` and its declared
skills, or an approved npm package. Replace the example directory with your
pack. The installer uses Garden for validation, registration and discovery.
Packs are not signed. The source and content hashes are recorded, which does not
show who wrote a pack, so install only from people you trust.
For these commands, make Python 3.10 through 3.15 available as `python3` or
`python` on `PATH`.

```sh
npx wicked-installer pack check ./receipt-review --json
npx wicked-installer pack add ./receipt-review --dry-run
npx wicked-installer pack add ./receipt-review
npx wicked-installer pack list --json
```

Check the manifest name and version in the list. Even a pack preview can
stage an npm package in a temporary directory and run the Garden checker.
An ordinary pack copies skills into active Claude Code configuration
directories. If a pack ships a Claude Code plugin, the installer skips the
skills copy. Check the plugin in Claude Code separately.
Skills in a pack reach Claude Code only. Codex, Antigravity, OpenCode and Pi are
not wired for packs yet.

A failed conformance check normally blocks installation. `--force` overrides
that check. A conflicting local file can still hold an update. Review the
reported paths and back up your changes before trying again. If registration
failed after the files were installed, fix the cause and repeat the add.
To remove a pack, give `pack remove` the name from the manifest. Edited files
can remain and the command reports incomplete cleanup. See the
[pack authoring guide](https://github.com/mikeparcewski/wicked-garden/blob/main/docs/extending.md).

## Remove a host integration

Start with one named product and host. Check for edited files and any
marketplace or MCP settings shared with another tool.

```sh
npx wicked-installer uninstall wicked-garden --cli codex --dry-run --json
```

Review the listed actions and rerun without `--dry-run` to apply. Without
`--cli`, uninstall checks all supported hosts. `--all` selects all recorded
products for the chosen hosts. The central command handles host integrations.
Shared binaries, a running service, project data and unregistered copies need
separate review. To remove the Estate programs as well, use `--purge-binaries` as
described in [INTERFACE.md](../INTERFACE.md). Reopen the host and run `status` to
see what remains.

For an older unregistered Garden copy, preview the cleanup first.

```sh
npx wicked-installer cleanup-legacy --dry-run --json
```

This cleanup checks the active Claude registration and what the installation
record establishes as owned. If it refuses an entry, inspect the reason
and keep the files intact until resolved.

For direct integration-script options and report formats, see the
[host script contract](../INTERFACE.md).
