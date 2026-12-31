# From a package choice to a working service

The installer puts software on the computer that will run it and can
configure coding tools for the selected account. It does not run your jobs.
For one developer, the useful outcome might be an [indexed checkout](../README.md#check-a-result).
For a team it might be a job another person can review in Studio.

## Choose the computer

| What you want | What goes where |
|---|---|
| Use a command from a build | Install the tool on the build machine. Check the build account’s `PATH`. For a library, add the package to the application instead. See [integration examples](integrating-products.md). |
| Add skills to an existing coding tool | Run the [host setup](cli.md#choose-the-hosts) as the user of that tool. Confirm the selected profile and review the files to be installed. |
| Join an existing Crew service | Ask for the Studio address and your own Crew identity. Use a browser. Leave worker sign-ins, the cluster, repositories and delivery credentials on the service computer. |
| Run a service | Follow the [host walkthrough](INSTALL.md). Check helper eligibility separately from the installer’s readiness report. Keep the service’s original data when upgrading. |

## Read a plan

Run a preview before making changes. The outer `npx` command can still
download the installer. These examples name its version explicitly.
They do not pin every product the installer will acquire.

```sh
npx wicked-installer@0.12.0 install wicked-estate --dry-run
npx wicked-installer@0.12.0 install wicked-crew wicked-interactive --dry-run
```

For Estate, look for the CLI and its MCP server. For the second command,
look for Crew and Interactive plus **Estate, Garden and Vault**. If a
required item is missing, resolve that before installing. Use [the menu](../README.md#bundles)
for a bundle. The direct command accepts product IDs.

1. The [registry](../registry.json#L193) declares Crew’s requirements.
   Crew needs Garden and Estate. [Garden](../registry.json#L113) needs
   Vault. [Interactive](../registry.json#L163) can be installed separately.
   Recommended products do not automatically become requirements.
2. The [resolver](../src/resolver.ts#L13) visits required IDs and returns
   requested and added products separately. The [direct command](../src/index.ts#L991)
   rejects unknown or retired choices and checks the Garden pairing. It
   checks for stable Node.js 22.12 or later and prepares uv for Crew before
   installing. A preview can still show the plan on an older Node.js version.
3. [Acquisition](../src/installer.ts#L75) depends on the product. Global
   npm commands affect the selected machine. [Studio](../registry.json#L178)
   and [Core](../registry.json#L242) are manual entries that bring in Crew.
   Crew packages the Studio interface and uses the native Core binding.
   Selecting these entries does not start extra servers.
4. The [readiness check](../src/readiness.ts#L473) reports each capability.
   A missing need can leave one pending after installation. A probe that
   could not verify a need can leave it unchecked. Use the
   [result guide](cli.md#read-the-result) to choose the next step.

## Check versions before handing over

Installer, Crew, Studio, Core and Interactive have independent version
numbers. The walkthrough uses `@latest` for the installer. Its historical
test versions do not establish which packages that command will select.
Record the versions the service actually loads, including the native
binding and platform package. Check the [Crew startup range](https://github.com/mikeparcewski/wicked-crew#using-interactive)
for Interactive. Crew can use `npx` to obtain a compatible version even if a
different global copy is on `PATH`.

Check **Node.js 20 or newer** for this installer and **22.12 or newer**
for the Crew setup in this guide. The [host prerequisites](INSTALL.md#before-you-start)
also cover Python 3.10 through 3.15 for Garden, uv, Git and the local Kubernetes cluster.
The browser machine needs none of that to join an existing service.

## Sign in to the right thing

These directions describe the Crew versions with the current container
sign-in flow. If your installed version differs, check its own
[helper guide](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/seats.md)
and available options before sharing it.

- **Crew identity.** For a team, require sign-in on the service and give
  each person a separate identity. From another machine, use HTTPS with
  WebSocket forwarding or tunnel to loopback over SSH. Opening the listen
  address alone does not provide HTTPS. [Set up access](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/auth.md#give-a-teammate-access).
- **Helper account.** Claude Code and GitHub Copilot use temporary login
  containers by default. Codex, Pi and OpenCode use their CLI on the
  service host for login. Finish browser callbacks where they can reach
  that host. Pi sign-in normally requires a human administrator. Check the
  helper before starting a job. Two accounts for one program still count
  as one helper for independent review.
- **Delivery account.** Configure Git author information on the service
  host. For GitHub pull requests, check `gh` there. A Copilot sign-in
  and a GitHub delivery login are separate.
- **Personal tooling.** Configuring a Garden integration in your own
  editor or coding assistant is independent of joining the Studio service.

## Check persistence after a restart

Crew normally keeps its job database in `~/.wicked-crew/core.db`. A
custom local `--db` path also changes the default state directory.
`:memory:` loses the jobs when the process ends. A shared graph or
memory store does not copy jobs to another Crew. For an embedded Core
application, read the [separate storage rules](https://github.com/mikeparcewski/wicked-core/blob/main/docs/embedding-core.md#storage-and-shutdown).

Preserve the service account, state directory, checkouts and separately
configured stores. Finish active work before changing the service. Restart
with the same sign-in policy and state. Check your identity, a known job
ID, its repository and the helpers. If the job is missing, confirm the
running service and original database path before starting it again.

[Run a job and inspect its checks](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/running-jobs.md) · [Installer test scope](whats-tested.md)
