import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from './identity.js';
// @ts-ignore: the plugin's hook has no type declarations
import { updateNotice, noticeText } from '../../plugins/teleport-router/hooks/update-notice.mjs';

// GET /api/plugin-version: public, cacheable, the current plugin version and nothing else. The plugin's session-start
// hook reads it to say when the installed plugin is behind.
const port = 15000 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${port}`;
const pluginVersion = JSON.parse(readFileSync(new URL('../../plugins/teleport-router/.claude-plugin/plugin.json', import.meta.url), 'utf8')).version;
let child: ChildProcess;
let root = '';

describe('the plugin version endpoint', () => {
  beforeAll(async () => {
    let startupOutput = '';
    child = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, PORT: String(port), BASE_URL: base, STAGED_STORAGE: 'memory', TINYCLOUD_GROUPS: 'memory', TINYCLOUD_AUTHORS: '',
        MODERATOR_URL: '', TELEGRAM_BOT_TOKEN: '', MATRIX_HOMESERVER_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', data => { startupOutput = (startupOutput + data.toString()).slice(-2000); });
    child.stdout?.resume();
    let ready = false;
    for (let i = 0; i < 200; i++) {
      try { if ((await fetch(base + '/health')).ok) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    if (!ready) throw new Error(`Test server did not start (exit ${child.exitCode}): ${startupOutput}`);
    root = await mkdtemp(join(tmpdir(), 'router-plugin-version-'));
  }, 40000);

  afterAll(async () => {
    child?.kill();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('answers without a key with the plugin\'s version only, and may be cached', async () => {
    const res = await fetch(base + '/api/plugin-version');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await res.json()).toEqual({ version: pluginVersion });
  });

  it('is not cached when the request carried a key', async () => {
    const res = await fetch(base + '/api/plugin-version', { headers: { Authorization: `Bearer ${generateSecretKey()}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ version: pluginVersion });
  });

  it('drives the hook: a notice for an older install, nothing for the current one', async () => {
    await mkdir(join(root, '.claude-plugin'), { recursive: true });
    const install = (version: string) => writeFile(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ version }));
    await install('0.0.1');
    expect(await updateNotice({ root, base })).toBe(noticeText('0.0.1', pluginVersion));
    await install(pluginVersion);
    expect(await updateNotice({ root, base })).toBe('');
    expect(await updateNotice({ base })).toBe('');
  });
});
