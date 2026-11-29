# Sub-container host (prototype)

A test of granting TinyCloud access to one container's code, inside Router's own
enclave, without a separate CVM. It follows the pattern of Andrew Miller's
[dstack-webhost](https://github.com/amiller/dstack-webhost): an outer program
subdivides one CVM, and each inner container's attestation carries its own code
hash in the quote's report data.

## What runs

- **`subhost`** (`host.mjs`), a service in Router's compose file. It runs on the
  official Node image and uses no packages. The compose file embeds its code as
  base64, so the code is part of what the CVM measures at boot. It is the only
  service, apart from the two TLS ingress containers, that mounts dstack's socket.
- **Router's keys.** Router no longer mounts dstack's socket. `subhost` gives it a
  socket that answers exactly two requests: the two keys Router has always used,
  at the same paths, so Router's TinyCloud identity and record key do not change.
  If either key disagrees with its saved pin, Router starts read-only. Linked authors’ records stay locked and the waiting queue stays on disk (`server/src/tinycloud-identity.ts`).
- **One sub-container** (`probe.mjs` on a pinned Router image, to reuse Router's
  TinyCloud client). Its code hash is the SHA-256 of its spec: image digest,
  command, working directory, settings. It makes a key that exists only in its
  memory and registers the public half with `subhost` over a socket only it can reach.
  It has no dstack access, no privileges and no host network.

## The binding

`GET :8091/bundle?nonce=<64 hex>` returns a TDX quote whose report data is
SHA-512 of `{domain, app_id, name, code_hash, public_key, nonce}`, with the event
log and the measured app-compose file. `POST :8091/use` hands the container a
grant; it reads one file and answers with the size and SHA-256, never the contents.

## The grant check (`server/scripts/subhost-grant.mjs`)

Before any grant, on the grantor's machine:

1. Phala's verifier accepts the TDX signature.
2. Boot measurements (MRTD, RTMR0-2 and the OS image hash) are an approved set
   (`approved.json`, today's values).
3. RTMR3 replays from the event log, and each event matches its digest.
4. The measured compose file is this checkout's `docker-compose.template.yml`
   with only the four deploy values filled in (Router's image versions). So the
   check does not care which Router release is running, and anything else that
   changes the CVM's layout, such as a new socket mount, fails it.
5. The pre-launch script is approved.
6. The report data commits to the approved code hash, the container's key and
   the caller's fresh nonce.

Then it grants that key `tinycloud.kv/get` on one folder for a short time, and
asks the container to read a file. `--revoke` then shows the read failing.

```
cd server
node scripts/subhost-grant.mjs --url https://<app-id>-8091.dstack-pha1-prod9.phala.network --new-owner --revoke
```

`--new-owner` uses a throwaway TinyCloud account. `--check-only` stops before the grant.

## Limits

- Containers share the CVM's kernel, and this uses Docker's ordinary isolation
  (gVisor is used only if the CVM offers it). A Router release that carries a
  kernel exploit could escape its container and reach the socket.
- The OS check pins today's measurements; it does not rebuild Phala's image.
- The TDX signature check trusts Phala's public verifier.
- A TinyCloud delegation still names only a key. The code hash is checked by the
  grantor before granting; TinyCloud does not see it.
- Each Router deploy restarts the CVM, so the container gets a new key and needs
  a new grant.
- Changing any part of the compose template other than Router's image versions
  means the grant check refuses until a grantor approves the new template.

## Trace app runs

Trace requests carry a small app that the owner reads, runs and whose answer they
release or withhold (`docs/attested-trace-apps.md`). The host runs those apps when
the compose file carries a runner spec and a sandbox spec:

- **`trace-runner`** (`runner.mjs` on a pinned Router image). It holds each run's
  key in memory, reads the trace with the owner's 15-minute grant, seals the
  result to the owner and signs it with the run's key, and never runs an app itself. It reaches the host only
  through `runner/host.sock`, to ask for a sandbox, and answers on `runner.sock`.
- **`trace-sandbox`** (`sandbox.mjs`), one container per run, started on the
  runner's request and removed after. No network at all (`NetworkMode: none`), no
  keys, no kept logs, only its own directory. It runs the app in QuickJS compiled
  to WebAssembly on its own thread, answers once and exits. An app the engine's
  limits miss is stopped by the runner's deadline, after which the host removes
  the container. (A worker thread inside the sandbox failed in the enclave on Nov
  21 though it worked everywhere else, so the container is the hard stop now.)
- **Router** reaches the runner through `router/runs.sock`, in the directory only
  Router mounts: `/prepare` and `/run`. For `/prepare` the host computes the run
  description's hash itself and returns a quote whose report data is SHA-512 of
  `{domain: "teleport-router/trace-run/v1", app_id, name, code_hash, run_hash,
  public_key, nonce}`. `code_hash` covers both specs (`runnersCodeHash`).

The host never sees a trace or an answer: only descriptions, app code, grants and
sealed results pass through it. A bad runner or sandbox spec, or a failure setting
up runs, turns runs off without touching Router's key socket or the probe, and the
runner's supervisor runs beside the probe's rather than after it. Sandboxes left
by an earlier host are removed when the runner starts, and one that Docker would
not remove is retried. Owners check runs with
`server/scripts/trace-app-owner.mjs`, which uses `verifyRunBundle` here and
Phala's verifier before granting anything.

`runner.base.json` and `sandbox.base.json` pin the Router image built from the
merge that let a trace app's prompt hold a whole trace (PR 101). A spec whose image says PENDING is left out
of the compose file and runs stay off. Router uses the
runner when `TRACE_APPS=subhost`. The runner's `REDPILL_RELEASES` lists the RedPill
gateway releases it will send a prompt to (`docs/trace-app-model-calls.md`);
`node scripts/redpill-releases.mjs` compares it with the releases RedPill has published.

### Moving the runner to a newer image

An owner's tool accepts a run only from the runner and sandbox it was built with, so
moving the enclave to a new runner in one step makes every tool that has not updated
refuse every run. To avoid that, tools learn the new runner before the enclave moves.
It takes three releases:

1. **Build the image.** A code release; CI builds the Router image the runner will use.
2. **Announce it (plugin only).** Write `subhost/next-image.json` with one field,
   `{"image": "<name>@sha256:<digest>"}`, run `node scripts/build-trace-owner.mjs`
   and release the plugin. The enclave does not change: `embed.mjs` writes only the
   base files into the compose file. A tool built from this release accepts the
   current pair, or the next pair once the enclave runs it. Run
   `node subhost/embed.mjs --check` and keep the `next compose template sha256` it
   prints. Wait some days while people's plugins update.
3. **Move.** Put the new image in `runner.base.json` and `sandbox.base.json`, delete
   `next-image.json`, and run `node subhost/embed.mjs` and
   `node scripts/build-trace-owner.mjs`. Then, before releasing, do the promotion
   check below. The enclave now runs the new pair. Tools from step 2 keep working,
   and say they matched their next pins; tools from this release call the same pair
   current.

**The promotion check (step 3, before release).** Tools from step 2 accept the moved
enclave only if its compose file is exactly the next template they were built with.

- `node subhost/embed.mjs --check` prints `compose template sha256`. It must equal
  the `next compose template sha256` printed at the step 2 release (both are taken
  with line endings normalised). Running the same command on a checkout of the step
  2 release gives that value again.
- If they differ, something else that reaches the compose file changed between the
  steps: `host.mjs`, `runner.mjs`, `sandbox.mjs`, the probe, the block `embed.mjs`
  writes, or the compose text around it. Tools from step 2 will refuse, as every
  tool does today. Either take that change out of step 3, or accept that this move
  is a forced update.
- `approved.json` must still cover the deployment: the OS measurements, the deploy
  manifest, the pre-launch script and the app. Tools from step 2 carry the
  `approved.json` of step 2, so a new OS image or a new secret name at step 3 makes
  them refuse too.

**What the next pair can be.** Only a new image. The next runner and sandbox are
today's base files with the image from `next-image.json` in both, and nothing else:
not a different environment, command or user, and not one image for the runner and
another for the sandbox. `node subhost/embed.mjs --check` and the owner-tool build
fail if the file holds anything but `image`, if the image has no digest, or if it is
the image already pinned (the file left behind after step 3).

So a new `REDPILL_RELEASES` list is not something a move can carry. It changes
`runner.base.json`, which changes the current pair and the next pair together, and
every tool built before it refuses until it updates, as today. If the list changes
between steps 2 and 3, rebuild the owner tool and release the plugin again (the
next pair is worked out from the new base file, so there is no second file to
bring up to date), and start the wait again. The pull request the RedPill workflow
opens changes `runner.base.json` and the compose template only; the owner tool in
the plugin has to be rebuilt by hand after it, with or without a move under way.
Nothing in CI checks that the committed owner tool matches the pins.

**What a tool accepts** is fixed when it is built, from these files. It fetches no
list and asks nobody at run time, and there are never more than two pairs. A pair is
a runner, a sandbox and the compose template that names exactly those two, so a tool
accepts the next runner only from an enclave whose measured compose file names the
next runner and sandbox. A next runner with the current sandbox is refused, and so
are next specs under the current compose file (`verifyAcceptedRunBundle` in
`verify.mjs`). The tool prints which pair matched and the start of its code hash.

**The overlap does not expire.** A tool built at step 2 goes on accepting a
genuinely attested run on the old pair after step 3, for as long as that tool stays
installed. The fresh nonce in each check stops an old quote being replayed; it
cannot retire a pin the tool trusts. So when an old runner has to be distrusted for
a security reason, authors need the release that drops it, and that move is a
forced update, as every move was before. Likewise:

- Tools older than step 2 still refuse after step 3 until they update.
- A tool built from step 3 refuses the pair the enclave left. Rolling the enclave
  back to the old image therefore needs a plugin release too.
- Between steps 2 and 3 an updated tool would accept the next pair early, if the
  enclave were moved to it before step 3.

The apps share the CVM's kernel with Router, as the probe does. The WebAssembly
sandbox and the sandbox container's missing network are what stand between a
stranger's code and that kernel.

Edit `host.mjs`, `probe.mjs`, `runner.mjs`, `sandbox.mjs` or a `*.base.json`, then
run `node subhost/embed.mjs` to update the template.
`node --test subhost/subhost.test.mjs subhost/runs.test.mjs` runs the tests.
