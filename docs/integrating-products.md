# Use individual products in your own build

[Start here](../README.md) · [Installer commands](cli.md) · [Coverage and limits](whats-tested.md)

Suppose your service already has a checkout pipeline. You can check a call path
before a change, post a local event after the tests and prepare a reviewable
document. Each step can run independently. Add Crew if you want agents to share
the work and a person to review it in Studio.

Choose how your existing tool will call each part. A shell script needs a
command on its own `PATH`. An editor can launch an MCP server. A Node.js
application needs its own project dependency. A client for a running Crew
needs a service address and the right access.

Use a macOS or Linux shell with Node.js 20 or newer for the JavaScript
examples. Crew needs Node.js 22.12 or newer. Use a throwaway project for the
examples that change a dependency file. In an existing application, review the
package and platform requirements, commit the approved lockfile and use your
normal build process. A global installer command doesn’t pin a library for your
application.

## Estate

**From a build script.** Use `npx wicked-installer install wicked-estate` to get
the indexer and MCP server. Check both commands on the build account’s path.
Start with the [receipt example](../README.md#check-a-result). In a checkout
you control, put your graph in a separate directory and query a pair of
symbols you know are connected.

```sh
(
  set -e
  output="$(mktemp -d)"
  printf 'Graph directory: %s\n' "$output"
  wicked-estate index . --db "$output/graph.db"
  wicked-estate path checkout send_receipt --db "$output/graph.db" --json
)
```

Replace the two names with symbols in that checkout. Look at the endpoints,
intermediate calls and confidence. Rebuild the index when the checkout changes.
When `found` is false, check `unresolved` for a missing endpoint. A null
value means both symbols resolved. Check `depth_bounded` and `node_bounded`
before treating an empty result as a build failure.

**From an editor.** Configure a compatible MCP client to launch
`wicked-estate-mcp` with `--db`, the absolute path to that graph, and
`--readonly` for a first query. An existing local memory store can still accept
a pending proposal. Use the same graph for the first
client query and compare it to your command-line result. The
[installer’s MCP command](cli.md#configure-an-mcp-server) can register a
server for supported hosts. Installing the two binaries by itself leaves
the client configuration to you. If you selected a coding tool in the picker,
inspect its MCP settings first. Its host script may have registered a server.

In Codex, keep the plugin’s Estate launcher if present. A direct
`wicked-estate` MCP entry takes precedence over the launcher and bypasses
the launcher’s run-specific read-only and graph checks.

## Bus

Use `npx wicked-installer install wicked-bus` for the command-line tool.
This also tries to add Bus skills to detected, supported coding tools.
For the Node.js API, run `npm install --save-exact wicked-bus` in your
project and import the functions you need. Its postinstall script can
create the local data directory when npm runs lifecycle scripts. The public
entry point includes `emit`, `register`, `poll` and `ack`.

To test a local event without mixing it into your normal store, use a fresh
directory. The environment change here lasts only inside the parentheses.

```sh
(
  set -e
  data="$(mktemp -d)"
  export WICKED_BUS_DATA_DIR="$data"
  printf 'Bus directory: %s\n' "$data"
  wicked-bus init
  wicked-bus emit --type wicked.checkout.tests.finished --domain checkout --payload '{"passed":true}'
  wicked-bus status
)
```

Expect an event ID and a status record with `total_events` equal to 1.
The temporary directory retains the database. In your own workflow, let the
publisher and reader use the same store. Check delivery at the reader and
acknowledge the event after the work succeeds. A successful emit alone tells
you the event was recorded.

To read the event from a build step, save this as `reader.mjs` in the project
that has the Bus dependency. This example reads only the checkout test events.

```js
import { openDb, loadConfig, register, poll, ack } from 'wicked-bus'

if (!process.env.WICKED_BUS_DATA_DIR) throw new Error('Set the example Bus directory')
const db = openDb(loadConfig())
try {
  const { cursor_id } = register(db, {
    plugin: 'checkout-review', role: 'subscriber',
    filter: 'wicked.checkout.tests.*', cursor_init: 'oldest'
  })
  for (const event of poll(db, cursor_id)) {
    console.log(event.event_id)
    ack(db, cursor_id, event.event_id)
  }
} finally {
  db.close()
}
```

Run `WICKED_BUS_DATA_DIR="/path/printed/above" node reader.mjs` with the
actual directory. Compare the printed ID with the ID from `emit`. Each run
of this sample registers a new reader and starts at the oldest event. In a
long-running build, keep the cursor ID and reuse it across polls. Replace
`console.log` with the work you need. Handle repeat delivery if a job stops
before acknowledgment.

## Garden

Use the [host picker](cli.md#choose-the-hosts) for a coding assistant.
For example, choose Garden for a Codex review workflow. Verify the plugin
on that host before depending on a review skill. The installer also brings
in `wicked-vault`, Garden’s evidence backend. Add Estate for work that needs
a searchable graph. Garden can work in the host without a Crew service.

For a script that uses Garden’s launcher, check the runtime on the account
that will execute the script.

```sh
npx wicked-garden doctor
```

Inspect the reported source, root and Python runtime. This checks the launcher.
Confirm host integration separately with `npx wicked-installer status`.
For your own skills, use a [Garden skill pack](cli.md#add-a-skill-pack).
If your application requires a particular launcher version, add
`wicked-garden` to that project and call its local executable from the build.

For example, if your team maintains a pack in `./receipt-review`, check it
before adding it to any coding tool. Put Python 3.10 through 3.15 on `PATH` as
`python3` or `python` for this command.

```sh
npx wicked-garden pack check ./receipt-review --json
```

Require a successful exit and `ok` set to true. Read `warnings` even on
success. A check can run independently of the install and registration steps.

## Interactive

Use `npx wicked-installer install wicked-interactive` for the command-line
tool. Its artifact commands include `create`, `validate`, `adopt` and `publish`.
The command also supports a document service. The installer doesn’t start that
service or configure a publishing destination. Interactive is the editorial
engine. It can work independently through its library or commands.
Editing from Studio uses Crew’s connection to Interactive. Check
[the compatible version](https://github.com/mikeparcewski/wicked-crew#using-interactive)
on the service host.

For a Node.js application that wants to attach stable review IDs to HTML,
run `npm install --save-exact wicked-interactive` in a test project. Save the
following as `receipt.mjs`.

```js
import { instrument, collectWids } from 'wicked-interactive'
import assert from 'node:assert/strict'

const { html } = instrument('<h1>Checkout</h1><p>One receipt per order.</p>')
const ids = collectWids(html)
assert.deepEqual(ids, ['slide-0-heading-1', 'slide-0-paragraph-1'])
console.log(ids)
```

Run `node receipt.mjs`. The assertion checks the order and identity of the
two reviewable blocks. This uses the library directly. For a full document
workflow with helpers and a browser editor, choose **Creative Suite** in the
installer and use Crew.

## Crew and Studio

Install Crew on the computer that will run the jobs. Follow the
[host guide](INSTALL.md) to prepare the cluster, sign in to agent tools and
check readiness. For a trial on the service computer, once
`wicked-crew serve` reports `WICKED_CREW_READY`, open
the port it lists. At the default port on an ordinary single-user service,
your client can make this local check.

```sh
curl -fsS http://127.0.0.1:7701/api/v1/health
```

Expect a JSON response with `status` set to `ok` and a version. Then check
the [Studio home page](http://127.0.0.1:7701/) separately. An API response
doesn’t establish that a helper is signed in or the cluster can start a job.

For an existing application, use the service’s `/api/v1` routes and `/ws`
for live updates. A status panel can read `GET /api/v1/runs` and select
`session.id` from each entry in `runs`. Check which jobs the account can see.

When the service requires sign-in, anonymous health and job requests return
401. Give a read-only client its own observer identity. Use an HTTPS
endpoint or a loopback address forwarded through an SSH tunnel. Use the service’s
configured authentication method and check `GET /api/v1/whoami` for
`authMode` and `actor.trust` before relying on the result. An operator can
start work. See [Crew access](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/auth.md).

For a custom site, Studio packages a built `dist/` directory. Serve the UI,
API and WebSockets at the same origin over HTTPS. Coordinate the UI and
service versions. See [Studio development and packaging](https://github.com/mikeparcewski/wicked-studio#for-developers).

Choosing `wicked-studio` in the registry brings in Crew and displays a manual
step. You can use Crew’s service directly from a client. You still need a
compatible Crew to use Studio’s job controls.

## Core

Crew pins `wicked-core-ts` and gets the native engine from the corresponding
platform package. Native packages cover macOS and glibc Linux on x64 and
arm64, plus Windows x64. Native Windows cannot host container workers or
governed repository checks. On Linux, install `bubblewrap` for the default
host checks. Under WSL2, put the checkout inside the Linux distribution.
Selecting `wicked-core` in the installer resolves Crew and
prints instructions. There’s no separate Core service to start. For Crew, preserve its
[local job history and related files](architecture.md#check-persistence-after-a-restart)
across upgrades. When embedding Core directly, choose your application’s
own [store and shutdown strategy](https://github.com/mikeparcewski/wicked-core/blob/main/docs/embedding-core.md#storage-and-shutdown).

For a Node.js application embedding the engine, add `wicked-core-ts` to
the application and preserve its matching native optional dependency. Check
the supported CPU and OS combinations in the
[binding manifest](https://github.com/mikeparcewski/wicked-core/blob/main/crates/wicked-core-ts/package.json).
In a disposable project, check that the binding loads. The command below
selects an available package and saves its exact version. If you are matching
an existing service, select its declared binding version explicitly.

```sh
npm install --save-exact wicked-core-ts
node -e "const { Core } = require('wicked-core-ts'); console.log(typeof Core.spawnStub)"
```

Expect `function`. This checks module loading only. For an in-process trial
with a temporary database and a stub worker, see the
[Core smoke example](https://github.com/mikeparcewski/wicked-core/blob/main/crates/wicked-core-ts/smoke.mjs).
A real worker needs its own runtime, permissions and lifecycle management.
