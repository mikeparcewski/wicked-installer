# wicked-installer

[![npm version](https://img.shields.io/npm/v/wicked-installer)](https://www.npmjs.com/package/wicked-installer)
[![license](https://img.shields.io/npm/l/wicked-installer)](#license)

**Start with the part of your workflow you want to change.**

Which checkout function sends the receipt? Install Estate and trace the call.
Want a coding assistant to follow your review process? Add Garden to the tools
you already use. To let a team assign work and inspect the result together,
install Crew on one host and open Studio in a browser.

[Install Crew](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/INSTALL.md) · [Read an install plan](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/architecture.md) · [Use individual components](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/integrating-products.md) · [CLI and host setup](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/cli.md) · [What’s tested](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/whats-tested.md)

These links open the repository guides. If your installer version differs,
check its `--version` output and the matching source before following the examples.

## Quick start

Use Node.js 20 or newer with npm and `npx` for the installer itself. Check each
product’s requirements too. For Crew use Node.js 22.12 or newer and follow the
[host setup guide](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/INSTALL.md) before installing. If your team already runs
Crew, ask for the Studio address and your own sign-in. A browser is enough.

List the products, then preview just the code indexer.

```sh
npx wicked-installer list
npx wicked-installer install wicked-estate --dry-run
```

Read the planned commands and destination. A dry run skips product installation.
The outer `npx` command may fetch the installer itself. For a real install, run
the command without `--dry-run`. On macOS or Linux, use the directory shown in
the result. The prebuilt tools normally go in `~/.local/bin`.

```sh
npx wicked-installer install wicked-estate
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
wicked-estate --version
```

### Check a result

Try a tiny example in a fresh temporary directory. These commands create a
Rust source file and an index. They don’t compile or run the example.

```sh
(
  set -e
  example="$(mktemp -d)"
  cd "$example"
  printf 'Example directory: %s\n' "$example"
  mkdir src
  printf '%s\n' 'fn checkout() { finish(); }' 'fn finish() { send_receipt(); }' 'fn send_receipt() {}' > src/a.rs
  wicked-estate index . --db graph.db
  wicked-estate path checkout send_receipt --db graph.db
)
```

Look for two steps, `checkout` to `finish` and `finish` to `send_receipt`.
The example leaves the file and `graph.db` in the printed directory.
[Connect the index to an existing build or editor](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/integrating-products.md#estate).

## Bundles

Run `npx wicked-installer`. Select **Choose a bundle** or **Custom selection**,
review the dependencies and confirm the coding tools to configure. Detected
tools start selected. A bundle is a choice in this menu. The direct `install`
command takes product IDs.

| Menu choice | Products including required dependencies |
|---|---|
| Quick Start | Crew, Bus, Estate, Garden and Vault |
| Garden Bundle | Garden, Vault and Bus |
| Knowledge Stack | Estate and Bus |
| Creative Suite | Interactive, Crew, Estate, Garden and Vault |
| Full Stack | Bus, Estate, Garden, Vault, Interactive and Crew |

Studio is the team workspace. Crew runs jobs and checks the result.
Interactive creates, edits and exports deliverables. Garden provides skills
and tools. Estate maps code and supports memory. To use all five together,
choose **Creative Suite** or **Full Stack** and follow the
[host setup](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/INSTALL.md). Crew includes Studio and uses Core internally.

For a local trial start `wicked-crew serve` on the prepared computer and
open [Studio](http://127.0.0.1:7701) there. A normal local start leaves
sign-in off. For a team, require [individual accounts](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/auth.md)
and connect over HTTPS or an SSH tunnel to loopback. Before inviting
others, check [who signs in and where work stays](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/architecture.md#sign-in-to-the-right-thing).

## Products

| Product | What the installer supplies | How to use it |
|---|---|---|
| [Estate](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/integrating-products.md#estate) | `wicked-estate` and `wicked-estate-mcp` executables | Index and query a repository or connect a compatible MCP client. |
| [Bus](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/integrating-products.md#bus) | Global `wicked-bus` command and host skills where supported | Pass local events between existing tools. |
| [Garden](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/integrating-products.md#garden) | Host plugin or skills and the required `wicked-vault` backend | Reuse skills in coding tools without running Crew. |
| [Interactive](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/integrating-products.md#interactive) | Global `wicked-interactive` command | Work with versioned documents or use its library in your application. |
| [Crew and Studio](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/integrating-products.md#crew-and-studio) | `wicked-crew`, its requirements and bundled browser interface | Run jobs through Studio or the service API. |
| [Core](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/integrating-products.md#core) | The platform binding pinned by Crew | Use Crew’s engine or add the binding to a separate Node.js project. |

For library imports, add the package to your project’s own dependencies.
The installer sets up tools on the host. It leaves your application’s
`package.json` and lockfile for you to manage.

<details>
<summary>Reading older product descriptions</summary>

Use these labels to match older catalog output to the products above. Actual
coverage, controls and versions depend on what is installed.

| Registry entry | Status | How to interpret the wording |
|---|---|---|
| [wicked-estate](https://github.com/mikeparcewski/wicked-estate) | stable | Treat “114 languages” and “33 MCP tools” as older catalog descriptions. Check your file type and the tools your server offers. For a structure-only review, share table and column definitions, never their rows. |
| [wicked-studio](https://github.com/mikeparcewski/wicked-studio) | active | The ADE (agentic development environment) is the browser interface. “Apps over your databases”, “Ask a question of your data” and “Knowledge map” depend on the service, sources and permissions. |
| [wicked-crew](https://github.com/mikeparcewski/wicked-crew) | active | “by default a different agent reviews the work” describes a review policy. Check the job’s actual reviewers. “your databases only through one read-only gate” describes helper queries. Review app writes and MCP tools separately. |
| [wicked-core](https://github.com/mikeparcewski/wicked-core) | active | The older `core-ts >= 0.15.25` reference is historical. Check your local binding with `wicked-crew --version`. |

</details>

## Supported CLIs

The picker has integrations for Claude Code, Codex, OpenCode, Pi and
Antigravity. A host integration and a signed-in Crew helper serve different
purposes. For Studio, check **Governance → Helpers** on the running service.

The direct Garden command targets Claude Code. The direct Bus command tries
to add skills to every supported host it detects. To choose hosts individually,
[use the picker](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/cli.md#choose-the-hosts).

## CLI

Use `npx wicked-installer status` to inspect delivery and readiness. Its exit
code includes a Garden check. If you installed only Estate, confirm Estate
with the example above even if `status` reports that Garden is absent.

See the [command guide](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/cli.md) for prerequisites, updates, removal, MCP
servers and skill packs. [INTERFACE.md](https://github.com/mikeparcewski/wicked-installer/blob/main/INTERFACE.md) is the contract for
authors of host integration scripts.

## License

MIT
