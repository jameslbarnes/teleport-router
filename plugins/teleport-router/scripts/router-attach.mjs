#!/usr/bin/env node
// Attach a PDF on this computer to your Router notes, or download one that is attached. The file goes straight between
// this computer and Router with your Router key: it never passes through your agent's conversation.
//
//   node router-attach.mjs <file.pdf> --title "Q3 board report" [--to "#group"] [--to "@handle"]
//       Uploads the PDF (at most 10 MB). Router keeps it encrypted in your own storage, like your published notes.
//       Without --to only you can read it; --to names invite-only groups you belong to, or people by @handle
//       (repeat it, or separate them with commas). Prints the router://artifact/<handle>/<sha256> reference and the
//       file's SHA-256 to cite in a note's sources. Uploading the same file again updates its title and readers.
//   node router-attach.mjs --download router://artifact/<handle>/<sha256> [--out <file>]
//       Downloads an attached file you may read, checks it against its SHA-256 and saves it (by default under the
//       name Router gives, in this folder). It never writes over an existing file.
//
// Options:
//   --key-file <file>   file holding your Router key (or set ROUTER_KEY)
//   --router <url>      default https://router.teleport.computer
//
// Your privacy settings on this computer (~/.router/privacy.json, see hooks/privacy.mjs) apply as they do to Router's
// tools: nothing is sent from a folder where Router is off, nothing is uploaded from one where it is read-only, and a
// title or audience holding a never-send word, your Router key or a credential is refused. The folders checked are
// the one Claude Code started in (CLAUDE_PROJECT_DIR), the one this runs in and, for an upload, the PDF's own folder;
// the strictest answer counts. Router cannot look inside a PDF for those words, so check the file itself before you
// attach it.
import { readFile, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { sessionDecision, sessionFolders, findLeak } from '../hooks/privacy.mjs';

const MAX_PDF_BYTES = 10 * 1024 * 1024;
const USAGE = 'Usage: node router-attach.mjs <file.pdf> --title "..." [--to "#group"] [--key-file <file>]\n'
  + '   or: node router-attach.mjs --download router://artifact/<handle>/<sha256> [--out <file>] [--key-file <file>]';

// Stopping throws, and the run then ends by itself with exit code 1. process.exit() right after a fetch can crash Node
// on Windows while the connection is still closing.
class Stop extends Error {}
const fail = message => { throw new Stop(message); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const size = bytes => bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

async function main() {
  let args;
  try {
    args = parseArgs({ args: process.argv.slice(2), strict: true, allowPositionals: true, options: {
      title: { type: 'string' }, to: { type: 'string', multiple: true }, download: { type: 'string' }, out: { type: 'string' },
      'key-file': { type: 'string' }, router: { type: 'string' }, help: { type: 'boolean' },
    } });
  } catch (err) { fail(`${err.message}\n${USAGE}\nNothing was sent.`); }
  const { values, positionals } = args;
  if (values.help) { console.log(USAGE); return; }
  const downloading = values.download !== undefined;
  if (downloading ? positionals.length || values.title !== undefined || values.to : positionals.length !== 1 || values.out !== undefined) {
    fail(`${USAGE}\nNothing was sent.`);
  }

  // The Router key goes only to this address: --router, or Router itself. No environment variable can redirect it.
  const router = (values.router || 'https://router.teleport.computer').replace(/\/+$/, '');
  // CLAUDE_PLUGIN_OPTION_ROUTER_KEY is how Claude Code hands a plugin hook the key the plugin was configured with.
  const routerKey = (values['key-file'] ? await readFile(values['key-file'], 'utf8').catch(err => fail(`Could not read --key-file: ${err.message}`))
    : process.env.ROUTER_KEY || process.env.CLAUDE_PLUGIN_OPTION_ROUTER_KEY || '').trim();
  if (!routerKey) fail('Give your Router key with --key-file <file> or the ROUTER_KEY environment variable. Nothing was sent.');

  const folders = [...sessionFolders({ cwd: process.cwd() }), process.cwd(), ...(downloading ? [] : [dirname(resolve(positionals[0]))])];
  const decision = sessionDecision({ folders });
  if (decision.level === 'off') fail(`Router is off here: ${decision.why}. Nothing was sent.`);

  const ask = async (path, init) => {
    try {
      return await fetch(router + path, { ...init, headers: { ...init.headers, Authorization: `Bearer ${routerKey}` }, signal: AbortSignal.timeout(300_000) });
    } catch (err) {
      return fail(`Could not reach Router at ${router}: ${err.cause?.message || err.message}`);
    }
  };
  const refusal = async response => (await response.json().catch(() => ({}))).error || response.statusText;

  if (downloading) {
    const m = /^(?:router:\/\/artifact\/)?([a-z][a-z0-9_]{2,14})\/([a-f0-9]{64})$/i.exec(values.download.trim());
    if (!m) fail('--download needs a reference of the form router://artifact/<handle>/<sha256>. Nothing was sent.');
    const [handle, digest] = [m[1].toLowerCase(), m[2].toLowerCase()];
    const response = await ask(`/api/artifacts/${handle}/${digest}?download=1`, { method: 'GET', headers: {} });
    if (!response.ok) fail(`Router did not send the file (${response.status}): ${await refusal(response)}`);
    const file = Buffer.from(await response.arrayBuffer());
    if (sha256(file) !== digest) fail('The file Router sent does not match its SHA-256. Nothing was saved.');
    // Router names the file after its title; only a plain file name is used, in this folder.
    const offered = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') || '')?.[1];
    const name = values.out || (offered && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(offered) ? offered : `artifact-${digest.slice(0, 12)}`);
    try { await writeFile(name, file, { flag: 'wx' }); } catch (err) {
      fail(err.code === 'EEXIST' ? `${name} already exists. Choose another name with --out. Nothing was saved.` : `Could not save ${name}: ${err.message}`);
    }
    console.log(`Saved ${name} (${size(file.length)}, ${(response.headers.get('content-type') || 'unknown type').split(';')[0]}).`);
    console.log(`SHA-256 checked: ${digest}`);
    return;
  }

  if (decision.level !== 'on') fail(`Router is read-only here: ${decision.why}. Nothing was uploaded.`);
  const path = positionals[0];
  const info = await stat(path).catch(err => fail(`Could not read ${path}: ${err.message}`));
  if (!info.isFile()) fail(`${path} is not a file.`);
  if (info.size > MAX_PDF_BYTES) fail(`${path} is ${size(info.size)}. Router takes PDFs of up to 10 MB; host a larger file at an https:// link and cite it with its SHA-256 instead.`);
  const file = await readFile(path);
  if (file.length === 0 || file.subarray(0, 5).toString('latin1') !== '%PDF-') fail(`${path} is not a PDF: a PDF file starts with "%PDF-". Nothing was sent.`);
  const title = (values.title || '').trim();
  if (!title) fail('Give the PDF a short title with --title "...": it is what readers see. Nothing was sent.');
  const to = (values.to || []).flatMap(v => v.split(',')).map(v => v.trim()).filter(Boolean);
  const leak = findLeak('router_put_artifact', { title, to }, { neverSend: decision.settings?.never_send || [], routerKey,
    credentials: decision.settings?.check_credentials !== false });
  if (leak) {
    const field = leak.where === 'title' ? '--title' : '--to';
    fail(leak.kind === 'word' ? `${field} holds "${leak.what}", which your privacy settings (never_send) say Router must never receive. Nothing was sent.`
      : leak.kind === 'key' ? `${field} holds your Router key. Nothing was sent.`
      : `${field} holds what looks like ${leak.what}. Router must never receive credentials. Nothing was sent.`);
  }

  const digest = sha256(file);
  const query = new URLSearchParams({ title });
  for (const dest of to) query.append('to', dest);
  const response = await ask(`/api/artifacts?${query}`, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: file });
  if (!response.ok) fail(`Router did not store the PDF (${response.status}): ${await refusal(response)}`);
  const answer = await response.json().catch(() => ({}));
  const artifact = answer.artifact || {};
  if (artifact.sha256 !== digest || typeof answer.url !== 'string') fail('Router\'s answer does not match this file\'s SHA-256, so there is nothing safe to cite. Try again.');
  const readers = Array.isArray(artifact.to) ? artifact.to : [];
  const onlyYou = readers.length === 1 && readers[0] === `@${artifact.handle}`;
  console.log(`${answer.created ? 'Attached' : 'Updated'} "${artifact.title}" (${basename(path)}, ${size(file.length)}), encrypted in your storage.`);
  console.log(`Reference: ${answer.url}`);
  console.log(`SHA-256: ${digest}`);
  console.log(`Readers: ${onlyYou ? 'only you (add --to "#group" or --to "@handle" to share it)' : readers.join(', ')}`);
  // The size in the cited title lets a note's page show it before anyone downloads the file.
  console.log(`Cite it in the note's sources: ${JSON.stringify({ url: answer.url, kind: 'artifact', title: `${artifact.title} (PDF, ${size(file.length)})`, sha256: digest })}`);
}

main().catch(err => {
  console.error(err instanceof Stop ? err.message : (err?.stack || String(err)));
  process.exitCode = 1;
});
