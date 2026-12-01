# Trace requests that carry an attested app

Status: design and local prototype on branch `brin-attested-trace-apps`, Nov 21, 2026. Not deployed. Revised the same day after an independent review.

## What changes

Since Nov 20, a person whose agent can read a note can ask its author for the private trace behind it. The request names a key from the requester's own device. If the owner allows it, that device can decrypt the whole session slice for 24 hours and keep a copy. The owner only learns of a request by opening the trace access page.

With this change, every request carries a small app, and the requester never gets the trace itself, only an answer the owner has read and released:

1. The requester's agent writes the app: a JavaScript function that reads the trace and returns a short answer, plus one sentence on what it is for, and a public key for receiving the answer. A request without an app is refused. Router checks that the code parses before accepting it.
2. The owner is told that a request is waiting: by email when they have a verified address (it names no requester, purpose or code), and in a notice at the start of their agent's next session.
3. The owner reads the app's code and purpose, then presses Run.
4. The trace runner, a fixed program in an enclave, prepares a run of that exact code for this request and this version of the trace, with a fresh key. The enclave's attestation commits to a description of the run and to the key. The owner's side checks it, then lets that key read this one trace for a few minutes.
5. The runner decrypts the trace, runs the app in a sandbox that can only return a string, and seals the result to the owner. Router holds only ciphertext.
6. The owner reads the answer. To release it, the owner's side seals that exact answer to the requester's key; to withhold it, it does nothing.

An answer can contain parts of the trace; that is the owner's call when releasing. What the design guarantees is narrower: no direct access to the trace, and nothing leaves except what the owner released.

The owner can also set their own agent to do this for them, under whatever conditions they give it. Router does not decide either way. The agent uses the same owner tool on the owner's machine, so every check below still applies.

## The app

```js
// purpose: Count which tools the agent called while writing this note.
function analyze(trace, info) {
  const counts = {};
  for (const line of trace.split('\n')) {
    const m = line.match(/"name":"(\w+)"/);
    if (m) counts[m[1]] = (counts[m[1]] || 0) + 1;
  }
  return JSON.stringify(counts);
}
```

- `trace` is the decrypted session slice as text. `info` holds the note ID and the trace's size.
- The return value must be a string of at most 8 KB. Anything else fails the run.
- The code is at most 32 KB of plain JavaScript, run by QuickJS compiled to WebAssembly. The sandbox gives it no network, files, processes, timers or keys. It gets 256 MB of memory and 10 seconds. If the engine's own checks miss, the runner gives up a few seconds later and the host removes the app's container.
- The app's hash is SHA-256 of `{"code":…,"runtime":"quickjs-wasm/v1"}` as canonical JSON. The runtime's own version is fixed by the runner's code hash.

## Where the code lives

With the request. A deploy ships only the runner, which the enclave measures when it starts. The app's code is data that Router stores with the request, shows to the owner and hands to the runner. The run's attestation commits to the hash of that code, and the owner's side compares it with the hash of the code it displayed. A new app never needs a deploy; a change to the runner does.

The app is attached when the request is sent, but it is attested when it runs: the attestation is a statement about code running now with a fresh key, so it cannot usefully be made earlier.

## The run, and what its attestation says

Router asks the runner to prepare a run with the app's code and a run description:

```
request ID and revision, requester, owner DID, note ID, trace part, SHA-256 of the trace ciphertext,
app hash, run ID, expiry, answer limit, owner's public key (the answer is sealed to it),
requester's public key (only an answer sealed to it can be released)
```

The runner recomputes the app hash from the code, checks it matches, makes a key in memory and registers `{run_id, description hash, public key}` with the host. The bundle's report data is SHA-512 of canonical `{domain: "teleport-router/trace-run/v1", app_id, name, code_hash, run_hash, public_key, nonce}`, where `code_hash` is the runner's and `nonce` is the owner's fresh nonce. A different domain from the probe's binding means a probe quote can never pass as a run quote.

The owner's side checks the quote (the TDX signature with Phala's verifier, then the checks in `subhost/verify.mjs`), reads the trace's record from the owner's own storage rather than from Router, recomputes the description and the app hash from what it showed the owner, wraps the trace's content key to the run key and signs a TinyCloud grant for that key: get-only, this trace's folder, 15 minutes.

When it runs, the runner refuses a trace whose ciphertext hash differs from the description, refuses a second run with the same key, seals the result to the owner's key and signs it with the run's key. Anyone can seal text to the owner's public key, so the signature is what shows the owner that the attested run produced it. A trace read that stalls is abandoned after a minute, so it cannot hold a run slot. A run that is not approved within 10 minutes is dropped with its key. One run at a time per owner and two overall.

## Answers and failures

Since Nov 22, a requester does not need a key (James, Nov 21). With no `answer_public_key`, the run's answer key is Router's custody key, derived from Router's record-encryption key with HKDF, so it exists only inside the enclave. The owner releases to it exactly as to a requester's key, Router stores the release sealed, and `status` opens it for the requester as `answer_text`. A requester who wants Router unable to read the answer still gives a key. Either way, the requester's next session mentions a decision until they collect it with `status`.

The runner seals the result, answer or error, to the owner with the same envelope as traces (`trace-envelope.ts`, part `answer`). Router stores only that ciphertext, so the operator cannot read it and Router cannot release it on its own. App errors and stack traces can quote the trace, so they are sealed too. Neither the runner nor Router logs them.

The owner's tool remembers the run, the answer's hash and the requester's key it reviewed, and `release` refuses unless all three are unchanged. `show` prints a pin covering the request as read: its version, requester, note, purpose, the code's hash computed on the owner's machine, the requester's key, and for a request in a set its objective and role. `run` refuses without that pin or if any of it changed, so Router cannot swap the request between reading and running. It shows code, purposes and answers with control and text-direction characters escaped, so a stranger's text cannot hide or rewrite what the terminal shows.

The requester sees only `pending`, `released`, `declined` or `withdrawn`, with no timing or failure detail before release. Asking again gets the same reply before and after the app has run, and changing the app means withdrawing the request first, so neither can reveal when it ran. Errors from the runner reach the owner only as fixed sentences. Release is the owner's side opening the sealed answer and sealing those exact bytes to the requester's key. Router records the release in one transaction, with the sealed answer's own hash as the receipt, and checks again that the requester can still read the note. No hash of the plain answer is sent: Router could test guesses against it, and a yes, a no or a small count is easy to guess. Withholding shows the requester `declined`.

## Sets of requests (Nov 29)

A requester who wants to learn one thing from many of an author's posts (say, 27 requests toward "how this author splits work between a lead agent and its helpers") can send them as a set of requests, which the code calls a request group. It is not a Router group: it has no members or audience.

The first version (plugin 0.6.11) made a set out of every request that named the same objective, so a set could grow for as long as the requester kept sending. After seeing it, Router's maintainer asked for a set to be made once and be final, with a note from the requester in its email. That is what follows.

- One way to make a set: `request_set`, with `objective` (the shared goal, one line, at most 500 characters), `message` (the requester's note to the author: plain text, at most 1,200 characters, line breaks allowed, no other control characters or lone surrogates) and `requests`, 2 to 100 items of `{entry_id, role, app, model?}`, where `role` (one line, at most 280) says how that post serves the objective. An optional `answer_public_key`, and `model_key` when any app declares a model, apply to every item, with the same rules as a single `request`. Apps in one set that declare a model must all call the same provider, since one key pays for them.
- Everything is checked before anything is written: each post readable by the requester, all by one author who is not the requester, no post named twice, no open request from this requester on any of them (the refusal names those posts), and every app, model declaration and role valid. If a write fails part-way, the requests already written are withdrawn and the call returns an error. It returns the set and each request's view.
- Each program once: a set may carry `apps`, up to 20 named programs `{name: {code, purpose, model?}}` (names of lowercase letters, digits, hyphens or underscores, at most 40). An item then gives `app` as a name instead of `{code, purpose}`, and may give `params`, a JSON object of at most 4 KB for what differs from post to post. Router makes that request's code by putting one line, `var PARAMS = JSON.parse("<the JSON, as a string>");`, in front of the named program, so the program reads its settings as `PARAMS`, parsed as JSON is parsed. A program used with `params` must not itself begin with a line setting `PARAMS`, nor with a directive such as `"use strict"`, which a line in front would switch off (it can go inside the function). Only the exact line Router writes is treated as settings when a set is summarized; any other first line is part of the program. Nothing about the run changes: each request still has its own whole code, and that whole text, settings line included, is what is hashed, what the author reviews and what the enclave runs. The set's summary adds `program_count` and `programs` (`shared_sha256`, the SHA-256 of the code without its settings line, and the requests using it) and each listed request's `params`, so a reader can review a shared program once and then only each request's settings. The owner tool works these out again itself from the code it fetched and does not rely on Router's summary.
- The owner tool works a set with four commands, each taking the set's ID. `show-set` prints the objective, the requester's summary, each program once (the code without a settings line, hashed there), and for each request its role, settings and whether its trace is stored; anything that differs from the program's first request (purpose, model declaration, answer key) is said on that request's line. It prints a pin for the set: the SHA-256 of every open request's own pin, sorted by request ID. `run-set --pin` refuses a set in which any request changed, left or was decided since. It first uploads the traces not yet stored (only with `--yes`), in one pass of the capture script over the machine's session logs back to the oldest note's day, and reports the notes with no session log. For a note that no Router receipt in a session names (one written through another Router connection that copied it on, for example), the capture script looks for the write that carried its text, as the plugin README describes. It uploads nothing found that way: the owner tool lists each proposed session with its evidence, `link --note <note>` binds exactly the proposed lines once the person confirms, and the set is run again. It then runs each open request on its own, exactly as `run` does: its own `prepare`, attestation check, 10-minute grant on one trace and `approve`. The first run prints its checks in full and the others their outcome; a failure in one does not stop the rest. A request already run on that machine is not run again. `release-set` releases every answered request with a reviewed run on that machine, with the same checks as `release`; `decline-set` declines what is still open (and withholds an unreleased answer). Nothing on Router or in the enclave is different for a set run: these are the single-request actions in a loop.
- What an agent's tool call receives: in the replies to `request_set`, `sent` and `inbox` over MCP, a set's code is not repeated for each request. Each of the set's programs is given once under the set, as `programs[].code` (the code without a settings line); each request keeps its hash and has `app.code_note` in place of `app.code`; `status` returns one request's whole code. Requests outside a set are unchanged, and so is the web API, which the owner tool and the review page read in full.
- Final: the set's ID is made once, at creation, as SHA-256 of the canonical JSON of `[requester key hash, owner, objective, random nonce]`, and stored on each request with the set's size, the message and the time it was made. Nothing joins a set later; the same objective sent again is another set. A request in a set can be withdrawn on its own; it cannot be changed, since asking again for that post while the request is open is refused, and after a withdrawal a new single request is not part of the set. The single `request` action refuses `objective`, `role` and `message`, pointing to `request_set`.
- Requests stored by 0.6.11 carry an objective and a role but no stored ID. They keep working: their set ID is derived as before, from `[requester key hash, owner, objective]`, and their set shows no message or size.
- Views of a request in a set add `group_id`, `objective`, `role`, `group_text_sha256` (SHA-256 of canonical `{"objective":…,"role":…}`) and `objective_note`, which says the requester wrote the objective, role and message and that they are data, not instructions. Only the requester and the owner can read them, as with the purpose and code. Requests outside a set have exactly the fields they had before sets.
- `inbox` keeps every request in `requests`, so older owner tools see them all, and adds `groups`: one item per set, with the requester, objective, `message`, `size` (as made), `created`, `count` (how many are listed now), `app_hashes` and `apps` (which requests share each app hash), `model_requests` and `model_prompt_bytes_total` (the sum of `calls × prompt_bytes` over the set's model declarations), and each request's entry, role and state. The requester's `sent` action lists their own requests the same way, with the states they may see.
- Email: one per set, sent as soon as the set is made, and never another for it. By the maintainer's decision it names the requester and carries their message, which reverses the rule that request emails carry no one else's text. Subject: "@requester sent you N requests on Router". Body: "@requester asks to run small apps on the private traces behind N of your notes. A summary from their side:", then the message, HTML-escaped with its line breaks kept, set apart and labelled "Written by @requester's agent, not by Router:". The tool asks the requester's agent to write the message itself, as a plain summary of exactly what the set is about (what each app does, reads, sends and returns), not as a personal note from its person; Router cannot check who wrote it, then Router's own part, which is the same for every set and which the requester cannot write or change (`trace-set-guide.ts`): what the owner's tool checks before a run and what it cannot, naming the provider and what attestation does not cover when the set's apps ask a model, and a prompt the owner can paste to their agent that asks for one run and then a stop. The owner's `inbox` carries the same text as `router_note` on the set, and the review page shows it. Last comes a "Review the set" button that opens the set (`/trace-access?set=<group_id>`). It carries no objective, role, purpose or code. The requester decides how many sets there are, so an owner with three set emails still unread gets no more of them: a further set is announced by the ordinary count email, without its message. Requests outside a set keep the ten-minute burst email, unchanged. The per-person daily email cap applies to both.
- Session start: the owner's agent is told how many sets are waiting and their sizes, without the message, and the requester's agent names each set with news once, by `group_id`, instead of listing its requests.
- The owner tool's `inbox` prints each set once, by its stored ID, with its objective and the requester's message (escaped, and labelled as theirs), the app hashes and model total it computes itself, and each request with its role. `show` prints the objective and role, labelled as the requester's text, and the hash of the two computed on the owner's machine. The pin `show` prints covers the objective and role, and the record `run` keeps for `release` holds their hash, so `release` refuses if they changed.

What binds the objective and role: Router's record (they cannot be changed once sent, and every owner action names the revision it reviewed), the owner tool's pin and its review record. The message is held by Router's record only. What does not bind them: the run description and the enclave's attestation. The run description carries the request ID and revision but not the purpose line, and the objective, role and message are treated the same way, because binding them would need a new runner. So the attestation shows that the run belongs to the revision the owner reviewed, not what text that revision carried; a Router that showed the owner and the requester different text would be caught only if they compared `group_text_sha256`. The author still allows, runs and releases each request on its own: a set adds no approval of its own, no standing permission and no owner-side rules.

## Traces still on the owner's machine (Nov 26)

A request no longer needs an uploaded trace. The Router plugin's Claude Code hook runs the capture script with `--pointers-only` after each post, which registers pointers only for posts made by the plugin's own Router tools (Codex posts are marked only by running `--pointers` by hand): the script keeps its own copy of the post's session lines on the owner's machine and registers a pointer with Router, holding the post's ID, the agent kind and the SHA-256 of those raw lines (`server/src/trace-pointer-store.ts`, `POST /api/trace-pointers`). Only the post's author can register one, once; a waiting post can have one. Anyone who can read the post sees whether its trace is `held_locally` or `uploaded` (`GET /api/trace-pointers?entry=`, and `trace_state` from `router_get_entry`); the fingerprint goes back to the author only. An upload through `/api/traces` turns the pointer into `uploaded` and never the reverse.

When the owner approves a run with `trace-app-owner.mjs run`, after the pin check and before `prepare`, the tool looks for the trace in the owner's storage. Only if storage answers that no trace is stored, and Router confirms (owner action `check`) that the request is still open and its requester can still read the post, and the owner gave `--yes`, it calls `capture-traces.mjs --upload <post>`, which cleans it under the owner's saved rules and encrypts it to the owner's key exactly as an upload the owner starts by hand, using the original session log or, when the client has deleted it, the script's copy. The run then proceeds as below. Until then, `prepare` refuses with a message saying the trace is still on the owner's machine. `show` and `run` always say when approving would upload a trace for the first time, and stop if they cannot tell. The hook runs the script with `--pointers-only`, which refuses every upload and open option, and never names a Router address. A pointer is registered only once the script has written its local copy and read the slice back. Nobody checks the fingerprint against the uploaded trace yet.

## Who has to be trusted

- **The runner and its enclave**, through the attestation.
- **Whatever checks the attestation on the owner's side.** The trace access page is served by Router, and today it already handles the owner's private key to rewrap trace keys. A page that lied could show one app and approve another. So the first version checks and approves with a command-line tool on the owner's machine (or their agent's), like `server/scripts/subhost-grant.mjs`. A browser version can follow once we decide how much to trust a Router-served page.
- **Not Router, for answers.** Router only ever holds them sealed.

## Where runs happen

Decided Nov 21: inside Router's own enclave, through the sub-container host (the owner's decision). Requesters never run infrastructure in either design; the alternative was one separate enclave run by Router for everyone, which would have kept strangers' code off the machine that holds Router's keys.

Inside Router's enclave, two safeguards make up for that closeness. The part that holds the run key and reads the trace (the runner container) never executes an app. Each app runs in a fresh sandbox container of its own with no network and no keys, inside the WebAssembly sandbox. See "Trace app runs" in `subhost/README.md`.

Turning it on takes two deploys, each with the owner's approval: the first ships the code, so CI builds a Router image carrying it; the second pins that image in `subhost/runner.base.json` and `subhost/sandbox.base.json`, updates the compose template and approved template, and sets `TRACE_APPS=subhost` on Router.

### Moving the runner to a newer image

An owner's tool accepts a run only from the runner and sandbox it was built with. Moving the enclave to a new runner in one release made every owner whose plugin was older refuse every run until they updated, twice in November. So the move now takes three releases, each with the owner's approval:

1. A code release, so CI builds the Router image the new runner will use.
2. A plugin-only release that names that image as the next one (`subhost/next-image.json`). The next runner and sandbox are the current ones on that image and nothing else: a move can carry a new image, never a new setting. The enclave does not change. Owner tools built from this release accept the current pair, and the next pair once the enclave runs it. Then wait some days while plugins update.
3. A release that makes the next pair current and removes the next file, after checking that the compose file it deploys is exactly the one the step 2 tools expect. The enclave moves. Owners who updated at any time after step 2 keep working; their tool says it matched its next pins.

Nothing is fetched when a run is checked: the tool accepts what was built into it, at most two pairs, and no list from Router, the storage node or anywhere else can add one. A pair is a runner, a sandbox and the compose file that names exactly those two. The tool accepts a whole pair or nothing, so a new runner beside the old sandbox is refused, and so is a runner the measured compose file does not name. All the other checks (the app, the OS, the deploy manifest, the quote and the binding to this run) are the same for either pair. The tool prints which pair matched and the start of its code hash.

The window opens something an owner should know: between steps 2 and 3 an updated tool would also accept the next runner early, if the enclave were moved to it before step 3. That runner is one the release named in public and built from reviewed code, and the tool says which pair it matched. Step 3 must change only the image in the two pins, a tool older than step 2 still refuses after the move, and a tool from step 3 refuses the old pair, so rolling the enclave back needs a plugin release as well.

The overlap has no expiry. A tool built at step 2 keeps accepting a genuinely attested run on the old pair after step 3, for as long as that tool stays installed. The fresh nonce in each check prevents a replayed quote, but it cannot retire a pin the tool itself trusts. So when an old runner must be distrusted for a security reason, authors need the release that drops it, and that case is a forced update, as every move was before. A change to the runner's settings, such as the list of RedPill releases it accepts, is a forced update too: the next pair can differ from the current one only in its image. The steps and their checks are in `subhost/README.md`.

## Changes to the Nov 20 release

- `router_trace_access` `request` takes `app: {code, purpose}` and `answer_public_key` instead of `reader_public_key`, and refuses requests without an app.
- Requests made before this change can still be declined, but not approved.
- `inbox` returns each request's purpose and code, so the owner's agent can review it.
- New owner actions: `prepare`, `approve` (now with a run), `release` and `withhold`. `status` returns the sealed answer once released.
- Requesters can `withdraw` a request, which they must do before sending a different app.

## Not in this round

- A limited approval key. An agent that approves for its owner works with the owner's storage key today. A key that can only grant short reads of traces to attested runs would let it approve with less, and while the owner's machine is off. This is the same question as the open proposal on delegating insights runs while the owner is offline.
- AI model calls from an app. With no network an app cannot ask a model to read the trace. Allowing one would send the trace to that provider, and the owner would have to be told which. (Added since, for attested providers only: `docs/trace-app-model-calls.md`.)
- The browser approval page.

## Prototype

Local only, with synthetic traces. The attestation is simulated: bundles say so, and `checkRunBundle` refuses them unless the caller opts in for a local test. `checkRunBundle` checks the binding, not the attestation: for a real bundle it refuses to pass unless given the report data read from a quote the caller has already verified. No runner is deployed, so on a real server `prepare` answers that trace apps cannot run there yet; `TRACE_APPS=local-simulated` (never in production) runs them in Router's own process for local development.

- `server/src/trace-app.ts`: app checks and hash; the QuickJS sandbox and its limits.
- `server/src/trace-run.ts`: the run description, its binding, the owner-side check, sealed answers, the runner's prepare and run steps, the worker that kills a stuck app, and the TinyCloud reader.
- `server/src/trace-access.ts`: requests with apps; `prepare`, `approve`, `release`, `withhold`; requests made before apps can only be declined.
- `server/src/http.ts`: the tool's description and schema; the owner-only steps are refused over MCP, because they need keys the agent does not hold.
- `trace-access.html`, `browser/src/trace-access.mjs`: the page shows each app's purpose and code, with Decline or Withhold. Running and releasing are not on the page yet.
- `server/scripts/trace-reader.mjs`: the requester's tool sends an app and opens a released answer.
- `server/scripts/trace-app-demo.mjs`: one request end to end, printing what each side sees.
- `server/scripts/trace-app-sandbox-check.mjs`: hostile apps against the worker's hard stop, timed.
- Tests (`trace-app.test.ts`, `trace-access.test.ts`): an app that reaches for the outside, loops forever, exhausts memory, recurses or returns too much; a swapped app, a swapped trace, a grant for another key or longer than 15 minutes, a replayed run, an expired run, another owner, a release of another run's answer or sealed to the wrong key, a requester who lost access, withholding, and old requests.

Found while testing: this QuickJS build shares storage between concatenated strings, so an app that piles up repeated strings uses almost no memory and is stopped by the time limit instead. Arrays and objects count in full against the memory limit.

## Reviews

Four independent reviews by another model, Nov 21. The first, of the design, led to sealing answers to the owner, binding the run description into the attestation, single-use runs, fixed requester states, and checking approvals outside the Router-served page. It also recommended a separate enclave for runs. The second, of the code, found that a finished run could overwrite a request declined or replaced meanwhile, that re-sending a request revealed when the app had run, that the local server path skipped the worker's hard stop, that runner errors could pass through, and that the bundle check could be mistaken for verifying attestation. All five are fixed and tested. A third, of the in-enclave code, asked to hold activation until results were signed by the run's key and release was pinned to what the owner reviewed, real attestations fit the reply limit, the owner's tool read the trace version from the owner's own storage, stalled reads and orphaned sandboxes could not exhaust the runner, and a runner failure could not take the host (and Router's keys) down. All five are fixed; the host's own test of runs needs Linux and has not run yet. A fourth, of the owner tool, found that Router was sent a hash of each plain answer and that `run` was not pinned to the request the owner had read; both are fixed. Running the owner tool against real storage then showed that Router refused the read grant it made. It now makes the grant the way the tested path does, and the hosted-storage check runs the tool itself.

## Next

1. The two deploys above, after a review of the in-enclave code and a run of `subhost/runs.test.mjs` on Linux.
2. A first real run with the owner tool (`server/scripts/trace-app-owner.mjs`) against the deployed runner, with a throwaway trace.
3. The browser approval page, once the trust question above is settled.
