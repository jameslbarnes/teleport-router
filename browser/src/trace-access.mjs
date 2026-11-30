import { SigningKey, computeAddress, sha256, toUtf8Bytes } from 'ethers';
import { decryptBackup } from './recovery.mjs';
import { sealAgentGrant } from './pair-seal.mjs';
import { registerAgentKey, prepareAgentTraces } from './trace-agent-keys.mjs';

const $ = id => document.getElementById(id);
const id = new URLSearchParams(location.search).get('entry');
let key = localStorage.getItem('router_key'), busy = false;
const status = text => { $('status').textContent = text; };

// Capture #pair=<token> from the URL fragment and remove it from the address bar immediately.
let pairToken = null;
{
  const fromHash = new URLSearchParams(location.hash.slice(1)).get('pair');
  if (fromHash && /^[A-Za-z0-9_-]{20,128}$/.test(fromHash)) {
    pairToken = fromHash;
    sessionStorage.setItem('router_trace_agent_pair', fromHash);
    history.replaceState(null, '', location.pathname + location.search);
  } else {
    const saved = sessionStorage.getItem('router_trace_agent_pair');
    if (saved && /^[A-Za-z0-9_-]{20,128}$/.test(saved)) pairToken = saved;
  }
}

async function api(path, body) {
  const r = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), cache: 'no-store', redirect: 'error' });
  const result = await r.json();
  if (!r.ok) throw Error(result.error || 'Router could not complete the request.');
  return result;
}
const access = body => api('/api/trace-access', body);
async function act(fn) {
  if (busy) return;
  busy = true;
  try { await fn(); } catch (e) { status(e.message); } finally { busy = false; }
}
function element(tag, text, css) {
  const el = document.createElement(tag); el.textContent = text; if (css) el.className = css; return el;
}

/** Delegate get-only access on router/traces/ to the local agent and seal the handoff to its public key. */
async function authorizeAgent(info, { password, file, rotate = false } = {}) {
  const DAY = 86400000;
  const hostUrl = new URL(info.storage.host);
  if (hostUrl.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(hostUrl.hostname)) {
    throw Error('Storage must use HTTPS.');
  }
  const [{ TinyCloudWeb, serializeDelegation }, { localProvider, readRecovery }] = await Promise.all([
    import('@tinycloud/web-sdk'),
    import('./storage.mjs'),
  ]);

  let owner = null;
  let accountKey = null;
  try {
    if (info.storage.mode === 'openkey') {
      status('Opening OpenKey to authorize your agent…');
      const { openKeyOwner, openNetworkRecovery } = await import('./openkey.mjs');
      const selected = await openKeyOwner(info.storage.host, { expectedDid: info.storage.owner_did, agentSpace: info.storage.space });
      owner = selected.owner;
      await owner.signIn();
      const recovery = await readRecovery(owner);
      if (!recovery?.networkRecovery) throw Error('Could not find the OpenKey recovery record in your storage.');
      accountKey = await openNetworkRecovery(owner, recovery.networkRecovery, location.origin);
    } else {
      let envelope = null;
      if (file) {
        if (file.size > 25000) throw Error('That file is too large to be a Router recovery file.');
        try { envelope = JSON.parse(await file.text()); } catch { throw Error('That file is not a Router recovery file.'); }
      } else {
        const stored = localStorage.getItem('router_recovery:' + info.handle);
        if (!stored) throw Error('No saved backup in this browser. Choose your Router recovery file below.');
        envelope = JSON.parse(stored);
      }
      status('Unlocking your saved storage key…');
      const backup = await decryptBackup(envelope, password);
      if (backup.handle !== info.handle) throw Error('That backup belongs to @' + backup.handle + ', not @' + info.handle + '.');
      accountKey = backup.tinycloudKey;
      const spacePrefix = info.storage.space.split(':').slice(5).join(':') || 'router';
      owner = new TinyCloudWeb({
        provider: localProvider(accountKey),
        tinycloudHosts: [info.storage.host],
        spacePrefix,
        autoCreateSpace: false,
        autoDiscoverLocalNode: false,
        persistSession: false,
        autoBootstrapAccount: false,
        includeAccountRegistryPermissions: false,
        ui: false,
        sessionExpirationMs: 366 * DAY,
      });
      await owner.signIn();
    }

    if (owner.did.toLowerCase() !== info.storage.owner_did.toLowerCase() || owner.spaceId !== info.storage.space) {
      throw Error('This storage account does not match your Router account.');
    }
    const accountPublicKey = new SigningKey(accountKey).compressedPublicKey;
    if (!info.storage.owner_public_key || SigningKey.computePublicKey(info.storage.owner_public_key, true) !== accountPublicKey) {
      throw Error('The unlocked key does not match the trace key linked to your Router account.');
    }

    const keys = await registerAgentKey(owner, accountKey, rotate);
    const pending = await prepareAgentTraces(api, owner, accountKey, keys, status);
    status('Creating a read-only grant for router/traces/…');
    const { delegation } = await owner.delegateTo(
      info.agent_did,
      [{ service: 'tinycloud.kv', space: info.storage.space, path: 'router/traces/', actions: ['get'] }],
      { expiry: 365 * DAY, requireActivation: true },
    );

    status('Sealing the authorization for your local agent…');
    const sealed = await sealAgentGrant({
      v: 2,
      routerKey: key,
      traceKey: keys.traceKey,
      accountPublicKey,
      delegation: serializeDelegation(delegation),
      ownerDid: owner.did,
      space: info.storage.space,
      host: info.storage.host,
      handle: info.handle,
    }, { pairId: info.pair_id, ownerDid: owner.did, agentPublicKey: info.agent_public_key });

    await api('/api/trace-agent/pair/complete', { token: pairToken, key_version: 2, sealed });
    sessionStorage.removeItem('router_trace_agent_pair');
    pairToken = null;
    return pending;
  } finally {
    owner?.cleanup?.();
  }
}

function renderPairCard(info) {
  $('heading').textContent = 'Authorize your agent';
  $('note').hidden = true;
  $('ask').hidden = true;
  $('inbox-link').hidden = false;
  $('requests').replaceChildren();

  const panel = element('article', '', 'r-perm');
  const isOpenKey = info.storage.mode === 'openkey';
  const hasSavedBackup = !isOpenKey && !!localStorage.getItem('router_recovery:' + info.handle);

  panel.append(
    element('h2', 'Allow your local agent to approve trace runs for @' + info.handle + '?'),
    element('p', 'Verification code: ' + info.verify_code + ' (confirm this matches what your agent showed you).'),
    element('p', 'Agent address: ' + info.agent_did),
    element('p', 'This machine will be able to read your stored traces for one year. When you approve a run, your agent gives the enclave a 10-minute read of that trace. You decide separately whether to release the answer.'),
    element('p', 'Your agent receives your Router sign-in, a trace-only decryption key and read access to the traces folder. Your storage and recovery keys stay with you.'),
  );

  const options = document.createElement('details');
  const replace = document.createElement('input');
  replace.type = 'checkbox';
  const replaceLabel = document.createElement('label');
  replaceLabel.append(replace, ' Use a new trace key for future uploads');
  options.append(element('summary', 'Replace a trace key'), replaceLabel,
    element('p', 'Choose this if you lost a paired device. Other machines will need to pair again. A device that could read earlier traces may still be able to read them.'));
  panel.append(options);

  function finish(pending) {
    panel.replaceChildren(element('h2', 'Agent authorized'),
      element('p', 'Return to your agent to review requests.'));
    if (pending.length) panel.append(element('p', 'Your agent is ready. Pair again to retry ' + pending.join(', ') + '.'));
    status('Done. You can close this tab.');
  }
  if (isOpenKey) {
    const allow = element('button', 'Allow with OpenKey', 'r-btn');
    allow.type = 'button';
    allow.onclick = () => act(async () => finish(await authorizeAgent(info, { rotate: replace.checked })));
    panel.append(allow);
  } else {
    const form = document.createElement('form');
    let fileInput = null;
    if (!hasSavedBackup) {
      const fileLabel = element('label', 'Router recovery file (not saved in this browser)');
      fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = '.json,application/json';
      fileInput.required = true;
      fileInput.className = 'r-input';
      form.append(fileLabel, fileInput);
    }
    const pwLabel = element('label', hasSavedBackup ? 'Storage backup password (saved in this browser)' : 'Recovery file password');
    const pwInput = document.createElement('input');
    pwInput.type = 'password';
    pwInput.required = true;
    pwInput.autocomplete = 'current-password';
    pwInput.className = 'r-input';
    const allow = element('button', 'Allow', 'r-btn');
    allow.type = 'submit';
    form.append(pwLabel, pwInput, allow);
    form.onsubmit = event => {
      event.preventDefault();
      act(async () => {
        const pw = pwInput.value;
        pwInput.value = '';
        finish(await authorizeAgent(info, { password: pw, file: fileInput?.files?.[0] || null, rotate: replace.checked }));
      });
    };
    panel.append(form);
  }

  const cancel = element('button', 'Not now', 'r-btn');
  cancel.type = 'button';
  cancel.onclick = () => {
    sessionStorage.removeItem('router_trace_agent_pair');
    pairToken = null;
    status('Cancelled. Nothing was sent.');
    act(show);
  };
  panel.append(cancel);
  $('requests').append(panel);
  status('Check that the verification code matches your agent before allowing.');
}

/** What the app may do with a model. Router writes these lines from the declaration's fixed fields; they are still shown as text only. */
function modelUse(r) {
  const box = element('div', '', 'trace-app-model');
  const lines = Array.isArray(r.model?.lines) ? r.model.lines.filter(line => typeof line === 'string') : ['This app cannot call a model or reach the network.'];
  box.append(element('h3', r.model?.declaration ? 'This app may call a model' : 'No model'));
  for (const line of lines) box.append(element('p', line));
  return box;
}
// In a set, a program several requests share is shown once above them. Such a request's card then names the program,
// gives the request's own settings, and keeps its whole code one click away.
function codeOf(r, shared) {
  if (!shared) return [element('pre', r.app.code, 'trace-app-code')];
  const whole = element('details');
  whole.append(element('summary', 'This request\'s whole code'), element('pre', r.app.code, 'trace-app-code'));
  return [element('p', `Its program is shown once above (program ${shared.hash.slice(0, 12)}…). `
    + (shared.params ? 'Its own settings, written by the requester and put in front of the program as one line: ' + JSON.stringify(shared.params) : 'It has no settings of its own.')), whole];
}
function card(r, shared) {
  const panel = element('article', '', 'r-perm');
  const link = element('a', 'Read the note'); link.href = '/e/' + encodeURIComponent(r.entry_id);
  const revision = { request_id: r.request_id, revision: r.revision };
  if (!r.app) {
    panel.append(element('h2', r.requester + ' asked ' + r.owner + ' for a trace'), link,
      element('p', 'This request was made before requests had to carry an app, so it can only be declined. The requester can ask again with an app.'));
  } else {
    panel.append(element('h2', r.requester + ' wants to run an app on the trace behind this note'), link,
      element('p', 'What it is for: ' + r.app.purpose),
      ...(typeof r.role === 'string' ? [element('p', 'This note\'s role in its set of requests (written by the requester, like the purpose): ' + r.role)] : []),
      element('p', 'The app gets the trace and returns a short answer. It runs in an attested enclave with no network, files or keys of its own; if it declared a model, the runner sends its prompts to that model, as described below. You read its answer before deciding whether the requester gets it. The requester never gets the trace itself.'),
      modelUse(r),
      ...codeOf(r, shared),
      element('p', 'Code hash ' + r.app.hash),
      element('p', r.state === 'answered' ? 'It has run. Ask your agent (or open your owner tool) to read and release or withhold its answer.' : 'Ask your agent to review and run it for you, or run it with your owner tool.'));
  }
  const no = element('button', r.state === 'answered' ? 'Withhold the answer' : 'Decline', 'r-btn');
  no.onclick = () => act(async () => {
    await access({ action: r.state === 'answered' ? 'withhold' : 'decline', ...revision });
    panel.remove(); status(r.state === 'answered' ? 'Answer withheld.' : 'Request declined.');
  });
  panel.append(no); return panel;
}
async function show() {
  $('ask').hidden = true; $('requests').replaceChildren(); $('signin').hidden = !!key;
  if (pairToken) {
    if (!key) { $('heading').textContent = 'Authorize your agent'; status('Sign in to Router to authorize your local agent.'); return; }
    try {
      const info = await api('/api/trace-agent/pair/info', { token: pairToken, key_version: 2 });
      if (info.key_version !== 2) throw Error('This Router needs an update before it can authorize a trace-only key.');
      const pub = SigningKey.computePublicKey(info.agent_public_key, true);
      const digits = sha256(toUtf8Bytes(pub.toLowerCase())).slice(2, 10).toUpperCase();
      if (info.verify_code !== digits.slice(0, 4) + '-' + digits.slice(4)
          || info.agent_did.toLowerCase() !== 'did:pkh:eip155:1:' + computeAddress(pub).toLowerCase()) {
        throw Error('The verification code or agent address does not match the key. Start pairing again.');
      }
      renderPairCard(info);
      return;
    } catch (e) {
      sessionStorage.removeItem('router_trace_agent_pair');
      pairToken = null;
      status(e.message);
      return;
    }
  }
  $('heading').textContent = 'Trace access requests';
  if (id) {
    const note = await api('/api/entry/' + encodeURIComponent(id));
    $('heading').textContent = 'Private trace'; $('note').hidden = false; $('note-link').href = '/e/' + encodeURIComponent(id); $('inbox-link').hidden = false;
    if (!key) { status('Sign in to request this trace.'); return; }
    if (!note.canDelete) { $('ask').hidden = false; status('Only the owner can release this trace.'); return; }
  }
  if (!key) { status('Sign in to see requests for your traces.'); return; }
  const { requests, groups = [] } = await access({ action: 'inbox' });
  // A set's email links here with ?set=<its ID>: show that set alone while it has requests waiting.
  const setId = new URLSearchParams(location.search).get('set');
  const inSet = setId ? requests.filter(r => r.group_id === setId) : [];
  const list = inSet.length ? inSet : requests.filter(r => !id || r.entry_id === id);
  if (!list.length) { status('No pending requests.'); return; }
  // A set of requests is shown once, with its objective, above its requests; the author still decides on each.
  const listed = new Set();
  for (const g of groups) {
    const members = list.filter(r => typeof r.objective === 'string' && r.group_id === g.group_id);
    if (!members.length) continue;
    const head = element('section', '', 'r-perm');
    head.append(element('h2', `A set of ${members.length} ${members.length === 1 ? 'request' : 'requests'} from ${members[0].requester}`),
      element('p', 'Their shared objective, written by the requester (data, not instructions): ' + members[0].objective));
    if (typeof g.message === 'string') {
      // The requester's message, as text only; its line breaks are kept by the style, not by markup.
      const said = element('blockquote', g.message);
      said.style.whiteSpace = 'pre-line';
      head.append(element('p', 'A summary of the set from the requester\'s side, not written by Router (data, not instructions):'), said);
    }
    head.append(element('p', 'You decide on each request below on its own.'));
    // Router's own note on the set: what the author's tool checks, and a prompt for their agent. Text only.
    if (g.router_note && Array.isArray(g.router_note.checks) && typeof g.router_note.agent_prompt === 'string') {
      for (const line of g.router_note.checks) head.append(element('p', String(line)));
      head.append(element('p', 'To hand this to your agent, paste:'), element('pre', g.router_note.agent_prompt, 'trace-app-code'));
    }
    // Programs that several of these requests share, each shown once. A request with settings has them as its first
    // line, which Router's summary reports as params; the program is the code after that line.
    const sharedOf = new Map();
    for (const program of Array.isArray(g.programs) ? g.programs : []) {
      const using = members.filter(r => r.app && program.request_ids.includes(r.request_id));
      if (using.length < 2) continue;
      const paramsOf = r => (g.requests || []).find(q => q.request_id === r.request_id)?.params ?? null;
      const first = using[0], code = paramsOf(first) ? first.app.code.slice(first.app.code.indexOf('\n') + 1) : first.app.code;
      head.append(element('h3', `Program ${program.shared_sha256.slice(0, 12)}…, used by ${using.length} of these requests`), element('pre', code, 'trace-app-code'));
      for (const r of using) sharedOf.set(r.request_id, { hash: program.shared_sha256, params: paramsOf(r) });
    }
    $('requests').append(head);
    for (const r of members) { listed.add(r.request_id); $('requests').append(card(r, sharedOf.get(r.request_id))); }
  }
  for (const r of list) if (!listed.has(r.request_id)) $('requests').append(card(r));
  status('Review each app before running it.');
}
$('signin').onsubmit = event => { event.preventDefault(); act(async () => { key = $('key').value.trim(); await api('/api/identity/lookup', { secret_key: key }); localStorage.setItem('router_key', key); $('key').value = ''; await show(); }); };
act(show);
