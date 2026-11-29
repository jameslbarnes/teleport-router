// Owner-side checks of a binding bundle from the sub-container host. These run
// on the grantor's machine before any grant. Pure functions, Node built-ins
// only; server/scripts/subhost-grant.mjs adds the network steps (fetching the
// bundle and checking the TDX signature with Phala's verifier).
//
// What passing means: a TDX quote from this CVM says the boot measurements are
// the approved OS, the measured compose file is the approved template (Router's
// image versions may vary, nothing else), and the report data commits to this
// public key, this container code, this app and the caller's fresh nonce.
import { createHash } from 'node:crypto';
import { bindingPreimage, canonicalJson, codeHash, reportDataFor, runBindingPreimage, runnersCodeHash, sha256Hex, validateSpec } from './host.mjs';

const lf = text => String(text).replace(/\r\n/g, '\n');

/** Offsets in a TDX v4 quote: 48-byte header, then the TD report body. */
export const QUOTE_FIELDS = Object.freeze({ mrtd: 184, mrConfigId: 232, rtmr0: 376, rtmr1: 424, rtmr2: 472, rtmr3: 520 });
const REPORT_DATA = 568;

export function parseQuote(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2) throw new Error('quote must be hex');
  const b = Buffer.from(hex, 'hex');
  if (b.length < REPORT_DATA + 64) throw new Error('quote is too short');
  const version = b.readUInt16LE(0);
  const teeType = b.readUInt32LE(4);
  if (version !== 4 || teeType !== 0x81) throw new Error(`not a TDX v4 quote (version ${version}, TEE type 0x${teeType.toString(16)})`);
  const out = { reportData: b.subarray(REPORT_DATA, REPORT_DATA + 64).toString('hex') };
  for (const [name, offset] of Object.entries(QUOTE_FIELDS)) out[name] = b.subarray(offset, offset + 48).toString('hex');
  return out;
}

/** dstack's event digest: SHA-384 of type (u32 LE) ":" event ":" payload bytes. */
export function eventDigest(e) {
  const type = Buffer.alloc(4);
  type.writeUInt32LE(e.event_type >>> 0);
  return createHash('sha384')
    .update(Buffer.concat([type, Buffer.from(':'), Buffer.from(String(e.event), 'utf8'), Buffer.from(':'), Buffer.from(String(e.event_payload), 'hex')]))
    .digest('hex');
}

/**
 * Replays one RTMR. With `fromContent`, each digest is computed from the event's
 * type, name and payload instead of read from the log: dstack's own GetQuote
 * returns RTMR3 events with empty digests (Phala's API fills them in), and
 * computing them is what binds the names and payloads we read to the quote.
 */
export function replayRtmr(events, imr, { fromContent = false } = {}) {
  let mr = Buffer.alloc(48);
  for (const e of events.filter(x => x.imr === imr)) {
    let d = Buffer.from(fromContent ? eventDigest(e) : e.digest, 'hex');
    if (d.length < 48) d = Buffer.concat([d, Buffer.alloc(48 - d.length)]);
    mr = createHash('sha384').update(Buffer.concat([mr, d])).digest();
  }
  return mr.toString('hex');
}

function onlyEvent(events, name) {
  const found = events.filter(e => e.imr === 3 && e.event === name);
  if (found.length !== 1) throw new Error(`expected one "${name}" event, found ${found.length}`);
  return String(found[0].event_payload).toLowerCase();
}

/** dstack's compose hash, as its SDK computes it (sorted-key JSON, unused runner fields dropped). */
export function dstackComposeHash(appCompose) {
  const obj = { ...appCompose };
  if (obj.runner === 'bash') delete obj.docker_compose_file;
  if (obj.runner === 'docker-compose') delete obj.bash_script;
  if ('pre_launch_script' in obj && !obj.pre_launch_script) delete obj.pre_launch_script;
  return sha256Hex(canonicalJson(obj));
}

/** Environment names that change how a shell or runtime starts. Never acceptable at boot. */
export const RISKY_ENV_NAMES = /^(BASH_ENV|ENV|BASHOPTS|SHELLOPTS|IFS|PS4|PROMPT_COMMAND|PATH|HOME|TMPDIR|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*|NODE_OPTIONS|NODE_PATH|PYTHON[A-Z0-9_]*|PERL[A-Z0-9_]*|RUBY[A-Z0-9_]*|DOCKER_[A-Z0-9_]*|COMPOSE_[A-Z0-9_]*|DSTACK_[A-Z0-9_]*|SUBHOST_[A-Z0-9_]*)$/;

/** The four values CI fills into the template on each deploy. Nothing else may differ. */
export const TEMPLATE_VARIABLES = Object.freeze({
  GIT_SHA: '[0-9a-f]{7,40}',
  IMAGE_DIGEST: 'sha256:[0-9a-f]{64}',
  AGENT_IMAGE_DIGEST: 'sha256:[0-9a-f]{64}',
  DISCORD_IMAGE_DIGEST: 'sha256:[0-9a-f]{64}',
});

/**
 * Checks that a deployed compose file is the template with only the variables
 * above filled in (the way CI's envsubst fills them), and returns their values.
 */
export function matchTemplate(template, deployed) {
  // Walks literal text and variable slots in turn. (A single regex built from the
  // template is too large for V8 once the template embeds the host program.)
  const text = lf(template);
  const out = lf(deployed);
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = m[1] || m[2];
    if (!(name in TEMPLATE_VARIABLES)) throw new Error(`the template uses an unexpected variable: ${name}`);
    parts.push(text.slice(last, m.index), { name });
    last = m.index + m[0].length;
  }
  parts.push(text.slice(last));
  const mismatch = () => new Error('the deployed compose file is not the approved template');
  const values = {};
  let pos = 0;
  for (const part of parts) {
    if (typeof part === 'string') {
      if (!out.startsWith(part, pos)) throw mismatch();
      pos += part.length;
      continue;
    }
    // Greedy, anchored at pos. The literal after each slot must follow at once;
    // nothing is accepted by backtracking into a value.
    const re = new RegExp(TEMPLATE_VARIABLES[part.name], 'y');
    re.lastIndex = pos;
    const m = re.exec(out);
    if (!m) throw mismatch();
    if (part.name in values && values[part.name] !== m[0]) throw mismatch();
    values[part.name] = m[0];
    pos += m[0].length;
  }
  if (pos !== out.length) throw mismatch();
  return values;
}

/**
 * The checks every bundle shares: the quote and its event log agree, the OS and the compose file
 * are approved, and so are the deploy manifest and the CVM. Throws on the first failure; returns the
 * facts it established, including the parsed quote.
 *   expected: { template, approved: { app_ids, manifests, pre_launch_script_sha256, os } }
 */
export function verifyQuoteAndCompose(bundle, expected) {
  if (!bundle || bundle.version !== 1) throw new Error('unsupported bundle version');

  // The quote and its event log agree.
  const quote = parseQuote(bundle.quote);
  const events = bundle.event_log;
  if (!Array.isArray(events)) throw new Error('the bundle has no event log');
  for (const e of events.filter(x => x.imr === 3)) {
    // A digest given in the log must agree with the content; an empty one is computed.
    if (e.digest && eventDigest(e) !== String(e.digest).toLowerCase()) throw new Error(`event "${e.event}" does not match its digest`);
  }
  if (replayRtmr(events, 3, { fromContent: true }) !== quote.rtmr3) throw new Error('RTMR3 in the quote does not match the event log');

  // The OS: boot measurements match an approved dstack image.
  const osImageHash = onlyEvent(events, 'os-image-hash');
  const os = (expected.approved.os || []).find(o => o.os_image_hash === osImageHash
    && o.mrtd === quote.mrtd && o.rtmr0 === quote.rtmr0 && o.rtmr1 === quote.rtmr1 && o.rtmr2 === quote.rtmr2);
  if (!os) throw new Error(`the OS measurements (image ${osImageHash}) are not an approved set`);

  // The compose file: measured, and the approved template apart from Router's image versions.
  const measuredCompose = onlyEvent(events, 'compose-hash');
  if (typeof bundle.app_compose !== 'string') throw new Error('the bundle has no app-compose file');
  const appCompose = JSON.parse(bundle.app_compose);
  if (sha256Hex(bundle.app_compose) !== measuredCompose && dstackComposeHash(appCompose) !== measuredCompose)
    throw new Error('the app-compose file is not the one measured at boot');
  const mrConfigCarriesCompose = quote.mrConfigId === `01${measuredCompose}${'0'.repeat(30)}`;
  if (!mrConfigCarriesCompose && !/^0+$/.test(quote.mrConfigId)) throw new Error('MRCONFIGID names a different compose hash');
  if (appCompose.runner !== 'docker-compose') throw new Error('the CVM does not run a compose file');
  const routerVersions = matchTemplate(expected.template, appCompose.docker_compose_file);
  const preLaunch = sha256Hex(appCompose.pre_launch_script || '');
  if (!(expected.approved.pre_launch_script_sha256 || []).includes(preLaunch)) throw new Error(`pre-launch script ${preLaunch} is not approved`);
  // Every other field of the deploy manifest must equal an approved set exactly,
  // including which secrets the operator may inject at boot: dstack hands them to
  // the root startup shell, so a name like BASH_ENV would let the operator run code.
  const manifest = { ...appCompose };
  delete manifest.docker_compose_file;
  delete manifest.pre_launch_script;
  for (const name of manifest.allowed_envs || []) {
    if (RISKY_ENV_NAMES.test(String(name))) throw new Error(`the deploy manifest lets the operator set ${name} at boot`);
  }
  // The order of secret names doesn't matter; the set does.
  const normal = m => canonicalJson({ ...m, ...(Array.isArray(m.allowed_envs) ? { allowed_envs: [...m.allowed_envs].sort() } : {}) });
  if (!(expected.approved.manifests || []).some(m => normal(m) === normal(manifest)))
    throw new Error('the deploy manifest (secret names, features, key settings) is not an approved one');

  const appId = onlyEvent(events, 'app-id');
  if (!(expected.approved.app_ids || []).includes(appId)) throw new Error(`app ${appId} is not the approved CVM`);
  return { appId, osImageHash, composeHash: measuredCompose, mrConfigCarriesCompose, preLaunch, routerVersions, quote };
}

/**
 * Checks a probe bundle against what the grantor approved. Throws on the first
 * failure; returns the facts it established.
 *   expected: { nonce, spec, template, approved: { app_ids, manifests, pre_launch_script_sha256, os } }
 */
export function verifyBundle(bundle, expected) {
  if (!bundle || bundle.version !== 1) throw new Error('unsupported bundle version');

  // The container: the spec it runs is the one approved, so its code hash is too.
  const spec = validateSpec(expected.spec);
  const hash = codeHash(spec);
  if (canonicalJson(validateSpec(bundle.spec)) !== canonicalJson(spec)) throw new Error('the container runs a different spec than the approved one');
  if (bundle.code_hash !== hash) throw new Error(`code hash ${bundle.code_hash} is not the approved ${hash}`);

  const facts = verifyQuoteAndCompose(bundle, expected);

  // The binding: this key, this code, this app, this nonce.
  const publicKey = bundle.container?.public_key;
  const preimage = bindingPreimage({ appId: facts.appId, name: spec.name, codeHash: hash, publicKey, nonce: expected.nonce });
  if (bundle.preimage !== preimage) throw new Error('the binding text is not what this check expects');
  if (reportDataFor(preimage) !== facts.quote.reportData) throw new Error('the quote does not carry this binding');

  return { ...facts, codeHash: hash, publicKey, runtime: bundle.runtime };
}

/**
 * Checks a trace run's bundle (docs/attested-trace-apps.md): the shared checks, the runner and
 * sandbox specs this checkout approves, and a binding to this run, this run's key and this nonce.
 * Returns the report data the quote carries. The caller still has Phala's verifier check the
 * quote's signature and that it carries this report data, then calls checkRunBundle
 * (server/src/trace-run.ts) with it and with the runner identity returned here.
 *   expected: { nonce, runHash, publicKey, runnerSpec, sandboxSpec, template, approved }
 */
export function verifyRunBundle(bundle, expected) {
  if (!bundle || bundle.version !== 1) throw new Error('unsupported bundle version');
  const runner = validateSpec(expected.runnerSpec), sandbox = validateSpec(expected.sandboxSpec);
  if (canonicalJson(validateSpec(bundle.runner_spec)) !== canonicalJson(runner) || canonicalJson(validateSpec(bundle.sandbox_spec)) !== canonicalJson(sandbox))
    throw new Error('the runner or sandbox runs a different spec than the approved one');
  const hash = runnersCodeHash(runner, sandbox);
  if (bundle.code_hash !== hash) throw new Error(`runner code hash ${bundle.code_hash} is not the approved ${hash}`);

  const facts = verifyQuoteAndCompose(bundle, expected);

  const preimage = runBindingPreimage({ appId: facts.appId, name: runner.name, codeHash: hash, runHash: expected.runHash, publicKey: expected.publicKey, nonce: expected.nonce });
  if (bundle.preimage !== preimage) throw new Error('the run binding is not what this check expects');
  if (reportDataFor(preimage) !== facts.quote.reportData) throw new Error('the quote does not carry this run binding');
  return { ...facts, codeHash: hash, reportData: facts.quote.reportData, runner: { appId: facts.appId, name: runner.name, codeHash: hash } };
}

/** The one spec a compose template hands the host under `variable`, as deterministic JSON. */
function templateSpec(template, variable) {
  const found = [...lf(template).matchAll(new RegExp(`^ *- ${variable}=([A-Za-z0-9+/=]+)$`, 'gm'))];
  if (found.length !== 1) throw new Error(`the compose template does not hand the host exactly one ${variable}`);
  return canonicalJson(validateSpec(JSON.parse(Buffer.from(found[0][1], 'base64').toString('utf8'))));
}

/**
 * verifyRunBundle against the pins this tool was built with: the current runner and sandbox, or the
 * one pair the enclave is about to move to (subhost/README.md, "Moving the runner to a newer image").
 * A pair is a runner, a sandbox and the compose template that names exactly those two. The bundle is
 * checked in full against one whole pair, never a part of each: a next runner with the current
 * sandbox, or next specs under the current compose file, is refused. Every other check is
 * verifyRunBundle's, unchanged. Returns its facts plus `pins`: 'current' or 'next'.
 *   expected: { nonce, runHash, publicKey, approved }
 *   pins: { current: { runnerSpec, sandboxSpec, template }, next?: the same, or null }
 */
export function verifyAcceptedRunBundle(bundle, expected, pins) {
  const accepted = [['current', pins.current], ...(pins.next ? [['next', pins.next]] : [])].map(([label, pair]) => {
    const runner = canonicalJson(validateSpec(pair.runnerSpec)), sandbox = canonicalJson(validateSpec(pair.sandboxSpec));
    // The template is what ties a pair to the measured compose file, so it must carry this pair itself.
    if (templateSpec(pair.template, 'SUBHOST_RUNNER_SPEC') !== runner || templateSpec(pair.template, 'SUBHOST_SANDBOX_SPEC') !== sandbox)
      throw new Error(`this tool's ${label} compose template does not name its ${label} runner and sandbox`);
    return { label, runner, sandbox, pair };
  });
  // What the bundle says it runs only chooses which pair to check it against. Anything that is not
  // exactly the next pair is checked against the current one, and fails there as it always has.
  const claimed = name => { try { return canonicalJson(validateSpec(bundle[name])); } catch { return null; } };
  const runner = claimed('runner_spec'), sandbox = claimed('sandbox_spec');
  const { label, pair } = accepted.find(a => a.runner === runner && a.sandbox === sandbox) || accepted[0];
  return { ...verifyRunBundle(bundle, { ...expected, runnerSpec: pair.runnerSpec, sandboxSpec: pair.sandboxSpec, template: pair.template }), pins: label };
}
