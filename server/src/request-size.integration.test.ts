import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';

// The front door used to refuse any request over 1 MB, which stopped PDF attachments and long traces before Router
// saw them. It now lets more through, so Router's own limits decide: a route that sets none gets the old 1 MiB.

const port = 31000 + Math.floor(Math.random() * 2000);
const base = `http://127.0.0.1:${port}`;
const MiB = 1024 * 1024;
let child: ChildProcess;

/** A JSON body of exactly `size` bytes holding `fields` and a padding field. */
function jsonOfSize(size: number, fields: Record<string, unknown>): string {
  const head = JSON.stringify({ ...fields, pad: '' });
  const body = head.slice(0, -2) + 'x'.repeat(size - head.length) + '"}';
  expect(Buffer.byteLength(body)).toBe(size);
  return body;
}

const post = (path: string, body: string) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

describe('request size limits once the front door lets bigger requests through', () => {
  beforeAll(async () => {
    let startupOutput = '';
    child = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(port),
        BASE_URL: base,
        STAGED_STORAGE: 'memory',
        STAGING_DELAY_MS: '3600000',
        TINYCLOUD_GROUPS: 'memory',
        TINYCLOUD_AUTHORS: '',
        MODERATOR_URL: '',
        TELEGRAM_BOT_TOKEN: '',
        MATRIX_HOMESERVER_URL: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', d => { startupOutput = (startupOutput + d.toString()).slice(-2000); });
    child.stdout?.resume();

    let ready = false;
    for (let i = 0; i < 200; i++) {
      try { if ((await fetch(`${base}/health`)).ok) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    if (!ready) throw new Error(`Request size test server did not start: ${startupOutput}`);
  }, 40000);

  afterAll(() => { child?.kill(); });

  it('reads up to 1 MiB on a route that sets no limit of its own, and refuses one byte more', async () => {
    const atLimit = await post('/api/identity/lookup', jsonOfSize(MiB, { secret_key: 'not-a-key' }));
    // Read and parsed: the answer is about the key, not the size.
    expect(atLimit.status).toBe(400);
    expect(((await atLimit.json()) as any).error).toMatch(/identity key/);

    const over = await post('/api/identity/lookup', jsonOfSize(MiB + 1, { secret_key: 'not-a-key' }));
    expect(over.status).toBe(413);
    expect(((await over.json()) as any).error).toMatch(/too large/);
  }, 30000);

  it('keeps a larger limit where a route sets one', async () => {
    // Text attachments allow 3 MiB: a 1.5 MiB body is read, and refused only for its missing key.
    const text = await post('/api/artifacts', jsonOfSize(1.5 * MiB, { title: 'Long notes', content: 'x' }));
    expect(text.status).toBe(401);
  }, 30000);
});
