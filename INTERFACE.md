# wicked-installer — Per-CLI Install Script Interface

**Contract v1 (frozen) + v1.1 extensions (opt-in)**

For setup, see [Installer commands and host setup](docs/cli.md).
For the central installer, see [how it chooses dependencies and checks readiness](docs/architecture.md#read-a-plan).
The host script contract below applies to per-CLI integrations. A direct
[product install](src/index.ts#L991) can use the central acquisition path.
For examples of tested behavior, see [Coverage and limits](docs/whats-tested.md).

**Status:** v1 is the shipped, de-facto convention. **`src/install-codex.ts` is the SINGLE normative reference implementation** — the one file you read to see the v1 install flow, flag surface, staging, skills handling, marker, and report envelope in working code. v1.1 is a set of additive, opt-in extensions specified normatively **by this document plus the JSON schemas in `schemas/`** (not by any script): MCP wiring, verbs (`status`/`uninstall`), install-marker v2, hooks wiring, convergence, and central-picker integration. Use this document and the schemas for the v1.1 contract. Check the implementation for individual verbs. For example, the Codex script handles [uninstall](src/install-codex.ts#L2467) and directs [status](src/install-codex.ts#L2471) to the central installer.

**Every other `install-<cli>.ts` is OWNED and MAINTAINED by its CLI team and MAY diverge from this contract — none of them is normative.** In particular, `src/install-antigravity.ts` (the Gemini family) makes its own choices — its home (`~/.gemini`), its overrides, its spawn handling. Those choices belong to the antigravity team and are **explicitly NOT specified or required by this contract**; do not treat that file's internals as a spec, and do not open it to build your own script. `src/install-claude.ts` is the first v1.1 implementation and is likewise team-owned; the normative v1.1 behavior lives in this document and the schemas, not in that file.

**Audience:** the team that owns a coding CLI and wants wicked-* products installed into it. You write ONE file. The central installer discovers and drives it. You never touch another CLI's script. **This document + `schemas/` + `src/install-codex.ts` must be sufficient to implement without reading any other `install-<cli>.ts` and without asking questions** — if you find yourself needing to open another CLI's script or to ask, that is a spec bug; file it.

---

## 1. Model

There is no adapter protocol, no adapter.json, no per-product manifest files, no subprocess verb JSON-RPC. The convention is:

- **One standalone executable per CLI**: `src/install-<cli>.ts`, compiled to `dist/install-<cli>.js` and chmod'd by the build script (`package.json` `scripts.build` — add your file to the chmod list). It is **self-contained by design**: it duplicates the registry types inline rather than importing from `src/types.ts`, so each CLI team owns exactly one file with zero shared-module coupling. Two dependency-free shared modules are the exceptions every script imports: `./types.js` (the `isInstallable` / `retiredRefusal` predicates) and `./release-binary.js` (sha256-verified prebuilt-binary acquisition for `cargo` products with an `install.release` block, §5; node: builtins only). A third, `./kept-skills.js` (node: builtins only), is the one kept-skills move the Codex, OpenCode, Pi and Antigravity scripts share (wicked-installer#100): before a skill is copied, an existing entry at its destination that is not provably the product's own unchanged copy (its marker entry records the name in `skills` AND the dir still has the digest recorded in `skillDigests`, §10.1) is moved to `<host home>/wicked-installer/kept-skills/<name>-<stamp>` (never through a link), printed on stderr at once, and reported as a `collision-moved` action naming the kept path on that product's report, whatever its outcome. `--dry-run` moves nothing. Its `keepCopy` writes a copy of a config entry a person customized (an MCP server's env or timeouts) into the same dir, mode 0600, before Codex removes or replaces the entry, or OpenCode's uninstall removes it (wicked-installer#117, §12.5). An OpenCode re-install needs no copy: it changes only the entry's `type` and `command` and keeps every other key in place. (Claude Code's script keeps its own move, which also covers `--force` ownership transfer, and imports only `dirDigest` from this module, the one skill-dir digest, installer#104.) (Claude Code *plugins* — `type: "claude-plugin"` — are therefore not installed by any script; the central picker registers them itself, §12.1/§14.)
- **`registry.json` is the single product truth.** Scripts consume it directly: product ids, `requires` dependency resolution, `status` filtering, `install` acquisition spec, and (v1.1) the optional `mcp` block.
- **Acquisition is duplicated, not centralized.** Each script performs binary/package acquisition (`npm -g`, `cargo install`, GitHub release download) itself. Running two CLI scripts acquires twice; this is ACCEPTED because acquisition is idempotent (second run is a fast no-op). The central picker passes `--skip-binaries` to the 2nd..nth script it spawns.
- **Integration is per-CLI.** Each script copies staged assets into its own CLI's config layout and (v1.1) wires MCP/hooks into its own CLI's config files.
- **Re-run = converge.** Idempotent installs, no duplicates, second run with unchanged inputs is a fast no-op reported as success.

### 1.1 Runtime requirements

- Node ≥ 20, ESM (`"type": "module"`), **`node:` builtins only — no external dependencies** in install scripts (the interactive deps in package.json belong to `src/index.ts` only).
- **Cross-platform is mandatory** (macOS, Linux, Windows): `path.join`/`resolve` everywhere; `where` vs `which` gated on `process.platform === "win32"`; no unix-only shell tricks; never hand-assemble JSON strings (`JSON.stringify` handles backslash escaping on Windows paths).
- **Windows spawn rule (REQUIRED for new scripts; known v1 nonconformance in Codex — see Appendix A, J-9).** On native Windows, `spawnSync("npm", …)` / `spawnSync("npx", …)` without a shell throws `EINVAL`: npm/npx are `.cmd` shims and Node ≥ 20.12 (CVE-2024-27980) refuses to auto-resolve a `.cmd`/`.bat` unless `shell: true`. `git.exe`, `cargo.exe`, `node.exe`, `tar`, `unzip`, `where`/`which` are **real executables** — spawn them WITHOUT a shell and with **unquoted** args. The rule below applies **only** when the launched command is `npm`, `npx`, or any other `.cmd`/`.bat`. "Resolve the `.cmd` via `where` and spawn it directly" does **not** work — a resolved `foo.cmd` path still needs `shell: true` under Node ≥ 20.12 — so it is not an alternative; use the recipe.

  **Canonical recipe — the two code blocks below are the complete, self-contained reference; copy them verbatim and do not invent your own.** You do not need to open any script to reproduce this — everything required is inline here. (The codex reference `run()` omits it — that is the documented J-9 caveat, and it is why you must copy the snippet below rather than model `run()` on codex as-shipped.) When `process.platform === "win32"` and `cmd` is `npm`/`npx`, spawn with `{ shell: true }` and pass **every** argument through the exact `winQuote` helper below. Under `shell: true` Node itself builds `cmd.exe /d /s /c "<cmd> <args…>"` and sets `windowsVerbatimArguments`, so your pre-quoted tokens reach cmd verbatim (Node adds no quoting of its own). Never pipe a real executable's args through the shell or through `winQuote`.

  ```ts
  // Quote ONE argument for cmd.exe when spawning an npm/npx .cmd shim with { shell: true }.
  // Implements the CommandLineToArgvW backslash/quote rule (MSVCRT); the surrounding double
  // quotes then neutralize every cmd metacharacter that is literal inside quotes:
  // space  &  |  <  >  (  )  ^  and  "  itself. (See the %/! caveat below.)
  function winQuote(arg: string): string {
    if (arg === "") return '""';
    // Bare pass-through only for a conservatively safe, metacharacter-free set (no %).
    if (/^[A-Za-z0-9_@+=:,./\\-]+$/.test(arg)) return arg;
    let out = '"';
    for (let i = 0; i < arg.length; ) {
      let slashes = 0;
      while (i < arg.length && arg[i] === "\\") { slashes += 1; i += 1; }
      if (i === arg.length) { out += "\\".repeat(slashes * 2); break; }        // before closing quote
      else if (arg[i] === '"') { out += "\\".repeat(slashes * 2 + 1) + '"'; i += 1; } // doubled + escaped
      else { out += "\\".repeat(slashes) + arg[i]; i += 1; }
    }
    return `${out}"`;
  }
  ```

  Wire it exactly like this — gate the shell and the quoting together, and only for npm/npx:

  ```ts
  const useShell = process.platform === "win32" && (cmd === "npm" || cmd === "npx");
  const result = spawnSync(cmd, useShell ? args.map(winQuote) : args, {
    cwd, encoding: "utf8", shell: useShell,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  ```

  **The one caveat you must respect — `%` and `!`.** cmd.exe expands `%VAR%` (always) and `!VAR!` (only when delayed expansion is enabled) **even inside double quotes**, and there is no command-line escape for either — so `winQuote` cannot neutralize a literal `%` or `!`, and `%` is deliberately kept OUT of the bare-pass-through set. This is safe for the installer because (a) Node spawns cmd without `/v:on`, so `!` is inert, and (b) the only values ever routed through npm/npx are package names, semver strings, and an OS temp path (`mkdtemp` under `tmpdir()`), none of which legitimately contain `%` or `!`. A new script MUST NOT pass `%`/`!`-bearing user data (e.g. a crafted `--source-root`) to a `.cmd` shim — route such values only through the real executables (git/cargo/node), which take unquoted args and never invoke cmd.
- **Tilde expansion** everywhere a path value is accepted: leading `~` only, followed by `/`, `\`, or end-of-string, replaced using a **function replacement** — `value.replace(/^~(?=$|[/\\])/, () => homedir())` — never a string replacement, so `$&` in a home path cannot corrupt it.

---

## 2. File layout & naming

| Artifact | Path | Rule |
|---|---|---|
| Source | `src/install-<cli>.ts` | `<cli>` is a lowercase slug (`codex`, `antigravity`, `claude`) — one script per config root (§2.1). A config-root *family name* need not equal a slug — e.g. `gemini` names a shared home that a team-owned script targets, not a second install-script slug (§2.1) |
| Built executable | `dist/install-<cli>.js` | `#!/usr/bin/env node` shebang; chmod 0o755 by the build script |
| Build registration | `package.json` `scripts.build` | Add `dist/install-<cli>.js` to the chmod list in the `node -e` step |
| Install marker | `<configDir>/wicked-installer/<cli>-install.json` | One per config dir the script writes into (§10) |
| Product payload root | `<configDir>/wicked-installer/products/<productId>/` | v1.1, hooks/runtime files (§8.4) |
| Backups | `<configDir>/wicked-installer/backups/` | v1.1 (§8.3), newest 5 kept |
| Home env var | `<CLI>_HOME` (e.g. `CODEX_HOME`) | Consulted before the built-in default |
| Home flag | `--<cli>-home <dir>` | §3 |

**The one rule when your config-root name differs from your slug: home naming follows the config-root owner; marker naming follows your script.** As a *non-normative* illustration only: the antigravity team's script (which that team owns and specifies) targets the Gemini family's shared home instead of a `~/.antigravity` home, so it uses `--gemini-home` (with `--antigravity-home` as an alias), env var `GEMINI_HOME`, report key `geminiHome`, and marker `<geminiHome>/wicked-installer/antigravity-install.json`. Those particular names are that team's choices, not something this contract mandates or that you need to reproduce — the only thing you must follow is the bold rule.

### 2.1 Config-root ownership is exclusive — one owning script per home

**Invariant: exactly one install script writes into any given config root.** Two scripts sharing a home is forbidden. Every downstream rule assumes a single owner: the marker (§10), skills convergence (§8.5), and skill-collision (§8.6) semantics. Two co-owning scripts would clobber each other's skills (their §7.1 destination names are byte-identical — both apply the same `<productId>-` sanitizer), delete each other's payload dirs and marker-listed `files[]` on `uninstall` (§12.3), and drop two markers into one `wicked-installer/` describing the same on-disk files. This is why the seed contract's "per-CLI skill namespacing vs shared" and "refuse-foreign-marker vs clobber" questions never arise: there is never a second script in the dir to reconcile with.

**Illustration — the Gemini family is one config root, not two (non-normative).** Google Antigravity and the Gemini CLI both read `~/.gemini`, so it is a single config root with a single owner. That owner is the antigravity team's script (which they own and specify); **how it populates `~/.gemini` is that team's concern and is NOT specified by this contract** — you never need to read it or reproduce it. What the contract fixes is only the invariant above: `~/.gemini` has exactly one owning script, so there is **no** `install-gemini.ts` — `gemini` is a config-root family name and a detection alias (§11.2), never a second install-script slug. Shipping a second script that co-writes `~/.gemini` violates the invariant and is rejected by the picker (§14).

**A CLI that needs isolated integration MUST use a distinct config root.** Never co-write a home another script owns. Before copying `install-codex.ts`, a new-CLI author confirms their `--<cli>-home` default does not resolve to a home an existing script already owns (§15, step 4). If a real, separate Gemini-family integration is ever required with different assets, it takes its own root (e.g. `~/.gemini-wicked`) — it does not fork ownership of `~/.gemini`.

---

## 3. Command-line interface

### 3.1 Invocation grammar

```
install-<cli> [verb] [product ids...] [flags]
verb := install | status | uninstall        (v1.1; default: install)
```

**Verb detection rule:** if the FIRST positional argument is exactly `install`, `status`, or `uninstall`, it is the verb; otherwise the verb is `install` and all positionals are product ids. This preserves every existing codex invocation byte-for-byte (`install-codex wicked-testing --json` still works). No ambiguity exists because all registry product ids start with `wicked-`; registry product ids MUST never equal a verb name. <!-- historical: pre-retirement invocation kept as the byte-compat example -->

v1 scripts implement only the implicit `install` verb. That is conforming.

The codex, opencode, pi and antigravity scripts also implement marker-driven `uninstall` using the v1 marker; they still refuse `status`.

The `mcp` verb (§12.5) has its own grammar — `install-<cli> mcp upsert|remove <key> ...` — and is routed before verb detection, so it never collides with a product id.

### 3.2 Flags (shared, argv-compatible with install-codex)

Every value flag MUST accept both `--flag value` and `--flag=value` (slice from the FIRST `=` so values containing `=` survive). Values are tilde-expanded (§1.1) then made absolute with `resolve()`.

| Flag | Semantics |
|---|---|
| *(positional)* | Product ids, accumulated in order. Anything not starting with `-` is a product id (after verb extraction). |
| `--products a,b` | Comma-split, trimmed, empties dropped, appended to positional ids. Repeatable. |
| `--all` | Select every registry product whose `status !== "design"`. For `uninstall`: every product in the marker. |
| `--<cli>-home <dir>` | Target config root. Default: `$<CLI>_HOME` (tilde-expanded) if set, else `~/.<cli>`. Multi-config-dir CLIs (claude): repeatable, each occurrence adds a target (§11). |
| `--registry <file>` | Registry path. Default: `<script-dir>/../registry.json` if it exists (packaged copy next to `dist/`), else `<cwd>/registry.json`. |
| `--source-root <dir>` | Root of local wicked-* checkouts, tried before npm pack. Default: `$WICKED_SOURCE_ROOT`, else auto-probe `<script-dir>/../..`, `<cwd>/..`, `<cwd>` — first candidate containing `wicked-installer/registry.json` or `wicked-testing/package.json`; final fallback `<cwd>`. <!-- historical: legacy checkout-root sentinel the probe still accepts --> |
| `--skip-binaries` | Skip the acquisition step entirely (§5); asset copying still happens. A note is recorded per product. |
| `--dry-run` | Print every command/copy/write that would happen; write nothing outside the OS temp dir. §13. |
| `--json` | Emit the machine-readable report (§9) instead of human lines. Suppresses the script's own human logging. |
| `--force` | v1: parsed and accepted but a no-op (copies already overwrite). v1.1: bypasses the "already current" marker short-circuit, takes ownership in skill collisions (§8.6), overwrites foreign MCP keys recording `prior` (§8.3). Always accept it; never repurpose it. |
| `--purge-binaries` | v1.1, `uninstall` only: opt in to `npm rm -g` / `cargo uninstall` (§12.3). |
| `--help`, `-h` | Print usage, exit 0. Routed before verb defaulting. |

Unknown `-`-prefixed arguments MUST throw (`unknown option: <arg>`) → exit 1. A value flag given as the last token with no value falls through to the unknown-option error — bare `--<cli>-home` is rejected, never silently defaulted. No products selected and no `--all` → error `no products selected; pass product ids or --all`, exit 1.

### 3.3 Exit codes

| Code | Meaning |
|---|---|
| `0` | Every report entry has `success: true` — including `skipped` manual products and "already current" no-ops. Converging is success. |
| `1` | Any per-product failure, or a top-level error (bad flags, unreadable registry, unknown product id). Partial success is a non-green run. |
| `2` | **v1.1, `status`/`uninstall` only:** CLI not present — neither the CLI home nor a marker exists. `install` NEVER exits 2: selecting a CLI is consent to create its home (normative behavior, shown by the codex reference `main()`, which logs and creates the home when the CLI is absent). |

v1 scripts use only 0/1. The central picker treats a script's exit 2 as "CLI not present", not an error.

---

## 4. Registry consumption

Load `registry.json`, require `products` to be an array (else `invalid registry: <path>`, exit 1). Relevant fields per product:

```jsonc
{
  "id": "wicked-testing",              // historical
  "displayName": "Wicked Testing",
  "status": "stable" | "active" | "preview" | "design" | "retired",
  "successors": ["wicked-garden"],     // retired rows only: what absorbed it, named on refusal
  "requires": ["wicked-bus"],          // hard deps, auto-installed
  "recommended": ["wicked-brain"],     // informational ONLY — never auto-installed // historical
  "install": { "type": "...", ... },   // acquisition spec, §5
  "mcp": { ... }                        // v1.1, optional, §8.3 — ignore if unsupported
}
```

**Selection & dependency resolution** (exactly the codex reference's `resolveProducts`):
1. The requested set contains the explicit IDs or, with `--all`, every product that `isInstallable` accepts. That predicate in `src/types.ts` excludes products marked `design` or `retired`. All scripts import it (§15) so their filters agree (EXP-02). You may explicitly name a design product to print its manual installation instructions.
2. Unknown id → error `unknown product: <id>`, exit 1. A **retired** id — named, or reached through `requires` — is refused with `retiredRefusal`'s message (`<id> is retired and is not installed[ (required by <dependent>)]. <where its capabilities went>. Successors: <ids>.`), exit 1, before anything is acquired. The central `install <ids>` path refuses the same way.
3. Expand `requires` recursively, depth-first, deduplicating with a seen-set (mark seen BEFORE recursing — cycle-safe). Prerequisites are ordered BEFORE dependents.

**Unknown-field tolerance is mandatory.** Your script MUST ignore registry fields it doesn't understand — this is how the v1.1 `mcp` block ships without touching codex/antigravity.

**Product composition facts (current truth — do not resurrect):** `wicked-vault` is a standalone npm package again (wicked-testing, which had absorbed it, is retired 2026-08) and is wicked-garden's REQUIRED evidence peer — its registry row is **dependency-shaped** (`standalone: false`, installed via `requires`), never a marketed product entry. `wicked-loom` is absorbed into `wicked-garden` (no loom entries). `wicked-studio` ships inside `wicked-crew` (registry says `manual`/bundled — keep). `wicked-signals` is **archived** — removed from the ecosystem; no entry. There are no standalone `wicked-loom` / `wicked-signals` / `wicked-studio` product entries. The complete asset taxonomy is **skills + mcp + hooks + bins**; `agents/` and `commands/` are legacy dirs, already skills-only upstream and **copied by no conforming script** (§7.2). <!-- historical --> `wicked-core` (the execution engine + the per-tool-call governance hook binary) is an `npm-lib` + `manual` row that `requires` wicked-crew: it ships inside the `wicked-core-ts-<platform>` package crew pins (core-ts >= 0.7.26, stamped `wickedCoreVersion`) — a conforming script must NOT turn it into an npm-global or cargo install (it is not on crates.io).

### 4.1 The registry `mcp` block (v1.1)

Product entries MAY carry an optional block; each key is a server name, each value the standard MCP stdio launch spec:

```json
{
  "mcp": {
    "wicked-estate": {
      "command": "wicked-estate-mcp",
      "args": [],
      "env": {
        "WICKED_ESTATE_DB": "~/.wicked-estate/graph.db",
        "WICKED_MEMORY_DB": "~/.wicked/memory.db",
        "WICKED_KNOWLEDGE_DB": "~/.wicked/knowledge.db",
        "WICKED_XEDGE_DB": "~/.wicked/xedge.db"
      }
    }
  }
}
```

This excerpt matches the [Estate registry entry](registry.json#L5).
Using four explicit paths keeps these stores distinct when an MCP host
starts the server from another directory. Check the effective home
directory and any local overrides before reusing an existing setup.

Expansion semantics at wire time: leading `~/` or `~\` in `command` and every `env` value expands per §1.1. No other token expansion; `${...}` passes through untouched. `command` stays a bare name (PATH-resolved by the CLI host); the script verifies it resolves and, when it doesn't, warns with the `~/.cargo/bin` / `%USERPROFILE%\.cargo\bin` PATH hint.

Scripts that don't implement registry-`mcp`-**block** wiring MUST silently ignore the block and keep surfacing `install.mcpInstructions` prose. **This is exactly what both bundled scripts do toward the block today.** The codex reference reads no `mcp` block and performs **no** registry-block JSON wiring; it registers an `mcp-binary` product (wicked-estate) through Codex's own `codex mcp add` (mechanism 2, §8.3) and repairs that entry for the garden plugin (§7.6), and it still appends `install.mcpInstructions` prose to the product's notes. Antigravity behaves the same (registers no MCP server, touches no MCP config, surfaces the prose). §8.3 defines the two possible MCP mechanisms and which one a new CLI should use; whether a given CLI *also* performs CLI-native registration through its own `mcp add`-style subcommand is that CLI team's own integration detail — not part of this contract, and never something you model your script on.

---

## 5. Acquisition

Runs first, per product, unless `--skip-binaries` (which replaces the whole step with the note `binary/package installation skipped by --skip-binaries`). Dispatch on `install.type`:

| type | Behavior |
|---|---|
| `npm-global` | `npm install -g <install.package>`. Missing `package` → error. |
| `cargo` | **With an `install.release` block** (`{githubRepo, binaries[], assetPrefix?, checksums?}`, wicked-estate): the release's prebuilt archive for the platform's Rust target triple, sha256-verified against the release's checksum file (default `SHA256SUMS`), every listed binary installed into `~/.local/bin` — through the shared `src/release-binary.ts` (node builtins only, imported like `./types.js`); a download, API or checksum failure fails the product with the reason and installs nothing; `cargo install` below runs only when the release has no archive for the platform. **Otherwise / that fallback:** `cargo install <install.crates[] ?? install.crate ?? install.package>` — `install.crates` (array) wins when present and installs every listed crate in ONE invocation (a multi-crate product like wicked-estate + wicked-estate-mcp is broken if only one lands); `install.crate` still names the primary/MCP binary for registration. Detection and uninstall follow the same precedence: with `install.crates`, EVERY crate's own binary must resolve (each wicked-* crate's `[[bin]]` is named exactly like the crate — no `-mcp`-strip fallback, so a partial install reads not-installed and a re-run repairs it) and uninstall removes every listed crate; single-crate products keep keying on `install.crate` (with the historical differently-named-binary fallback in detection). Pinning: `--version <install.version>` for a single crate; `name@version` per crate when several. `cargo` not on PATH → error naming why cargo was needed and the fix: install Rust from https://rustup.rs, then `cargo install <crates>`. |
| `github-binary` | Fetch `https://api.github.com/repos/<githubRepo>/releases/latest` (via `node -e` + `fetch` — no curl/wget dependency); pick the first asset matching `install.assetPattern` (regex) or default ``new RegExp(`${os}.*${cpu}\|${cpu}.*${os}`, "i")`` with `os ∈ {darwin,linux,windows}`, `cpu ∈ {x86_64,aarch64}`, skipping `.sha256`. Download to a temp dir; extract (`unzip -o` for `.zip` on non-Windows, `tar -xf` otherwise — Win10+ bsdtar handles zips); locate via `findBinary` (prefer `<productId>`, `<productId>-mcp`, `<productId>*`; skip doc/text extensions). Install dir: `~/.local/bin/<productId>` + `chmod 0o755` on unix; **`%LOCALAPPDATA%\wicked\bin\<productId>.exe`, no chmod, PATH-hint note on Windows** (gate on `process.platform`). No current registry product uses this type; the Windows mapping is specified now so the first one that does cannot ship a unix-ism (Appendix A, J-14). |
| `npm-run` | **Do NOT run the package's own installer** (`npx <pkg> install` may target other CLIs). Record a note explaining this; assets are still staged and copied by THIS script (§6–7). Transitional type. |
| `manual`, `binary` | No action. Note = `install.instructions` (or a generic "requires manual installation"). Report gets `skipped: true`. |
| `git-plugin` | No acquisition action (assets come from the git staging path, §6). Note recorded. |
| *(anything else)* | Hard error — TypeScript exhaustiveness check (`const never: never = install.type`). |

If `install.mcpInstructions` is present, append it verbatim to the product's notes (v1.1 MCP wiring supersedes it functionally for scripts that implement §8.3, but keep emitting the note).

Child processes: `spawnSync` (with the Windows `.cmd` rule of §1.1), `stdio: "inherit"` for interactive output or `["ignore","pipe","pipe"]` when capturing; non-zero exit → throw with the rendered command line (plus captured stderr/stdout when capturing). Under `--dry-run`: print `dry-run: <cmd> <args...>`, execute nothing. Command probe: `spawnSync(win32 ? "where" : "which", [cmd])` status 0.

Acquisition is naturally convergent: `npm i -g` re-run is a fast no-op; `cargo install` prints "Ignored, already installed" and exits 0.

---

## 6. Staging (resolving the assets root)

Assets are copied from a staged package root. Resolution order is strict:

1. **Local checkout** — `<sourceRoot>/<product.id>`, then `<sourceRoot>/<install.package ?? install.crate ?? id>`. Qualifies if it contains `package.json` OR a `skills/` dir. No cleanup. (`source: "local"` — local trees win so developers can install work-in-progress.)
2. **Git clone** — only when `install.type === "git-plugin"` and `install.repo` is set: `git clone --depth 1 <repo>` into a fresh `mkdtempSync(join(tmpdir(), "wicked-<cli>-<productId>-"))`. (`source: "git"`; temp cleaned up after the product finishes.)
3. **npm pack fallback** — requires `install.package`: `npm pack <pkg> --json --pack-destination <tmp>` → parse output for `filename` → `tar -xzf <tarball> -C <tmp>` → root is `<tmp>/package`. (`source: "npm-pack"`; temp cleaned up in `finally`, including on error.)

If no source resolves, the product still SUCCEEDS with the note `no package assets found for <CLI>` and zero asset counts — acquisition alone may be the whole install (e.g. wicked-crew). The staging source (`assets source: local|git|npm-pack`) is always recorded as a note.

**Copy filter** (every recursive copy): skip `.DS_Store`; skip any path containing a segment in `{.git, .next, .turbo, coverage, dist, node_modules, target}`. Copies use `cpSync(src, dest, { recursive: true, force: true, filter })` — re-runs converge by overwriting. Consequence: products must not ship skills inside a `dist/` directory (Appendix A, D-8).

---

## 7. Asset integration

### 7.1 Skills (the primary asset type)

**Discovery — recursive skill-root finding.** For each non-hidden directory under `<root>/skills`: if it directly contains `SKILL.md`, it is a skill root (atomic — do not descend into it); otherwise recurse until directories containing `SKILL.md` are found. Handles flat layouts (`skills/<name>/SKILL.md`) and nested trees (`skills/wicked-bus/{emit,init,…}/SKILL.md` — each leaf is its own skill root).

**Name resolution.** Read frontmatter `name:` from `SKILL.md` with `/^name:\s*["']?([^"'\n]+)["']?\s*$/m`. Then normalize:

```
if name startsWith "wicked-" OR name contains ":"  → keep as-is (already namespaced)
else → "<productId>-" + (name || relPathFromSkillsDir with path separators → "-")
```

**Destination.** `<cliHome>/skills/<sanitize(nextName)>` where `sanitize` maps `[:/\\]+` → `-`, any char outside `[A-Za-z0-9._-]` → `-`, trims leading/trailing dashes (colon removal doubles as Windows-reserved-char safety). Flat namespace — no per-product skill subdirectories.

**SKILL.md rewrite.** After copying, if the normalized name differs from the original, rewrite the copied `SKILL.md`'s `name:` line to `name: <nextName>` (unquoted). Never under `--dry-run`.

**Per-platform overrides.** A skill may ship `skills/<skill>/platform/<cli>/` content. Normative semantics for a script that selects per-platform content: when `platform/<cli>/` contains files they are PREFERRED — used INSTEAD of the skill's generic equivalents; when absent, fall back to generic content. (A v1 script that copies the whole skill-root tree verbatim — as the codex reference does — simply carries any `platform/<cli>/` subdir into the destination unchanged; that is conforming. Prefer-with-fallback *selection* is the v1.1 behavior.)

**Platform-override dir slug — fully specified, nothing to guess.** The `<cli>` token is **your script's own slug**: the exact same token that appears in `install-<cli>.ts` and in your `--<cli>-home` flag. Your script reads `skills/<skill>/platform/<cli>/`, e.g.:

- the codex reference's slug is `codex` → it reads `skills/<skill>/platform/codex/`;
- a `claude` script's slug is `claude` → it reads `skills/<skill>/platform/claude/`.

That is the whole rule. A team-owned script MAY *additionally* read other slugs of its own choosing for the config root it owns (for instance, a script serving a shared family home may also honor that family's name) — but that is the owning team's private choice, **not specified by this contract and not something you reproduce**. Your script reads exactly one slug: your own.

### 7.2 Agents and commands are NOT installed by any conforming script

The asset taxonomy this contract defines is **skills + mcp + hooks + bins** (§4). `agents/` and `commands/` are **not** in it. They are legacy directories from the pre-skills-only era; the products have since converted to skills-only (wicked-garden and wicked-testing ship no `agents/` or `commands/` dirs), and **no conforming install script — the codex reference included — copies them.** This is verified, not aspirational: the codex reference copies skills only (its asset counts are `{ skills }`), and the antigravity script does the same. There is no "grandfathered" script that still copies them. <!-- historical -->

- **Do not discover or copy `agents/` or `commands/`.** A script cloned from `install-codex.ts` inherits this for free — codex has no agents/commands copy path. Do not add one.
- **`agents`/`commands` are legacy report/marker keys only.** If you emit them, they are always `0`; a conforming script never sets them nonzero. The codex reference omits them entirely — it emits only `assets.skills` (§9). They persist in the schema solely so a v1 parser that happens to read `assets.agents`/`assets.commands` doesn't crash.
- **On install you MUST purge your product's own stale agents/commands left by prior-era installs (§12.4).** Because these dirs used to ship, upgrading from an old install can leave orphaned `agents/<productId>-*.md` and `commands/<productId>/` behind. Removing them is a **REQUIRED** install behavior (§12.4), ownership-gated so you never touch a foreign file.

**Do not add asset types beyond skills/mcp/hooks/bins.** There is no agents/commands copy path in the reference to model, and you must not invent one.

### 7.3 Home preparation

Before any copy: `mkdirSync` (recursive) the home plus its discovery subdirs, then verify writability (`accessSync(home, W_OK)`). If the CLI is neither on PATH nor has an existing home: log a warning and PROCEED — invoking the install script IS consent to create the home. Under `--dry-run`, log the mkdirs instead.

### 7.4 Failure isolation

- **Per product:** each product installs inside its own try/catch (codex `installOne` is normative). One failure → `success: false` entry; the loop continues. Temp staging dirs cleaned in `finally`.
- **Per target (v1.1, multi-config-dir CLIs):** a writability preflight fails ONE config dir cleanly (corporate-locked home, read-only mount); other targets proceed; per-target results surface in `actions[]`.
- **Per action (v1.1):** a corrupt `~/.claude.json` fails the MCP action, not the product's skill copies.

### 7.5 Config roots owned by another team (non-normative)

Some bundled scripts serve a config root by their own conventions — for example, the antigravity team's script targets the Gemini family's shared home (`~/.gemini`). **How any such script lays out its home is that team's business and is NOT specified by this contract.** You do not need to read those scripts, reproduce their layout, or reason about their internals to build your own; nothing in this document depends on them.

The only rules that bind you are the general ones stated elsewhere:

- **One owning script per config root (§2.1).** You never write into a config root another script already owns, so you never share a home with the antigravity script (or any other).
- **Your own home uses the standard destinations of §7.1** with `<cliHome>` = the root you own.
- If a genuinely separate integration ever needs the Gemini family with different assets, it takes its **own** root (e.g. `~/.gemini-wicked`) and is written from `install-codex.ts` + this document alone (§15) — it does not co-write `~/.gemini` and does not open another team's source.

### 7.6 Codex plugin delivery (codex-specific; not part of the v1 template)

`install-codex` has a second delivery path for a Codex that has `codex plugin` (codex-cli 0.163+;
probed read-only with `codex plugin list --help`, which must offer `--json`). A product whose
durable source root ships `.codex-plugin/plugin.json` and a marketplace manifest that lists it
(Codex reads `.agents/plugins/marketplace.json`, then `.claude-plugin/marketplace.json`, …) is
registered as a Codex plugin instead of having its skills copied:

- **Source root.** A `--source-root` checkout, else, for an `npm-run` product the registry marks
  `install.codexPlugin: true` (wicked-garden), the global npm package (`npm install -g <pkg>` unless `--skip-binaries`/`--dry-run`, then
  `$(npm root -g)/<pkg>`). It is never a temp staging dir, because Codex keeps reading a local
  marketplace root after the install.
- **Registration.** `codex plugin marketplace add <root> --json`, then
  `codex plugin add <plugin>@<marketplace> --json`, verified with `codex plugin list --json`.
  Converges: the marketplace is added only when absent; the plugin is re-added only when its
  installed version differs (or with `--force`). A disabled plugin is left exactly as it is
  (no repoint, no update, since `plugin add` re-enables it; no loose-skill removal), and a failed
  installed-list query changes nothing. A same-name marketplace the installer did not
  add (`codexPlugin.addedByInstaller` in the marker) is used as it is and repointed only with
  `--force`, and only when it is a local one. The plugin's wanted version is the one the
  marketplace in use offers, so a user-managed marketplace that moves ahead still updates the
  plugin. A git marketplace is never repointed, because
  remove + add could not restore its ref and sparse paths. A failed `plugin add` rolls back
  the run's marketplace change.
- **Loose-skill removal.** After the plugin is registered, every loose skill in
  `<codexHome>/skills` that the installer can attribute to itself for that product is moved to
  `<codexHome>/wicked-installer/pruned-skills/<time>/`. The copy path does the same for skills a
  release stopped shipping. Attribution is the marker's `skills` list (§10.1). A count-only
  (pre-1.1) marker proves no directory. The installer-named dirs (`<product>-*` plain dirs whose
  `SKILL.md` `name` is the dir name) are reported, but are removed only with
  `--prune-legacy-skills`. A symlink, a non-directory, a name that is not a plain directory name,
  or anything at all when the marker is unreadable, is never removed. An unreadable marker is
  renamed to `codex-install.json.unreadable-<time>`, not overwritten.
- **MCP.** A Codex config-tier server outranks a plugin's server of the same name, and
  `codex mcp get` shows the effective one. Whether a config entry exists is read from
  `config.toml` itself, not inferred from the command. An entry for `wicked-estate` that runs the
  binary directly but not the currently resolved one is repaired with mechanism 1, using the
  target stated in §8.3: only its `command` line changes. A stale snapshot is never written, and
  a read-back failure restores the backup only over the repair's own write. Other commands (a
  wrapper) are left alone. An entry served through garden's launcher (the plugin's
  server, or a config entry running `wicked-garden run scripts/estate_mcp.mjs`) is never
  repointed at the binary: the launcher applies the read-only and governed-unit rules. When the
  launcher (override → executable on PATH → `~/.local/bin`) would not start the current binary,
  the fix (PATH or `WICKED_ESTATE_MCP_BIN`) is reported instead. The estate product itself
  creates an entry with `codex mcp add` only when nothing serves the name. Resolution order: `WICKED_ESTATE_MCP_BIN`,
  PATH, `~/.local/bin`, `~/.cargo/bin`. The highest sibling `wicked-estate --version` wins, unless
  the override is set. An older `~/.cargo/bin` copy shadowing it on PATH is reported.
- **Every `codex` call** carries `CODEX_HOME` = the target home.

Report: `delivery: "registered"`, `assets.skills` = the `SKILL.md` files Codex discovers under
the plugin's skills dir (nested ones included).

---

## 8. Convergence semantics (v1.1 — the idempotency contract)

v1 convergence is overwrite-copy (conforming). v1.1 scripts implement the following. Re-run with unchanged inputs = fast no-op reported as success with an "already current" message.

### 8.1 Fast-path / upgrade / force, per product × target

- Marker entry version == staged package version (read from the staged `package.json` — the only version truth) AND all recorded `files[]` exist → **skip** (integrity-verified no-op) unless `--force`.
- Versions differ → **upgrade**: stage new version, install it, then **stale-sweep** — delete every path in the old marker `files[]` not present in the new set (each deletion passes the ownership check of §12.3). Then replace the marker entry. This is what removes a skill dir the new version dropped.
- `--force` → full reinstall even when current; additionally takes ownership in skill collisions (§8.6) and overwrites foreign MCP keys recording `prior` (§8.3).
- Compat shim (claude only): when installing wicked-testing, also write `<configDir>/skills/.wicked-testing-version` with the installed semver (downstream `wg-check` / `check --require` consumers read it). Listed in `files[]`, removed on uninstall. <!-- historical: legacy-install compat shim -->

### 8.2 Atomic write rule (all JSON the script owns or merges)

Every write to a shared config file (`~/.claude.json`, `settings.json`) and the marker: serialize → write `"<name>.wicked-tmp-<pid>-<rand>"` **in the same directory** (same filesystem ⇒ atomic rename) → `renameSync` over the destination. On Windows, `EPERM`/`EBUSY` from AV/indexer locks is retried 3× with 100ms backoff, then the action fails leaving the tmp file for inspection and the **original untouched**. Startup sweeps stale `*.wicked-tmp-*` files older than 1h in directories the script writes — matching only its own prefix.

### 8.3 mcpServers wiring (claude first; invariants apply to any CLI that adopts it)

**Adoption is opt-in and per-CLI; a CLI MUST NOT guess a target.** The invariants below (read-modify-write, atomic tmp+rename, backup, converge-per-server, `json-key` marker) are CLI-agnostic, but the **target location — config file path plus the top-level key that holds the server map — is NOT derivable and must never be inferred.** A CLI wires MCP only after its target is stated *in this section* and verified once against that CLI's actual runtime (the same one-time obligation recorded for claude in Appendix A, J-20). Until then the script MUST silently ignore the registry `mcp` block and keep surfacing `install.mcpInstructions` prose — what `install-codex.ts` and `install-antigravity.ts` do *toward the block* (verified: neither reads the block; the antigravity script emits the note and touches no MCP config file). **Claude's target is the only one specified so far.** The Gemini family has **no** specified MCP target, so the antigravity script does not wire MCP; a future adopter adds a "Gemini-family MCP target" line here (file + key, verified) before wiring — it does not invent `~/.gemini/????.json`. Hooks wiring (§8.4) follows the identical opt-in-with-explicit-target rule.

**Two distinct MCP mechanisms — do not conflate them.** "MCP wiring" is not one thing:

1. **Registry-block JSON-file wiring (this section).** Read-modify-write a config file's server map, driven by the registry `mcp` block (§4.1). This is the mechanism whose *target — file path + top-level key — is not derivable and must never be inferred*; it is opt-in per CLI and requires an explicit, verified target. **Claude adopts mechanism 1** (`~/.claude.json` → `mcpServers`).
2. **CLI-native subcommand registration.** Invoke the CLI's own MCP-registration command (e.g. an `mcp add` subcommand); the CLI owns its MCP store behind that subcommand, so there is **no config-file target to state or verify**, and the guess-a-target prohibition does not apply to it. **The codex script uses mechanism 2 to create and mechanism 1 to repair.** It creates an `mcp-binary` product's entry with `codex mcp add <id> -- <binary>`; state is read from `codex mcp get <id> --json`. It does not use `mcp add` to fix an existing entry: that call rewrites the whole entry and drops `cwd`, `env_vars`, `enabled`, `required`, tool lists, approval modes and timeouts, some of which `mcp get --json` does not even show. **Codex mechanism-1 target, verified against codex-cli 0.163.0:** `<codexHome>/config.toml`, table `[mcp_servers.<name>]` (bare, literal or basic-string keys, escapes decoded, read by a small TOML key scanner that skips values, comments and multi-line strings and arrays), key `command`, a single-line quoted string (a CRLF line is tolerated and keeps its ending). Only that line is replaced. The write uses a backup and tmp + rename, and the file's permission bits are kept. A symlinked `config.toml` is edited at its target, so the link stays. `codex mcp get --json` must read back the new command with every other field unchanged, or the backup is restored. An entry in any other form (several tables, only subtables, an array of tables, dotted keys, a key under `[mcp_servers]`, an inline `mcp_servers`, a multi-line command, a line the scanner cannot read) is reported and not touched. It is never treated as absent, so `codex mcp add` never runs over it and repairs the `wicked-estate` entry for the garden plugin (§7.6). It reads no `mcp` block. That code is codex-specific, not a template: a mechanism-2 adopter writes its own `<cli> mcp add` call from this section. A CLI whose runtime exposes such a subcommand MAY use this mechanism; if it does, that is the CLI team's own integration detail, not something this contract prescribes or that you model on another CLI.

**Which a new CLI should use.** If your CLI exposes an `mcp add`-style subcommand, mechanism 2 is the simplest, safest option — invoke `<cli> mcp add <server> -- <binaryPath>` for the `mcp-binary` products (e.g. wicked-estate) and never touch a config file. If your CLI has no such subcommand, you MAY adopt mechanism 1 after stating and verifying your JSON target **in this section**. Doing neither is always conforming: a script that wires no MCP simply surfaces `install.mcpInstructions` prose — which is what the antigravity script does. A future Gemini-family adopter, for instance, would pick one mechanism and document it here (a verified target line for mechanism 1, or its own `mcp add` call for mechanism 2) — it never invents `~/.gemini/????.json`.

Target file (claude): for the default `~/.claude` home, `~/.claude.json` (top-level `mcpServers` key — a file that also holds unrelated user state); for a target derived from `CLAUDE_CONFIG_DIR`/`--claude-home`, `<dir>/.claude.json` (Claude Code relocates its state file into the override dir; the implementer must verify this against the installed Claude Code version once and note the check in the PR — Appendix A, J-20).

1. **Read-modify-write, never clobber.** Add/replace ONLY the entries named in the product's `mcp` block; preserve every unknown top-level key and every mcpServers entry the script doesn't own.
2. **Abort on parse failure.** A corrupt config file fails the MCP action with "fix or remove `<file>` and re-run"; it is NEVER replaced with `{}`; the file stays byte-identical. Other asset types for the product still proceed.
3. **Atomic write** per §8.2. **Backup** before the first modification of a given file in a run: copy to `<configDir>/wicked-installer/backups/<basename>.<ISO-compact>.bak`; keep newest 5, prune older.
4. **Converge per server name:** absent → add; present and deep-equal desired → no-op; present and hash-matches our previous write (`wroteHash` in marker) → update to new desired; present and foreign → `collision-skipped` note, no write — unless `--force`, which records the foreign value as `prior` in the marker and overwrites.
5. **Tilde expansion** of `command`/`env` values per §4.1 at write time.
6. **Marker:** every added key recorded as a `json-key` record (§10.2) so uninstall can remove exactly it.
7. **Missing file tolerated:** create one containing only `{ "mcpServers": { ... } }`.

**The `mcp` verb reuses mechanism 1's invariants for claude (§12.5).** `wicked-installer mcp upsert <key>` wires a synthetic one-entry block `{[key]: {command, args}}` through the same read-modify-write path (backup, atomic write, converge per server name, `collision-skipped` unless `--force`) and records it as a `json-key` under the synthetic product id `mcp-server:<key>`; codex and opencode take the verb through mechanism 2 (their own `mcp add`). Pi and the Gemini family stay unwired: the verb reports them `unsupported` until a target is stated here and verified.

### 8.4 Hooks wiring (claude: `<configDir>/settings.json`, event-keyed arrays)

**Opt-in and per-CLI, same rule as §8.3.** A CLI wires hooks only after its hook config file and event model are stated here and verified against that CLI's runtime; until then it ignores the product's `hooks/` assets (recording a note) rather than guessing where they go. Claude's model — below — is `<configDir>/settings.json` with event-keyed arrays. No other CLI (codex, antigravity/gemini) has a specified hooks target yet, so none of them wire hooks today.

- Hook scripts and runtime siblings are NOT scattered into the config dir. The product payload (its `hooks/` plus sibling dirs the hooks/skills reference — e.g. wicked-testing's `lib/`, `scenarios/`, `schemas/`; wicked-garden's `scripts/`) is copied to the owned root `<configDir>/wicked-installer/products/<productId>/` (replace-on-install; recorded as one `dir` record). <!-- historical -->
- `${CLAUDE_PLUGIN_ROOT}` in every command string from the product's `hooks/hooks.json` is rewritten to that absolute payload root at merge time (the variable only exists for real plugin installs). This rewrite is also the **ownership key**: an entry is owned by product P iff its command contains `wicked-installer/products/<P>` (compare with normalized separators — marker stores forward slashes; live settings.json on Windows contains backslashes). Ownership is thus derivable from the entry itself and survives marker loss.
- Converge = **remove all owned entries for P, then insert the current desired set** — structurally incapable of duplication on re-run. Preserve all foreign matcher groups and unknown settings.json keys; parse-failure, backup, and atomicity rules of §8.2/§8.3 apply.

### 8.5 Skills convergence

v1.1: **replace-on-install** — delete the owned dest dir, then copy — so files removed upstream don't linger. Deletion is gated by ownership: the marker lists the dir, or (marker silent) a two-signal signature check — SKILL.md frontmatter `name:` matches AND the body/frontmatter references the product. A third-party skill squatting the name is never deleted (§8.6 applies instead).

### 8.6 Skill collisions (two products, one dest name)

Prefixing makes this rare by construction (and the vault/loom absorptions eliminated the known cases). Policy: **first installed wins.** The later product's copy action reports `collision-skipped` naming the owner (marker lookup, or signature check for unmanaged dirs). `--force` transfers ownership: dir replaced, old owner's marker `files[]` pruned, both reports carry notes. A dir matching neither marker nor signature (genuinely foreign) is never overwritten even with `--force` — hard `failed` action with a rename suggestion. Product teams own uniqueness of `wicked-*` skill names (Appendix A, D-6).

### 8.7 Bins

Post-acquisition verification: each declared bin resolvable via the PATH probe; cargo bins additionally checked at `~/.cargo/bin` / `%USERPROFILE%\.cargo\bin` with a PATH-hint note when found there but not on PATH. Verification failure is a note when assets landed; a missing binary the product cannot function without makes the report `failed`. (The registry has no `bins` field in this revision; probe the names the product's `install` spec implies — Appendix A, D-14.)

---

## 9. Report JSON & exit codes

### 9.1 v1 (frozen — what codex emits)

With `--json`, print exactly one pretty-printed (2-space) JSON object to stdout:

```jsonc
{
  "<cli>Home": "/Users/me/.codex",       // key literally named codexHome / geminiHome / claudeHome ...
  "reports": [
    {
      "productId": "wicked-testing", // historical
      "displayName": "Wicked Testing",
      "success": true,
      "skipped": false,                   // true only for install.type manual|binary
      "message": "Wicked Testing: installed (skills=48)",
      "assets": { "skills": 48 },          // codex emits ONLY skills — no agents/commands keys
      "notes": ["assets source: local"]
    }
  ]
}
```

Without `--json`: one `[ok|manual|failed] <message>` line per product plus indented notes.

**Caution for JSON consumers:** on a real (non-dry-run) v1 install, child processes run with inherited stdio, so npm/cargo output can precede the report on stdout. The report is the LAST complete JSON object on stdout; consumers parse from the tail. `--dry-run --json` output is guaranteed pure. v1.1 scripts SHOULD switch acquisition spawns to captured stdio when `--json` is set, making stdout pure in all modes.

### 9.2 v1.1 additive keys (consumers must tolerate absence AND presence)

```jsonc
{
  "<cli>Home": "...",
  "contract": "1.1",
  "verb": "install",                     // install | status | uninstall
  "dryRun": false,
  "configDirs": ["..."],                 // multi-target CLIs; <cli>Home stays = primary
  "reports": [{
    "productId": "...", "displayName": "...",
    "success": true, "skipped": false, "message": "...",
    "version": "0.7.3",                  // staged/acquired version when known
    "assets": { "skills": 12, "agents": 0, "commands": 0, "mcp": 1, "hooks": 1 },
    "actions": [ { "kind": "copy-skill|write-json-key|merge-hook|acquire|migrate-removed|collision-skipped|collision-moved|restore-prior|remove",
                   "target": "...", "result": "ok|planned|skipped|failed", "detail": "..." } ],
    "notes": []
  }]
}
```

`delivery` (`registered | copied | acquired | manual | planned`) and `pending` (strings) are additive per-report keys (EXP-01): `delivery` says what the script did — wired into the host, files only, a binary only — and never that the capability can run; `pending` lists runtime the script deliberately did not provision and found missing (an `npm-run` product's launcher, which no per-CLI script installs). The central picker renders `delivery` in the summary grid and then runs the **readiness check** (`src/readiness.ts`) over each delivered product's registry `capabilities`: every need — `launcher` (on PATH; its `doctor` self-check, when declared, runs with `UV_OFFLINE=1` so it never fetches, and must print `{"ok": true}`; a garden doctor that picked the `uv` rung but got no Python version offline means the uv environment is not built yet, which is unmet), `python` (python3 → python → py -3 at the floor), `backend` (on PATH) — is met or unmet with a reason and a remedy, and the capability is `ready` or `pending`. An `npx` fallback is never `ready`: it fetches at first use and fails offline, so a missing launcher with a reachable registry is still `pending`. `--offline` skips the registry lookup. Pending never changes the exit code; it changes the closing line. `status` prints the same check for the detected CLIs.

`assets.mcp`/`assets.hooks`/`assets.bins` are additive keys inside the existing object — a v1 parser that reads only `assets.skills` keeps working. **No conforming script copies agents or commands (§7.2)**, so `assets.agents`/`assets.commands` are either absent (the codex reference emits only `skills`) or always `0` (a script that keeps them for v1-parser compatibility, as the claude reference does); they are never nonzero. `skills` is the only asset count guaranteed present. `status`/`uninstall` use the same envelope with verb-appropriate entries. Exit-1-if-any-failed applies with and without `--json`.

---

## 10. Install marker

### 10.1 v1 (as shipped by install-codex — remains readable forever)

Path: `<cliHome>/wicked-installer/<cli>-install.json`

```jsonc
{
  "installedAt": "2026-07-10T12:00:00.000Z",
  "codexHome": "/Users/me/.codex",
  "products": [
    { "id": "wicked-testing", "success": true, "skipped": false, // historical
      "assets": { "skills": 48 }, "notes": ["..."] }   // codex records only skills
  ]
}
```

v1 semantics: the codex script now **keeps the entries of products a run did not touch** and replaces only the ones it ran (it used to record the last run only — Appendix A D-5/J-3), and writes atomically (tmp + rename). Two additive keys per product entry, both optional for readers: `skills` (the directory names of the loose skills it copied into `<codexHome>/skills`, or that it still owns after a removal attempt) and `codexPlugin` (`{pluginId, marketplace, source, version, addedByInstaller}` for the plugin path, §7.6). A third additive key, `skillDigests` (`{<skill dir name>: <sha256>}`, written by the Codex, OpenCode, Pi and Antigravity scripts, wicked-installer#100), holds each recorded skill dir's digest as written (sorted relative paths, file bytes, link targets; walked no-follow; the same `dirDigest` in `./kept-skills.js` that Claude's v2 `sha256` records use). A reinstall replaces a recorded dir in place only while it still has that digest; a changed dir, or a record without a digest (written before #100), is moved to `wicked-installer/kept-skills/` first (§1). A fourth, `assetDigests` (`{<home-relative path>: <sha256>}`, Pi's `extensions/<id>.ts` and `extensions/<id>-hooks`, OpenCode's `plugins/<id>.ts` and `plugins/<id>-hooks`, wicked-installer#115), does the same for the hook adapters: a file's digest is the sha256 of its bytes, a dir's is the same `dirDigest`. Install writes over, and uninstall removes, an adapter only while it still has that digest; anything else is moved to `kept-skills/` and reported as `collision-moved`. A failed run keeps the product's earlier entry whole and adds `lastFailure: {at, message}`. Written even under partial failure; skipped under `--dry-run` (logged instead). A marker without `markerVersion` is legacy: `status` reports `state: "legacy-marker"` with the note "exact uninstall unavailable — re-run install to upgrade bookkeeping"; `uninstall` falls back to heuristics (§12.3). The first v1.1 install run rewrites it as v2, preserving legacy product entries it can still verify on disk.

### 10.2 v2 (v1.1 — the files manifest that makes exact uninstall possible)

One marker **per config dir** the script writes into (uninstall bookkeeping must be local to the dir it describes). Path unchanged: `<configDir>/wicked-installer/<cli>-install.json`.

<!-- historical: v1.1 marker example captured from a pre-retirement install — the shape v1 parsers must still read -->
```jsonc
{
  "markerVersion": 2,
  "cli": "claude",
  "configDir": "/Users/x/.claude",
  "installerVersion": "0.2.0",
  "updatedAt": "2026-07-10T12:00:00.000Z",
  "products": {
    "wicked-testing": {
      "version": "0.7.3",
      "installedAt": "2026-07-10T12:00:00.000Z",
      "source": "local",                       // local | npm-pack | git
      "lastResult": "installed",               // installed | partial | failed
      "assets": { "skills": 48, "agents": 0, "commands": 0, "mcp": 0, "hooks": 1 },
      "files": [
        { "kind": "dir",  "path": "skills/wicked-testing-acceptance" },
        { "kind": "file", "path": "skills/.wicked-testing-version" },
        { "kind": "dir",  "path": "wicked-installer/products/wicked-testing" },
        { "kind": "json-key", "file": "~/.claude.json", "pointer": "/mcpServers/wicked-estate",
          "wroteHash": "sha256:...", "prior": null },
        { "kind": "hooks-entry", "file": "settings.json", "event": "Stop",
          "ownerMatch": { "commandContains": "wicked-installer/products/wicked-testing" } }
      ],
      "notes": []
    }
  }
}
```
<!-- /historical -->

Rules:
- **The marker is a statement of what exists on disk, not of success.** Written on every non-dry run, including mixed-success and failed runs.
- **Per-product merge, keyed by id** — never whole-file overwrite. Read existing marker (v1 or v2), upsert entries for THIS run's products, preserve all others, write back atomically (§8.2).
- **Incremental flush:** rewrite after *each product* completes; a crash loses at most the in-flight product's record.
- **Journal rule:** `files[]` is appended as operations succeed, so a product failing halfway has `lastResult: "partial"` and a `files[]` listing exactly the partial footprint — `uninstall` can clean it, re-`install` converges forward.
- `path`/`file` values: configDir-relative when inside the config dir; absolute (with `~/` shorthand) otherwise. Stored with forward slashes; normalized via `path.join` on read.
- `json-key`: `pointer` is an RFC 6901 JSON Pointer into `file`. `wroteHash` = `sha256:` + hash of the canonical JSON (sorted keys) of the value written. `prior` = the pre-existing value (non-null only when `--force` replaced a foreign value), enabling restore on uninstall.
- `hooks-entry`: owned hook objects are identified by `ownerMatch.commandContains` (§8.4) — ownership survives marker loss.
- `dir` under `skills/` (Claude, installer#104): carries `sha256`, a digest of the dir as written (sorted relative paths, file bytes, any link or other entry; walked no-follow). The path alone is not proof: a reinstall replaces, and an uninstall removes, only a dir that still has that digest. A changed dir, an unreadable one, or a record without `sha256` (written before #104) is moved to `wicked-installer/kept-skills/`, never deleted. The same check applies when `--force` takes over a dir another product records. Readers that do not know the field ignore it.
- Record paths as CREATED (post-sanitization destination names), never source paths.

---

## 11. Multi-config-dir resolution (claude) & detection

### 11.1 Claude target resolution (policy lives in ONE place — the claude script)

Precedence — first non-empty level wins as the FULL target set:

1. `--claude-home <dir>` (repeatable; each occurrence adds a target). Explicit flag ⇒ **trusted**: identity check skipped, created if absent, single/multi exactly as given.
2. `CLAUDE_CONFIG_DIR` env — **authoritative and EXCLUSIVE when set** (matches Claude Code's actual runtime: when set, Claude Code reads only that dir; installing into `~/.claude` too would produce dead files). Split on **`path.delimiter` plus `,`** (`;`+`,` on Windows, `:`+`,` elsewhere — never bare `:` on win32, `C:\Users\...` would shatter). Each path tilde-expanded. Trusted at install time (fresh empty dir must work); re-verified by `status`.
3. Probe the default home, identity-filtered: **`~/.claude` only** — the sole config root Claude Code actually reads, with its state file `~/.claude.json` alongside it. **Two-signal rule:** dir exists AND any-of identity markers present — `settings.json`, `plugins/`, `projects/`. Bare-dir existence is never enough. No other default dir is probed: Claude Code reads only `~/.claude` (+ `~/.claude.json`), or `CLAUDE_CONFIG_DIR` exclusively when set (step 2), so assets written into any other location — `~/.config/claude`, a developer's `~/alt-configs/.claude`, etc. — would never load. A no-flag, no-env install therefore targets at most `~/.claude`.
4. Nothing passes ⇒ `install` creates `~/.claude` (selection is consent, matching codex); `status`/`uninstall` exit 2.

Fan-out: skills, hooks, payload dirs, version stamps, and the marker are written **per config dir** (independent per-target success/failure, §7.4). The MCP file per target is defined in §8.3. Report: `claudeHome` = primary target; `configDirs` = full list (§9.2).

This superseded the additive `configDirs()` that used to live in `src/installer.ts` (Appendix A, J-6); it has been removed — every path, the `git-plugin` install included, resolves its targets through the shared resolver.

### 11.2 Detection heuristics (script preflight AND central picker)

Two independent signals, both reported: `binOnPath` (`where` on win32 / `command -v` elsewhere, 2–3s timeout) and `homeDetected` (root + ANY-of identity markers):

| CLI | bin | home root(s) | identity markers (ANY-of) |
|---|---|---|---|
| claude | `claude` | §11.1 chain | `settings.json`, `plugins/`, `projects/` |
| codex | `codex` | `$CODEX_HOME` or `~/.codex` | `config.toml`, `config.json`, `auth.json`, `plugins/` |
| gemini family — Antigravity + Gemini CLI, **one owner: `install-antigravity`** (§2.1) | `gemini`, `antigravity-cli` | `$GEMINI_HOME` or `~/.gemini` | `config.json`, `auth/`, `settings.json` |
| cursor | — | `~/.cursor` | `mcp.json`, `User/`, `extensions/`, `settings.json` |
| kiro | `kiro` | `~/.kiro` | `config.json`, `settings.json` |
| opencode | `opencode` | — | bin only |
| pi | — | `~/.pi` | `agent` |

**The Gemini family is one detection target with one owner.** The row above describes a single shared home (`~/.gemini`) served by a single script (`install-antigravity.ts`, §2.1). `gemini` and `antigravity-cli` are two *bins* that both signal the same script — not a discriminator that selects between two scripts, because only one exists. Detection therefore never produces a separate `gemini` entry alongside `antigravity`: `detector.ts` `DETECT_SPECS` carries the `antigravity` slug (whose `bins` already include `gemini`) and **no** separate `gemini` slug. The picker offers the Gemini home exactly once, preselected when either bin or the home markers fire (§14).

GitHub Copilot: **no install script exists and none is planned** — prior art removed the `~/.github/skills` drop as dangerous (dotfile collision; `gh copilot` doesn't read it). Since the picker only offers CLIs with install scripts, Copilot is structurally never offered; do not resurrect it.

---

## 12. Verbs (v1.1)

### 12.1 `install` (default)

The v1 flow (§5–7), plus: marker v2 bookkeeping (§10.2), MCP/hooks wiring where supported (§8.3/§8.4), stale-sweep on upgrade (§8.1), and the **REQUIRED stale-artifact purge (§12.4)**. An existing marker that is **unusable** — does not parse, or sits behind a symlink anywhere in `wicked-installer/claude-install.json` (parents included), or is not a regular file — **fails the install closed**: exit 1 before any staging, copying, deletion or marker write (also under `--dry-run`), with a diagnostic naming the file and the cause; nothing at that path is ever followed, created, renamed or rewritten (`status` reports it on stderr and exits 1 whatever the product selection — also with no ids or `--all`, and even when the marker link is dangling — and `uninstall` skips that target). **Every path below the config dir this script touches is walked no-follow** (`lstatChainNoFollow`): marker discovery/read/write, `skills/`, `agents/`, `commands/`, the hooks payload under `wicked-installer/products/`, `settings.json`, the MCP state file and the backups dir; a symlink in any component is refused with a typed error, and only a genuinely absent component reads as "absent". The product's own source manifests (`hooks/hooks.json`, `skills/*/SKILL.md`, the `platform/claude` override, `package.json`) are walked no-follow from the staged source root as well — one behind a symlink is never read, and that skill / hook set is skipped with a named action. Other paths outside the config dir (the rest of the staging/temp trees, the registry, `~/.local/bin`) are not subject to this walk.

**Claude Code plugins (`type: "claude-plugin"`, e.g. wicked-garden) are not installed by `install-claude` at all.** Copying one into `skills/` or wiring its hooks produces a copy Claude Code never loads; registering it needs Claude Code's own plugin CLI. So the script reports such a product as a manual step (`skipped: true`, "registered by the central installer, not copied by this script"), stages nothing, writes nothing and records no marker entry; its `status` does not report plugins (a marker entry for one can only be a legacy copy), and its `uninstall` of one **removes nothing** — the notice names `claude plugin uninstall <plugin>@<marketplace>` for the registration itself and leaves any legacy copy (and its marker record) in place, byte-identical (issue #20) — the script stays self-contained (§15). A v1 marker is upgraded to v2 with every legacy product entry carried forward (no file manifest, noted as such), never dropped. The **central picker** (§14) hands `install-claude.js` the product list *without* plugins, then registers each plugin through the shared mechanism in `src/claude-plugin.ts` — probe (`claude --version` + on-disk state, every path component lstat'd), `claude plugin marketplace add <source>` only when absent, `claude plugin install|update <plugin>@<marketplace>`, every call with `CLAUDE_CONFIG_DIR=<target>`, then a from-disk verdict (marketplace entry + install record with a real version + payload at `plugins/cache/<marketplace>/<plugin>/<version>/` with a matching manifest version). If the run added the marketplace and the install then fails, the add is rolled back with `claude plugin marketplace remove` only when no intact prior plugin or currently healthy registration would be removed and the state is readable. Native marketplace removal also deletes plugin records and enabled settings, so a repaired marketplace is kept to preserve an intact pre-existing plugin even when the update or repair fails. A failed update does not trigger uninstall of a previously healthy record (including one in a partly unhealthy multi-scope registration), reports the current registration verdict, and fails the product; it does not promise to repair payload damage caused by the native CLI. Fresh/repair installs with no healthy pre-existing record still receive best-effort uninstall cleanup. A failure before any install/update attempt does not uninstall existing state. Rollback refuses unreadable state and preserves a currently healthy registration; these checks do not serialize concurrent installers. A failed process launch does not authorize uninstall, while a started child terminated by a signal can still require partial-state cleanup. Legacy copies an earlier installer left behind — the bare `plugins/<plugin>/` copy, or a skills/hooks copy recorded in this script's marker — are **detected and reported, never removed** ("legacy … copy detected at … — left in place; removal will ship separately", tracked in issue #20). `claude plugin … list` is never used to read state (it writes `<configDir>/.claude.json`); a dry run spawns only the `claude --version` probe.

### 12.2 `status`

Read-only, always safe — never stages or acquires. Per product × target it reports:

- **`installedVersion`** — the marker entry's `version` (fall back to legacy `.wicked-<product>-version` stamps). May be `unknown`: v1 markers and legacy stamps often omit it.
- **`registryVersion`** — *cheaply resolvable* means **without staging or acquiring** (status does neither). The registry Product shape carries **no** product-level version field (`install.version` is only a cargo pin, present on a minority of products). So the only version a status run can read for free is a pinned `install.version`; when the product does not pin one, `registryVersion` is `unknown` and status does **not** attempt to discover it. It is reported informationally when known and is **never required** to reach a `state` verdict.
- **`state: current | stale | missing | partial | legacy-marker | corrupt`** — derived from marker + on-disk integrity, **independent of any version comparison**, so it is always computable:
  - `corrupt` — the target's marker is unparseable.
  - `legacy-marker` — a v1 marker lists the product but has no `files[]` manifest (note: "exact uninstall unavailable — re-run install to upgrade bookkeeping").
  - `missing` — no marker entry for the product in this target.
  - `partial` — the entry's `lastResult` is `"partial"`.
  - `stale` — **integrity drift**: any recorded `dir`/`file` path is absent, **or** a `json-key` pointer no longer holds a value hashing to its `wroteHash` (also surfaced as `modified-externally`). *Optionally* also `stale` when **both** `installedVersion` and a cheaply-resolvable `registryVersion` are known and differ (version-behind) — an enhancement, not a requirement, precisely because `registryVersion` is usually `unknown`.
  - `current` — entry present, `lastResult: "installed"`, and every recorded path/key intact.

Integrity spot-checks feed the `stale` verdict: every recorded `files[]` path exists; SKILL.md present and non-empty for skill dirs; `json-key` pointers still hold a value matching `wroteHash`. Re-verifies identity markers on env-var-derived dirs. Exit 0 when the query succeeds (stale is information, not failure); exit 1 on I/O/parse failure; exit 2 when the CLI isn't present (§3.3). This status model is fully specified here: version is informational and `state` follows marker `lastResult` + on-disk integrity, **never** an unavailable `registryVersion`.

### 12.3 `uninstall`

`uninstall <ids...>` or `uninstall --all` (= every product in the marker). Removes EXACTLY what install created, config entries first, then payload:

- `json-key`: current value hash == `wroteHash` ⇒ delete the key — or restore `prior` when recorded. Hash mismatch ⇒ leave it, report `skipped-modified` ("user changed this; remove `<pointer>` manually"). Atomicity per §8.2.
- `hooks-entry`: remove all entries matching `ownerMatch` from the named event arrays; drop empty matcher groups; never touch foreign entries.
- `dir`/`file`: exists ⇒ ownership/signature check (§8.5) ⇒ remove recursively. A skill dir is removed only while it still has the digest its install recorded (Claude: the v2 record's `sha256`, installer#104; Codex, OpenCode, Pi and Antigravity: `skillDigests`, §10.1, through `retireSkillDir` in `./kept-skills.js`, wicked-installer#113; their hook adapters likewise through `retireAsset` and `assetDigests`, wicked-installer#115). A changed dir, or a record without a digest, is moved to `<cliHome>/wicked-installer/kept-skills/` instead (never through a link) and printed on stderr. Codex, OpenCode, Pi and Antigravity report it as a `collision-moved` action naming the kept path; Claude reports it as a `remove` action (`result: "ok"`) whose `detail` names the kept path. Never remove shared discovery dirs (`skills/`, `agents/`, `commands/`) themselves; prune `wicked-installer/products/<id>` and backups per retention.
- Then: legacy sweeps (§12.4), delete the product's marker entry; delete the marker (and `wicked-installer/` if empty) when the last product goes.
- **Binaries are NOT removed by default** — npm/cargo globals are machine-scoped and shared across CLIs; uninstalling one CLI's integration must not break another. `--purge-binaries` opts in to `npm rm -g` / `cargo uninstall` with a warning listing other CLIs whose markers still reference the product.
- **v1/legacy markers — heuristic mode:** remove only product-prefixed paths this convention itself would have created (`<cliHome>/skills/<productId>-*` plus pass-through skill names recorded in marker asset notes, `<cliHome>/commands/<productId>/`, `<cliHome>/agents/<productId>-*`), each gated by the signature check (a guessed skill dir has no digest, so on Codex, OpenCode, Pi and Antigravity it is moved to kept-skills, not deleted); NEVER touch shared JSON config files (report `manual-review` — we can't know we wrote them); flag the report entry `"heuristic": true`.
- Supports `--dry-run` (prints the exact removal list, including `skipped-modified` verdicts) and `--json`.

### 12.4 Stale-artifact purge (REQUIRED on install; also runs on uninstall)

**Purging your product's own prior-era artifacts is a REQUIRED install behavior, not optional cleanup.** Products used to ship `agents/` and `commands/` and were namespaced differently; upgrading from such an install leaves orphans behind (e.g. stale `~/.claude/agents/<productId>-*.md` and `~/.claude/commands/<productId>/`). On every install — and as part of uninstall — a conforming script MUST take **its own product's** stale artifacts out of the CLI's discovery dirs (by a move to kept-skills when nothing proves one unchanged, below), and MUST NOT touch anything it cannot prove it owns.

**What to remove.** For each product being installed, sweep the artifacts a prior era of this convention could have created for that product:

- pre-skills-only `agents/<productId>-*.md` (product-prefixed agent files);
- `commands/<productId>/` (the product's command-namespace dir);
- earlier-era skill dirs the product no longer ships (bare-name or renamed dirs — e.g. after the vault→testing / loom→garden absorptions);
- any product-owned tree recorded in an **older marker's `files[]`** that the current install no longer produces (this is the §8.1 stale-sweep on upgrade).

**How ownership is proven — two sources, each safe to run unconditionally:**

1. **Marker `files[]` (exact).** The marker (§10.2) lists every path this convention created for the product; **that manifest is precisely what enables *exact* removal.** On upgrade, delete every old-marker `files[]` entry absent from the new set; on uninstall, delete the recorded set. Each deletion still passes the §8.5/§12.3 ownership check.
2. **Product-prefixed naming heuristic (fallback for artifacts a marker never recorded — a legacy/v1 marker, or a pre-marker install).** Only paths this convention itself would have created for the product qualify: `<cliHome>/agents/<productId>-*.md`, `<cliHome>/commands/<productId>/`, and product-signature-matching skill dirs. Each is gated by the two-signal signature check (§8.5) before removal.

**Never touch a foreign file.** A path matching neither the marker nor the product-prefixed/signature test is left alone. Shared discovery dirs (`skills/`, `agents/`, `commands/`) are never themselves removed — only product-owned entries inside them. Shared JSON config files are never swept heuristically (report `manual-review`; §12.3).

**Reporting.** Every purge is reported (§9.2). Under `--dry-run`, which writes nothing, each is a `migrate-removed` action with `result: "planned"`, so `--dry-run` prints the exact purge list first. On a real run, an `agents/` or `commands/` artifact is moved rather than deleted and reported as `collision-moved` (below); any other purged path is a `migrate-removed` action with `result: "ok"`.

**Kept, not deleted (wicked-installer#118).** Prior-era `agents/` and `commands/` artifacts were never recorded with a digest, so nothing proves one is still the installer's copy: a person may have edited it, or written their own under the product's name. Claude's purge therefore takes each out of the discovery dirs by one move to `<configDir>/wicked-installer/kept-skills/<name>-<stamp>` (never through a link), prints the kept path on stderr and reports a `collision-moved` action naming it; `--dry-run` reports a planned `migrate-removed` that says it would move. A path the move refuses (a planted link in the kept-skills chain) is left in place and reported `skipped`.

(Illustration, non-normative: the claude reference performs this on install — it sweeps `commands/<id>/` and `agents/<id>-*.md`, plus pre-0.3 bare-name skill dirs and the old hardcoded `~/.claude/plugins/wicked-garden/` tree, each signature-gated, emitting `migrate-removed` (or `collision-moved` for the `agents/` and `commands/` artifacts it moves to kept-skills, #118). Its slug-specific set is its own; the REQUIRED behavior for *your* script is the product-prefixed rule above.)

### 12.5 `mcp` (one ad-hoc MCP server, by key)

Writes ONE MCP server — not a registry product — into the operator's CLI MCP configurations, idempotently by key, and removes it again. Built for a running process (wicked-crew's `mcp-server` workflow `install` phase, through wicked-garden's `scripts/mcp/install.py`).

```
wicked-installer mcp upsert <key> --command <bin> [--arg <a>]... [--cli all|<cli>[,<cli>...]] [--force] [--dry-run] [--json] [--<cli>-home <dir>]...
wicked-installer mcp remove <key> [--cli ...] [--dry-run] [--json] [--<cli>-home <dir>]...
install-<cli> mcp upsert|remove <key> ...          (the per-CLI verb mode the dispatcher spawns)
```

- `<key>` matches `^[a-z][a-z0-9-]{0,63}$` (crew's registry and the garden scaffold use the same rule) and is the server name in every CLI.
- `--command` is a bare command name or an absolute path; a leading `~` is expanded (§1.1). A relative path with a separator is refused. `--arg` is repeatable; values pass through untouched and in order (a value may begin with `-`).
- `--cli` defaults to `all` = every CLI whose `dist/install-<cli>.js` is bundled and whose home or command is detected (`detectCli`, §11.2), plus any CLI given an explicit `--<cli>-home`. Home flags: `--claude-home` (repeatable, §11.1), `--codex-home`, `--opencode-home`, `--gemini-home` (alias `--antigravity-home`), `--pi-home`.
- **No `--env`.** An entry this verb creates carries no environment: the CLI host launches the server with the operator's shell environment, and the one secret a server needs is named by the server's own documentation. The verb takes no secret value; `--env` is rejected as a bad argument. An existing entry's own settings, env included, are the person's (wicked-installer#117): OpenCode keeps them in place, and a Codex entry that `codex mcp add` would replace has them copied first to `<codexHome>/wicked-installer/kept-skills/` (mode 0600).
- `index.ts` stays a dispatcher: it validates the arguments, selects CLIs and runs `process.execPath dist/install-<cli>.js mcp ... --json` for each, sequentially; every CLI's behaviour lives in its own script (§2.1 ownership).

| CLI | Mechanism | `upsert` | `remove` |
|---|---|---|---|
| claude | 1 (§8.3) | every §11.1 target: `mcpServers.<key>` in `.claude.json` via `wireMcp` — backup, atomic write, converge by name; foreign value → `skipped` (collision-skipped) unless `--force` (prior kept in the marker); `json-key` marker record under product id `mcp-server:<key>`, so `status` and `uninstall --all` see it | deletes the key when its hash matches our `wroteHash` (restores a `--force` prior), else `skipped` (skipped-modified, record kept); a key we never wrote is never removed |
| codex | 2 | state from `codex mcp get <key> --json`; absent → `codex mcp add <key> -- <command> <args...>`; a different command or args → `codex mcp remove <key>` then add, after a copy of the entry's settings this verb never writes (any key besides `command` and `args`, or a subtable such as `env`) is kept in `<codexHome>/wicked-installer/kept-skills/<key>.mcp-entry.toml-<stamp>` (mode 0600) and named in the detail, wicked-installer#117 (`env` and other settings are the person's, never drift); an entry the scanner cannot place with certainty (an inline table, dotted keys, a repeated table) is `manual`, and nothing is removed; `CODEX_HOME` = the codex home. The v1 marker gains a product entry `mcp-server:<key>` whose notes line names the registration (shape unchanged) | `codex mcp remove <key>`, after the same kept copy of the person's settings; entry dropped from the marker |
| opencode | 2 | state read from the config `opencode mcp add` writes (`opencode.jsonc`, else `opencode.json`) — `opencode mcp list` is not used because it launches every configured server; absent → `opencode mcp add <key> -- <command> <args...>` (`XDG_CONFIG_HOME` = the home's parent), then re-read to confirm. An existing entry whose `type` and `command` match converges; every other key (`environment`, a timeout, `enabled`/`disabled`) is the person's, and a disabled entry is left disabled and said so. An existing entry with a different command is updated in place, its `type` and `command` only, through this script's own JSON write (the report says the file was rewritten as JSON, and that JSONC comments were dropped when it had some), never through `opencode mcp add`, which replaces an entry whole (wicked-installer#117); a `remote` (non-local) or non-object entry is `manual`. For a new entry, a numeric-looking argument, or a home whose basename is not `opencode`, is `manual` with the exact JSON to add: opencode's argv parser writes `3000` as a number, which opencode then rejects | `manual`: opencode has no `mcp remove`; the detail names the entry to delete and the file |
| pi | — | `unsupported` (no `pi mcp`, no mcpServers map; §8.3) | `unsupported` |
| antigravity | — | `unsupported: no stated MCP target (INTERFACE §8.3)` | same |

**Output.** `--json` prints one envelope (`schemas/install-report.schema.json` `$defs.mcpEnvelope`): `{verb, key, command, args, dryRun, clis: [{cli, result, target, detail}]}`, `result` ∈ `written | converged | updated | removed | skipped | unsupported | manual | failed | planned`. Each script prints the same envelope for its own CLI and the dispatcher concatenates their `clis`. `--dry-run` writes nothing (read-only state probes such as `codex mcp get` may run) and reports `planned`. Human output is one line per CLI entry, as `status` renders.

**Exit codes.** `0` when no entry is `failed` (`skipped`, `unsupported` and `manual` are not failures); `1` when any entry failed, or when no CLI was selected (`--cli all` detected none); `2` for bad arguments (key rule, missing `--command` on upsert, relative `--command`, unknown `--cli`/option, `--env`). A corrupt `.claude.json` fails that CLI with "fix or remove `<file>` and re-run" and leaves the file byte-identical (§8.3 invariant 2).

### 12.6 `cleanup-legacy` (central installer; issue #20)

Removes the **legacy, unregistered** copies of a Claude Code plugin (wicked-garden) that earlier installers left in a Claude config dir — the bare `plugins/<plugin>/` copy (`npx wicked-garden install`) and the skills/hooks/MCP entries an earlier `install-claude.js` recorded for it in its marker — **only where ownership is proven**. `install` keeps detecting and reporting these copies and names this verb; it never removes them.

```
wicked-installer cleanup-legacy [--claude-home <dir>]... [--dry-run] [--json]
```

**Decisions.**
- **Opt-in verb, not automatic on install.** The removal is driven by data on disk (a marker), so it runs only when the operator asks. Install never deletes.
- **Registration first.** For each config dir (§11.1 resolution: `--claude-home`, else `CLAUDE_CONFIG_DIR`, else `~/.claude`), the plugin registration is re-derived from disk (`registrationVerdict`). Unless it is `registered`, nothing is removed and the dir reports `blocked`.
- **Positive ownership per entry, validated before anything is touched:**
  - Marker paths must be relative, with no empty/`.`/`..` segment, no drive and no `~`. Every component below the config dir is lstat'd (a symlink anywhere is refused, never followed), and the leaf must be realpath-contained in the dir.
  - `dir`/`file` records are removed only on the allow-list: `skills/<product>*` (a real directory whose `SKILL.md` is a regular file carrying the product id), or `wicked-installer/products/<product>/…`.
  - `json-key` is accepted only for `/mcpServers/<name>` in this dir's own `.claude.json`. The value must still hash to `wroteHash`, and a recorded `prior` is restored. **No exception for the default home's `~/.claude.json`:** a cleanup of dir X touches nothing outside X, so such a record is refused (remove that key by hand).
  - `hooks-entry` is accepted only in this dir's `settings.json`, on a well-formed event name, with the product's own owner key `wicked-installer/products/<product>`. Only hook groups carrying that key are removed.
  - The bare copy is removed only when it is a real directory whose `.claude-plugin/plugin.json` is a regular file naming the plugin.
  - A v1 marker entry, or a v2 record without a file manifest, cannot prove ownership. It is refused, and its copies are left for the operator.
- **All or nothing per dir.** If one entry is refused, nothing in that dir is removed, the marker record is kept, the dir reports `failed`, and the run exits 1.
- **Order.** Config edits (one backup under `wicked-installer/backups/` plus an atomic replace per file), then recorded paths, then the bare copy, then the marker. The marker record is dropped only after every removal has succeeded; the marker file is deleted when no product is left in it. A failure part-way stops the run and keeps the record, and a re-run treats already-removed entries as `absent`.
- `--dry-run` reports exactly the removals that would happen (`planned`), under the same rules, and writes nothing.

**Output.** `--json` prints `$defs.cleanupLegacyEnvelope`: `{verb: "cleanup-legacy", dryRun, dirs: [{configDir, productId, registration, result, removals: [{kind, target, result, detail}]}]}`. Dir `result` is one of `cleaned | planned | nothing | blocked | failed`. Removal `result` is one of `removed | planned | absent | kept | refused | failed`. **Exit:** 0 when no dir is `failed`/`blocked`, 1 otherwise, 2 for bad arguments.

---

## 13. Dry-run guarantees

1. **Zero writes outside the OS temp dir.** No mkdir under the CLI home, no marker write, no config-file writes, no backups, no `npm i -g`/`cargo install`, no PATH mutations. Print `dry-run: <action>` lines for every command (with cwd when set), mkdir, tree copy (`copy <src> -> <dest>`), and marker write.
2. **Staging into temp (git clone, npm pack) is permitted and encouraged** in dry-run — it's what makes reported asset counts real. Where a script skips staging (codex skips npm-pack today — conforming v1), v1.1 scripts must say so: note `asset counts unavailable (dry-run, npm-pack source)` rather than reporting confident zeros. Only local-checkout sources are guaranteed accurate in v1.
3. `--dry-run --json` emits the **same report schema** with `dryRun: true` and every action's `result: "planned"` — the central picker parses dry and real runs identically. Stdout is guaranteed pure JSON (this is the validated conformance check).
4. Dry-run reproduces failures detectable without writing: unknown product ids, retired product ids, missing cargo toolchain, unreadable registry, corrupt target JSON ⇒ same exit codes as a real run.
5. The central readiness check under `--dry-run` is PATH probes only — no `doctor`, no `python --version`, no registry lookup — and says so per need. A capability whose needs are all on PATH but unverified is `unchecked`, never `ready`.

---

## 14. Central picker (`src/index.ts`)

The first selected script acquires shared binaries. Its result must confirm
Crew and each dependency before the installer runs Crew setup or offers
startup instructions. A later script can install host assets, but its report
cannot establish that a machine upgrade succeeded. Required capabilities
that remain unchecked are shown alongside pending ones. Optional capabilities
do not prevent completion.

Flow: existing product/bundle picker → dependency resolution (`src/resolver.ts`) → CLI detection (§11.2 signals + glob of `dist/install-*.js` next to `dist/index.js`) → multi-select CLIs → spawn each selected script **sequentially** as `process.execPath dist/install-<cli>.js <ids...> --json` (never rely on shebangs — Windows), appending `--skip-binaries` for the 2nd..nth, passing through `--dry-run`/`--force` → parse each stdout (tail JSON object; tolerate v1 shape, absent verbs, absent mcp support) → render one aggregate product × CLI summary table → exit 1 if any script exited nonzero or any report failed; treat exit 2 as "CLI not present", not an error. A script whose stdout fails to parse is reported failed with its raw tail attached.

**The `mcp` verb (§12.5)** is dispatched the same way, without the picker: `src/mcp-verb.ts` parses `mcp upsert|remove <key>`, selects CLIs (`--cli`, default every bundled script whose CLI is detected), spawns `process.execPath dist/install-<cli>.js mcp ... --json` per CLI and concatenates the `clis` entries of their envelopes; a script that prints no envelope is reported `failed` with its stderr tail.

**Offer rule:** a CLI is offered iff `dist/install-<cli>.js` exists — shipping the script IS registering with the picker; no adapters registry exists. Preselected when either detection signal fires; shown unchecked with "not detected — home will be created" when neither fires (selecting it is allowed). A CLI with no install script is never offered.

**Shared-home de-duplication (§2.1).** At most one script owns a config root, so the picker never offers the same home twice and never runs two scripts into one dir in a single pass. The bundled scripts satisfy this by construction — `codex`→`~/.codex`, `claude`→its §11.1 chain, `antigravity`→`~/.gemini`; there is no `install-gemini.js`. A CLI team MUST NOT ship a second script targeting a home an existing script owns. If the picker ever discovers two scripts whose resolved default homes collide, it offers only the one whose slug is the config-root owner (the antigravity script for `~/.gemini`) and drops the other with a warning — the §2.1 invariant is enforced at the picker, not silently violated.

`detector.ts` marker sets upgrade to the §11.2 table; its `DETECT_SPECS` carries no separate `gemini` entry — the Gemini home is detected under the `antigravity` slug alone (§2.1/§11.2), so the two-owners-one-home offer can never occur. Its `isProductInstalled` hardcoded `~/.claude` probes (including the Windows-impossible `wicked-testing:acceptance-testing` colon dir, detector.ts:79) are superseded by reading markers via each script's `status --json` where available. <!-- historical -->

---

## 15. How to register your CLI (checklist)

1. Copy `src/install-codex.ts` to `src/install-<cli>.ts`. Keep it self-contained: `node:` builtins only, no npm deps, and no imports from other `src/` modules **except `./types.js`, `./release-binary.js` and `./kept-skills.js`** (all dependency-free: `./release-binary.js` imports only `node:` builtins and is the one verified prebuilt-binary acquisition, §5; `./kept-skills.js` imports only `node:` builtins and is the one move that keeps a person's same-named skill dir and the one skill-dir digest, §1) — `./types.js` imports nothing itself and holds the lifecycle predicate (`isInstallable`, `retiredRefusal`) every CLI path must share (§4).
2. Rename the home plumbing: `Options.codexHome` → `<cli>Home`; default `$<CLI>_HOME` then `~/.<cli>`; flags `--<cli>-home`/`--<cli>-home=`; report key `<cli>Home` (literal `<cli>` + `Home`, no transformation — a hyphenated slug like `gemini-wicked` gives the valid key `gemini-wickedHome`; the report `*Home` pattern accepts the same lowercase/digit/hyphen slug set as the marker `cli` field, §9/Appendix B.1); marker `<cli>-install.json`; temp-dir prefix `wicked-<cli>-`; help text; "Installing X for <CLI>..." strings; the PATH-probe command name.
3. Set your platform-override dir: `skills/<skill>/platform/<cli>/` where `<cli>` is your own slug (§7.1). Prefer-with-fallback selection is the v1.1 behavior; a v1 clone that copies the skill tree verbatim carries the subdir along.
4. Map assets to YOUR CLI's layout — adjust §7 destinations, not the discovery/normalization algorithms or the flag surface. Fixed rules for a new script: (a) confirm your `--<cli>-home` default does not resolve to a config root an existing bundled script already owns (§2.1); (b) do NOT copy `agents/`/`commands/` — the codex reference has **no** such copy path, so a clone inherits this for free; if you emit those keys at all, report `agents: 0, commands: 0` (§7.2); (c) on install, perform the **REQUIRED stale-artifact purge** of your product's own prior-era `agents/<id>-*.md` and `commands/<id>/` orphans (§12.4), ownership-gated and `--dry-run`-reported; (d) to wire MCP/hooks you must first add and verify your CLI's target file+key per §8.3/§8.4 — otherwise ignore the registry `mcp` block and product `hooks/` assets (surface the prose note), which is conforming; a CLI whose runtime has a native `mcp add` subcommand may instead use mechanism 2 (§8.3).
5. Apply the Windows spawn rule (§1.1) to every npm/npx invocation.
6. Add `dist/install-<cli>.js` to the chmod list in `package.json` `scripts.build`.
7. Do not touch other CLIs' `install-*.ts` files or `registry.json` product entries.
8. Conformance check before PR: `npm run build`, then —
   - `node dist/install-<cli>.js --all --dry-run --json` → exits 0, stdout is exactly one JSON object with `<cli>Home` + `reports[]`;
   - `node dist/install-<cli>.js wicked-garden --dry-run` → resolves `requires` (bus, testing ordered first);
   - `node dist/install-<cli>.js bogus-id` → exits 1 with `unknown product: bogus-id`;
   - `--products a,b`, `--<cli>-home=/tmp/x`, and bare-flag rejection behave per §3.
9. PR checklist: cross-platform (`where`/`which` gated, `path.join` throughout, `.cmd` spawn rule), unknown-registry-field tolerant, per-product failure isolation, idempotent re-run, marker written, `--force`/`--skip-binaries` accepted; v1.1 extensions (verbs/mcp/marker-v2) optional but flag-compatible if present.

---

## Appendix A — Decisions

Carried from the codex reference (accidental or ambiguous behavior, resolved):

- **D-1 — `--json` stdout purity.** v1 conforming as-is (inherited stdio interleaves); consumers parse the trailing JSON object. v1.1 scripts SHOULD capture acquisition stdio when `--json` is set.
- **D-2 — `--force` is a parsed no-op in v1.** Keep accepting; v1.1 gives it the §8.1/§8.6 meaning. Never repurpose.
- **D-4 — no "CLI not present" exit for install.** Invoking an install script is consent; the script warns and creates the home. Detection belongs to the picker and to `status`.
- **D-5 — v1 marker is last-run-only.** Accidental defect; fixed by marker v2 per-product merge. v2 implementations MUST merge.
- **D-6 — skill-name pass-through** (`wicked-*` / `:`-containing names kept unprefixed): product teams own uniqueness of `wicked-*` skill names; §8.6 handles the residual collision risk.
- **D-8 — `dist` in the copy-skip set:** deliberate; products must not ship skills inside `dist/`.
- **D-9 — agents/commands are not an installed asset type (§7.2).** No conforming script copies `agents/`/`commands/` — the codex reference copies skills only (asset counts `{ skills }`), and so does the antigravity script. The `agents`/`commands` report/marker keys persist solely for v1-parser compatibility; they are absent (codex) or `0` (claude), never nonzero. Prior-era orphans left by old installs are removed by the REQUIRED stale-artifact purge (§12.4), not re-created. (This supersedes the earlier "grandfathered copying" framing, which described behavior that no bundled script performs.)
- **D-11 — design-status products install when explicitly named.** Intentional escape hatch; `manual` type makes it harmless.
- **D-12 — bare value-flags error as "unknown option".** Accidental phrasing, correct outcome (reject over silent default). Keep.
- **D-14 — bins verification** deferred to §8.7/`status` probing; no registry `bins` field in this revision.

Judged in this synthesis (conflict → decision → why):

- **J-1 — Skeleton.** Design A's document structure and v1 codification adopted wholesale; Design B's operational semantics grafted into §8, §10–13. Why: A is the document a third-party team implements from; B is the correctness of what they implement. They are complementary, not competing.
- **J-2 — Marker v2 record format: B's structured objects** over A's `json:path#keypath` string grammar. Why: strings cannot carry `wroteHash`/`prior`, which are what make hash-guarded deletion and foreign-value restore possible; structured records need no ad-hoc parser.
- **J-3 — Marker keying: object keyed by product id (B)**, not array upsert (A). Why: upsert-by-id is the operation; an object makes it O(1) and unambiguous. `markerVersion: 2` discriminates from v1's array shape, so v1 readability is unaffected.
- **J-4 — One marker per config dir (B).** Why: uninstall bookkeeping must live in the dir it describes, or a removed alt-config leaves orphaned records. Degenerates to A's single marker for single-home CLIs.
- **J-5 — Exit code 2 exists, but only for v1.1 `status`/`uninstall` (B)**; `install` never exits 2 (A's D-4). Why: satisfies both "codex as shipped is conforming" (codex has no verbs, uses 0/1 only) and the seed contract's useful not-present signal, where it is genuinely a query answer rather than a refusal.
- **J-6 — `CLAUDE_CONFIG_DIR` is exclusive-when-set** (both drafts agree), split on `path.delimiter` + `,` (B). Why: matches Claude Code's actual runtime (additive install produces dead files in `~/.claude`); bare-`:` splitting shatters `C:\` paths on Windows — verified defect in the current `src/installer.ts:13-22`, which this supersedes.
- **J-7 — wicked-estate `WICKED_ESTATE_DB = ~/.wicked-estate/graph.db` (A)**, not B's `~/.wicked/graph.db`. Why: verified against source — the binary's own default is `DEFAULT_DB = ".wicked-estate/graph.db"` (main.rs:30, cwd-relative); A's value is that default home-anchored, so users who ever ran the server from `$HOME` keep their data; B's value invents a new location. All four DBs pinned explicitly so the collision panic (main.rs:259) cannot fire — that part is B's, kept.
- **J-8 — Platform overrides: prefer-with-fallback is the v1.1 normative selection semantics (§7.1).** The slug is always the script's own `<cli>` token (codex → `platform/codex/`). How any team-owned script (e.g. antigravity) handles overrides for the config root it owns is that team's concern and is not specified or measured here.
- **J-9 — Windows `.cmd` spawn rule (B) is REQUIRED for new scripts (§1.1).** Real Node ≥ 20.12 behavior (CVE-2024-27980): npm/npx `.cmd` shims need `{ shell: true }` + pre-quoted args. The codex reference's `run()` omits it — retroactively failing codex would break the no-breakage guarantee, so it stays a documented v1 caveat there. The fully inlined `winQuote` recipe in §1.1 is the reference a new script copies; you never read another script to get it.
- **J-10 — Report: v1 envelope frozen (both), v1.1 additive keys (B — `contract`, `verb`, `dryRun`, `configDirs`, `version`, `actions[]`, `assets.mcp/hooks`)** plus A's tail-parse consumer rule. Why: additive-only keeps every v1 parser working; `actions[]` is what makes dry-run and uninstall auditable.
- **J-11 — Hooks ownership by payload-root substring (B)** over A's exact-command-string match. Why: survives argument changes across versions and survives marker loss (ownership derivable from the entry itself); exact-string matching breaks on the first arg tweak.
- **J-12 — Skills convergence: replace-on-install (B) in v1.1;** codex's overwrite-copy stays conforming v1. Why: overwrite leaves upstream-deleted files behind; replace is the only convergent semantics — gated by ownership so squatting third-party dirs are safe.
- **J-13 — Dry-run: A's honest-limits documentation + B's guarantees.** Temp-dir staging permitted in dry-run; zero writes outside temp; "counts unavailable" note over confident zeros (v1.1 wording; codex's current zeros+note stay conforming v1).
- **J-14 — `github-binary` Windows mapping specified now (B)** rather than deferred (A's D-10): `%LOCALAPPDATA%\wicked\bin`, `.exe` suffix, no chmod. Why: no registry product uses the type yet, which is exactly why the spec must close the hole before one does.
- **J-15 — Uninstall never removes binaries by default; `--purge-binaries` opts in (B).** Why: npm/cargo globals are machine-scoped and shared across CLIs.
- **J-16 — Verb detection on the first positional (both drafts, same rule stated two ways).** Registry constraint added: product ids must never equal verb names (all are `wicked-*`).
- **J-17 — Copilot: never offered (B's hard rule, softened mechanism).** The offer rule (script-existence) makes it structural; the spec additionally records why no script should be written (`~/.github/skills` collision, verified prior-art removal).
- **J-18 — `src/installer.ts` direct git-plugin path is superseded by the dispatcher.** Its `ASSET_DIRS` shrinks to `["skills"]` when the claude script lands (it currently re-creates orphans testing is deleting, installer.ts:180); the working-tree changes stay until then. The `configDirs()` additive semantics are superseded per J-6.
- **J-19 — B's open questions resolved:** (Q1) `.claude.json` relocates to `<dir>/.claude.json` under `CLAUDE_CONFIG_DIR`/`--claude-home` — codified with a one-time implementation-verification obligation in §8.3; (Q2) wicked-interactive's missing tarball `skills/` — the staging chain (local → git → npm-pack) already covers it once the registry entry gains a repo URL; upstream `files` fix preferred; no contract change; (Q3) wicked-garden's `uv sync` — out of the asset taxonomy; surfaced as a note ("run /wicked-garden:setup"), no new manifest field; (Q4) resolved by J-6.
- **J-20 — D-13 (multi-home reporting) resolved:** `<cli>Home` = primary target, plus v1.1 `configDirs[]`; explicit `--<cli>-home` forces exactly the given target set.
- **J-21 — Config-root ownership is exclusive (§2.1), resolving the shared-`~/.gemini` P0.** Two install scripts MUST NOT share a config root. The Gemini family (Antigravity + Gemini CLI) both read `~/.gemini`, so it is one config root with one owner — a team-owned script — and there is nothing for this contract to split. There is no `install-gemini.ts`; `gemini` is a detection alias, not a slug. Why exclusivity over per-CLI namespacing / refuse-foreign-marker: the marker (§10), skills-convergence (§8.5), and collision (§8.6) semantics all assume a single owner per dir. Enforced in code: `detector.ts` `DETECT_SPECS` carries no separate `gemini` entry (folded into `antigravity`, whose `bins` include `gemini`), and the picker de-dupes colliding homes to the config-root owner (§14). **This contract does not specify how the antigravity script populates `~/.gemini` — that layout is its team's, and a new author never reads it (§7.5).**
- **J-22 — Registry-block MCP wiring (mechanism 1) is opt-in with an explicit, verified per-CLI target (§8.3/§8.4).** No CLI may infer a config-file target/key for mechanism 1; until one is stated in the doc and verified against the CLI's runtime, the `mcp` block and `hooks/` assets are ignored toward that mechanism. **Verified reality:** no script reads the `mcp` block except claude's (mechanism 1). The codex script registers MCP servers through mechanism 2 (`codex mcp add`, §8.3/§7.6), and antigravity wires none, which is conforming. Claude's JSON-file target (`~/.claude.json` → `mcpServers`) is the only mechanism-1 target specified. A CLI whose runtime exposes a native `mcp add`-style subcommand MAY use **mechanism 2** (no config-file target to state or verify) — that is the CLI team's own integration detail, not prescribed here and not modeled on another CLI's script. Why: the config-file target is the one thing that determines whether *mechanism-1* wiring corrupts a foreign config, so guessing it is unacceptable and non-adoption is always safe; mechanism 2 carries no such risk because the CLI owns its own store.
- **J-23 — Detection maps the shared Gemini home to its single owner (§11.2/§14).** The picker offers `~/.gemini` once, via the antigravity script; `gemini` and `antigravity-cli` are two bins signalling the same script, not a discriminator between two scripts (only one exists). If two scripts with colliding resolved homes are ever discovered, the picker offers only the config-root owner and drops the other with a warning — so "both offered, both preselected, both writing the same dir" cannot occur.

---

## Appendix B — JSON Schemas (draft 2020-12)

The authoritative machine-readable copies live beside this document:

- `schemas/install-report.schema.json` — the `--json` stdout envelope (§9).
- `schemas/install-marker.schema.json` — install marker v2 (§10.2).
- `schemas/registry-mcp.schema.json` — the per-product registry `mcp` block (§4.1).

The definitions below are reproduced inline for reading convenience; the files are canonical (they carry `examples`).

### B.1 Report (`--json` stdout)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://wicked.garden/schemas/install-report.json",
  "title": "wicked-installer per-CLI install script report",
  "type": "object",
  "description": "Exactly one property matching ^[a-z][a-z0-9-]*Home$ MUST be present (e.g. codexHome, claudeHome, geminiHome). The key is the <cli> slug (same lowercase/digit/hyphen set as the marker `cli` field) + literal `Home`, no transformation — a hyphenated slug like `gemini-wicked` yields `gemini-wickedHome`. v1 emits only that key plus reports[]; all other top-level keys are v1.1-optional.",
  "patternProperties": {
    "^[a-z][a-z0-9-]*Home$": { "type": "string" }
  },
  "properties": {
    "contract": { "type": "string", "enum": ["1.1"] },
    "verb": { "type": "string", "enum": ["install", "status", "uninstall"] },
    "dryRun": { "type": "boolean" },
    "configDirs": { "type": "array", "items": { "type": "string" } },
    "reports": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["productId", "displayName", "success", "skipped", "message", "assets", "notes"],
        "properties": {
          "productId": { "type": "string" },
          "displayName": { "type": "string" },
          "success": { "type": "boolean" },
          "skipped": { "type": "boolean" },
          "message": { "type": "string" },
          "version": { "type": "string" },
          "heuristic": { "type": "boolean", "description": "uninstall only: removal used v1-marker heuristics" },
          "assets": {
            "type": "object",
            "required": ["skills"],
            "description": "Counts by installed asset type. Taxonomy: skills + mcp + hooks + bins. Only skills is guaranteed present (the codex reference emits it alone). agents/commands are LEGACY keys — no conforming script installs agents or commands, so they are absent or always 0, never nonzero.",
            "properties": {
              "skills": { "type": "integer", "minimum": 0 },
              "mcp": { "type": "integer", "minimum": 0 },
              "hooks": { "type": "integer", "minimum": 0 },
              "bins": { "type": "integer", "minimum": 0 },
              "agents": { "type": "integer", "minimum": 0, "description": "legacy; absent or 0, never nonzero" },
              "commands": { "type": "integer", "minimum": 0, "description": "legacy; absent or 0, never nonzero" }
            },
            "additionalProperties": false
          },
          "actions": {
            "type": "array",
            "items": {
              "type": "object",
              "required": ["kind", "target", "result"],
              "properties": {
                "kind": { "type": "string", "enum": ["copy-skill", "write-json-key", "merge-hook", "acquire", "migrate-removed", "collision-skipped", "collision-moved", "restore-prior", "remove"] },
                "target": { "type": "string" },
                "result": { "type": "string", "enum": ["ok", "planned", "skipped", "failed"] },
                "detail": { "type": "string" }
              },
              "additionalProperties": false
            }
          },
          "notes": { "type": "array", "items": { "type": "string" } }
        },
        "additionalProperties": true
      }
    }
  },
  "required": ["reports"],
  "additionalProperties": true
}
```

### B.2 Install marker v2

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://wicked.garden/schemas/install-marker-v2.json",
  "title": "wicked-installer install marker v2",
  "type": "object",
  "required": ["markerVersion", "cli", "configDir", "updatedAt", "products"],
  "properties": {
    "markerVersion": { "const": 2 },
    "cli": { "type": "string", "pattern": "^[a-z][a-z0-9-]*$" },
    "configDir": { "type": "string" },
    "installerVersion": { "type": "string" },
    "updatedAt": { "type": "string", "format": "date-time" },
    "products": {
      "type": "object",
      "additionalProperties": {
        "type": "object",
        "required": ["installedAt", "lastResult", "files"],
        "properties": {
          "version": { "type": "string" },
          "installedAt": { "type": "string", "format": "date-time" },
          "source": { "type": "string", "enum": ["local", "npm-pack", "git"] },
          "lastResult": { "type": "string", "enum": ["installed", "partial", "failed"] },
          "assets": { "type": "object", "additionalProperties": { "type": "integer", "minimum": 0 } },
          "files": {
            "type": "array",
            "items": {
              "oneOf": [
                {
                  "type": "object",
                  "required": ["kind", "path"],
                  "properties": {
                    "kind": { "type": "string", "enum": ["dir", "file"] },
                    "path": { "type": "string", "description": "configDir-relative when inside the config dir, else absolute (~/ shorthand allowed); forward slashes always" }
                  },
                  "additionalProperties": false
                },
                {
                  "type": "object",
                  "required": ["kind", "file", "pointer", "wroteHash"],
                  "properties": {
                    "kind": { "const": "json-key" },
                    "file": { "type": "string" },
                    "pointer": { "type": "string", "description": "RFC 6901 JSON Pointer" },
                    "wroteHash": { "type": "string", "pattern": "^sha256:[0-9a-f]{64}$" },
                    "prior": { "description": "value replaced under --force; null when the key was newly added" }
                  },
                  "additionalProperties": false
                },
                {
                  "type": "object",
                  "required": ["kind", "file", "event", "ownerMatch"],
                  "properties": {
                    "kind": { "const": "hooks-entry" },
                    "file": { "type": "string" },
                    "event": { "type": "string" },
                    "ownerMatch": {
                      "type": "object",
                      "required": ["commandContains"],
                      "properties": { "commandContains": { "type": "string" } },
                      "additionalProperties": false
                    }
                  },
                  "additionalProperties": false
                }
              ]
            }
          },
          "notes": { "type": "array", "items": { "type": "string" } }
        },
        "additionalProperties": false
      }
    }
  },
  "additionalProperties": false
}
```

(v1 markers — `{ installedAt, <cli>Home, products: [...] }` with no `markerVersion` — remain valid input to `status`/`uninstall` forever; they are not re-specified here because they are frozen as shipped.)

### B.3 Registry `mcp` block (per-product, optional)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://wicked.garden/schemas/registry-mcp-block.json",
  "title": "registry.json product mcp block",
  "type": "object",
  "description": "Optional per-product map of MCP server name to stdio launch spec. All registry consumers MUST tolerate its presence (and that of any other unknown field).",
  "minProperties": 1,
  "additionalProperties": {
    "type": "object",
    "required": ["command"],
    "properties": {
      "command": { "type": "string", "description": "bare executable name (PATH-resolved by the CLI host) or a path; leading ~ expanded at wire time" },
      "args": { "type": "array", "items": { "type": "string" }, "default": [] },
      "env": { "type": "object", "additionalProperties": { "type": "string" }, "description": "leading ~ in values expanded at wire time" }
    },
    "additionalProperties": false
  }
}
```

---

*Files this spec governs:* `src/install-codex.ts` (the **single normative v1 reference** — team-owned by the codex team; read it, don't edit it), `src/install-antigravity.ts` (team-owned, **NOT normative** — its `~/.gemini` home and internal choices belong to its team and are not specified here; you never need to read it), `src/install-claude.ts` (team-owned first v1.1 implementation — the normative v1.1 behavior lives in this doc + `schemas/`, not in that file), `registry.json` (gains the §4.1 `mcp` block on wicked-estate), `src/index.ts` (becomes §14 dispatcher), `src/installer.ts` + `src/detector.ts` (superseded semantics per J-6/J-18/§14), `package.json` (build chmod list), `INTERFACE.md` (this text), `schemas/*.schema.json` (Appendix B canonical copies).
