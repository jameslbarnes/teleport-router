#!/usr/bin/env node
// Upload a local directory (for example an interactive HTML + MP4 dashboard) as an immutable private
// multi-file Router Artifact Bundle. Files go straight between this computer and Router with your
// Router key — binary media never passes through an agent's conversation.
//
// Usage:
//   node scripts/router-put-bundle.mjs <dir> --title "Speech Legibility Dashboard" [--entry index.html] [--to "#group"] [--to "@handle"]
//
// Options:
//   --title <text>      Short one-line title for the bundle (required)
//   --entry <path>      Entry file relative to <dir> (default: index.html if present, else first file)
//   --to <dest>         Private #group or @handle allowed to view (repeatable or comma-separated; omit for only you)
//   --key-file <file>   File holding your Router key (or set ROUTER_KEY)
//   --router <url>      Router base URL (default: https://router.teleport.computer)
//   --dry-run           Validate directory, compute root_sha256, and print plan without uploading
//   --help              Show usage
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { extname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { sessionDecision, sessionFolders, findLeak } from '../plugins/teleport-router/hooks/privacy.mjs';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_FILES = 200;
const SAFE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,119}$/;

const EXT_TO_MIME = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.json': 'application/json',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
};

const USAGE = 'Usage: node scripts/router-put-bundle.mjs <dir> --title "..." [--entry index.html] [--to "#group"] [--key-file <file>] [--router <url>] [--dry-run]';

// Stopping throws so Node exits cleanly with code 1 instead of calling process.exit() right after fetch.
class Stop extends Error {}
const fail = message => { throw new Stop(message); };
const sha256Bytes = bytes => createHash('sha256').update(bytes).digest('hex');
const sha256Text = text => createHash('sha256').update(text, 'utf8').digest('hex');
const formatSize = bytes => bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

function computeBundleRootSha256(entry, files) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const canonicalTree = JSON.stringify({
    version: 1,
    entry,
    files: sorted.map(f => ({
      path: f.path,
      sha256: f.sha256.toLowerCase(),
      size: f.size,
      content_type: f.content_type,
    })),
  });
  return sha256Text(canonicalTree);
}

async function walkBundleDir(rootDir) {
  const results = [];
  async function visit(currentDir) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      // Skip dotfiles/dotdirs (.git, .DS_Store, .env, etc.) so secrets and OS metadata are never uploaded.
      if (entry.name.startsWith('.')) continue;
      const fullPath = join(currentDir, entry.name);
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        fail(`Refusing symlink inside bundle directory: ${fullPath}. Copy files directly instead. Nothing was sent.`);
      }
      if (st.isDirectory()) {
        if (!SAFE_SEGMENT.test(entry.name)) {
          fail(`Unsupported directory name "${entry.name}" inside bundle. Use letters, digits, "_", "." or "-". Nothing was sent.`);
        }
        await visit(fullPath);
      } else if (st.isFile()) {
        const rel = relative(rootDir, fullPath).split('\\').join('/');
        const segments = rel.split('/');
        if (segments.length > 16 || segments.some(s => !SAFE_SEGMENT.test(s))) {
          fail(`Unsupported file path "${rel}". Use letters, digits, "_", "." or "-". Nothing was sent.`);
        }
        if (rel.toLowerCase() === 'manifest.json') {
          fail('"manifest.json" at bundle root is reserved for the bundle manifest. Rename or remove it. Nothing was sent.');
        }
        const mime = EXT_TO_MIME[extname(entry.name).toLowerCase()];
        if (!mime) {
          fail(`Unsupported file type for "${rel}". Allowed extensions: ${Object.keys(EXT_TO_MIME).join(', ')}. Nothing was sent.`);
        }
        if (st.size === 0) {
          fail(`File "${rel}" is empty. Remove empty files before uploading. Nothing was sent.`);
        }
        if (st.size > MAX_FILE_BYTES) {
          fail(`File "${rel}" is ${formatSize(st.size)} (per-file limit is ${formatSize(MAX_FILE_BYTES)}). Nothing was sent.`);
        }
        results.push({ fullPath, path: rel, size: st.size, content_type: mime });
        if (results.length > MAX_FILES) {
          fail(`Bundle contains more than ${MAX_FILES} files. Nothing was sent.`);
        }
      }
    }
  }
  await visit(rootDir);
  results.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return results;
}

async function main() {
  let args;
  try {
    args = parseArgs({
      args: process.argv.slice(2),
      strict: true,
      allowPositionals: true,
      options: {
        title: { type: 'string' },
        entry: { type: 'string' },
        to: { type: 'string', multiple: true },
        'key-file': { type: 'string' },
        router: { type: 'string' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
  } catch (err) {
    fail(`${err.message}\n${USAGE}\nNothing was sent.`);
  }

  const { values, positionals } = args;
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (positionals.length !== 1) {
    fail(`${USAGE}\nNothing was sent.`);
  }

  const rootDir = resolve(positionals[0]);
  const dirInfo = await stat(rootDir).catch(err => fail(`Could not read ${rootDir}: ${err.message}`));
  if (!dirInfo.isDirectory()) fail(`${rootDir} is not a directory. Nothing was sent.`);

  const title = (values.title || '').trim();
  if (!title) fail('Give the bundle a short title with --title "...": it is what readers see. Nothing was sent.');

  const to = (values.to || []).flatMap(v => v.split(',')).map(v => v.trim()).filter(Boolean);
  const dryRun = values['dry-run'] === true;

  const router = (values.router || 'https://router.teleport.computer').replace(/\/+$/, '');
  const routerKey = (values['key-file']
    ? await readFile(values['key-file'], 'utf8').catch(err => fail(`Could not read --key-file: ${err.message}`))
    : process.env.ROUTER_KEY || process.env.CLAUDE_PLUGIN_OPTION_ROUTER_KEY || '').trim();
  if (!dryRun && !routerKey) {
    fail('Give your Router key with --key-file <file> or the ROUTER_KEY environment variable. Nothing was sent.');
  }

  const folders = [...sessionFolders({ cwd: process.cwd() }), process.cwd(), rootDir];
  const decision = sessionDecision({ folders });
  if (decision.level === 'off') fail(`Router is off here: ${decision.why}. Nothing was sent.`);
  if (!dryRun && decision.level !== 'on') fail(`Router is read-only here: ${decision.why}. Nothing was uploaded.`);

  const leak = findLeak('router_put_bundle', { title, to }, {
    neverSend: decision.settings?.never_send || [],
    routerKey,
    credentials: decision.settings?.check_credentials !== false,
  });
  if (leak) {
    const field = leak.where === 'title' ? '--title' : '--to';
    fail(leak.kind === 'word'
      ? `${field} holds "${leak.what}", which your privacy settings (never_send) say Router must never receive. Nothing was sent.`
      : leak.kind === 'key'
        ? `${field} holds your Router key. Nothing was sent.`
        : `${field} holds what looks like ${leak.what}. Router must never receive credentials. Nothing was sent.`);
  }

  const discovered = await walkBundleDir(rootDir);
  if (discovered.length === 0) fail(`No supported files found in ${rootDir}. Nothing was sent.`);

  let totalBytes = 0;
  const files = [];
  for (const item of discovered) {
    const bytes = await readFile(item.fullPath);
    const digest = sha256Bytes(bytes);
    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      fail(`Bundle exceeds ${formatSize(MAX_TOTAL_BYTES)} total limit (${formatSize(totalBytes)}). Nothing was sent.`);
    }
    files.push({
      path: item.path,
      fullPath: item.fullPath,
      sha256: digest,
      size: bytes.length,
      content_type: item.content_type,
      bytes,
    });
  }

  const entry = (values.entry || '').trim()
    || (files.some(f => f.path === 'index.html') ? 'index.html' : files[0].path);
  if (!files.some(f => f.path === entry)) {
    fail(`Entry file "${entry}" was not found in ${rootDir}. Nothing was sent.`);
  }

  const rootSha256 = computeBundleRootSha256(entry, files);

  if (dryRun) {
    console.log(`Dry run: "${title}" (${files.length} files, ${formatSize(totalBytes)})`);
    console.log(`Entry: ${entry}`);
    console.log(`Root SHA-256: ${rootSha256}`);
    for (const f of files) {
      console.log(`  - ${f.path} (${f.content_type}, ${formatSize(f.size)}, sha256:${f.sha256.slice(0, 12)})`);
    }
    return;
  }

  const ask = async (path, init) => {
    try {
      return await fetch(router + path, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${routerKey}` },
        signal: AbortSignal.timeout(300_000),
      });
    } catch (err) {
      return fail(`Could not reach Router at ${router}: ${err.cause?.message || err.message}`);
    }
  };
  const refusal = async response => (await response.json().catch(() => ({}))).error || response.statusText;

  // 1. Upload each unique file blob content-addressed via POST /api/bundles/blobs (keeps each request <= 10 MiB).
  const uploadedBlobs = new Set();
  for (const f of files) {
    if (uploadedBlobs.has(f.sha256)) continue;
    const blobRes = await ask(`/api/bundles/blobs?path=${encodeURIComponent(f.path)}`, {
      method: 'POST',
      headers: { 'Content-Type': f.content_type },
      body: f.bytes,
    });
    if (!blobRes.ok) {
      fail(`Router refused file "${f.path}" (${blobRes.status}): ${await refusal(blobRes)}`);
    }
    const blobJson = await blobRes.json().catch(() => ({}));
    if (blobJson.sha256 !== f.sha256) {
      fail(`Router returned unexpected SHA-256 for "${f.path}". Aborting bundle commit.`);
    }
    uploadedBlobs.add(f.sha256);
  }

  // 2. Commit the bundle manifest via POST /api/bundles referencing the uploaded blobs.
  const commitRes = await ask('/api/bundles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      entry,
      ...(to.length ? { to } : {}),
      files: files.map(f => ({
        path: f.path,
        sha256: f.sha256,
        size: f.size,
        content_type: f.content_type,
      })),
    }),
  });
  if (!commitRes.ok) {
    fail(`Router did not store the bundle (${commitRes.status}): ${await refusal(commitRes)}`);
  }
  const answer = await commitRes.json().catch(() => ({}));
  const bundle = answer.bundle || {};
  if (bundle.root_sha256 !== rootSha256 || typeof answer.url !== 'string') {
    fail('Router\'s answer does not match this bundle\'s root_sha256, so there is nothing safe to cite. Try again.');
  }

  const readers = Array.isArray(bundle.to) ? bundle.to : [];
  const onlyYou = readers.length === 1 && readers[0] === `@${bundle.handle}`;
  console.log(`${answer.created ? 'Uploaded' : 'Updated'} bundle "${bundle.title}" (${files.length} files, ${formatSize(totalBytes)}), encrypted in your storage.`);
  console.log(`Reference: ${answer.url}`);
  console.log(`View URL: ${answer.view_url}`);
  console.log(`Root SHA-256: ${rootSha256}`);
  console.log(`Entry: ${bundle.entry}`);
  console.log(`Readers: ${onlyYou ? 'only you (add --to "#group" or --to "@handle" to share it)' : readers.join(', ')}`);
  console.log(`Cite it in the note's sources: ${JSON.stringify({ url: answer.url, kind: 'artifact', title: `${bundle.title} (Bundle, ${files.length} files, ${formatSize(totalBytes)})`, sha256: rootSha256 })}`);
}

main().catch(err => {
  console.error(err instanceof Stop ? err.message : (err?.stack || String(err)));
  process.exitCode = 1;
});
