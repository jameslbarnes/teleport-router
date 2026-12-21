import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { generateSecretKey } from './identity.js';

const TEST_PORT = 11800 + Math.floor(Math.random() * 1000);
const MOD_KEY = generateSecretKey();
const USER_KEY = generateSecretKey();

let serverProcess: ChildProcess;

async function waitForServer(port: number, timeoutMs = 30000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server did not start within ${timeoutMs}ms`);
}

async function claimHandle(secretKey: string, handle: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${TEST_PORT}/api/identity/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret_key: secretKey, handle }),
  });
  expect(res.status).toBe(201);
}

describe('GET /api/runtime-diagnostics integration', () => {
  beforeAll(async () => {
    serverProcess = spawn('npx', ['tsx', 'src/http.ts'], {
      cwd: process.cwd(),
      shell: true,
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        LISTEN_HOST: '127.0.0.1',
        NODE_ENV: 'test',
        MODERATOR_HANDLES: 'modtester',
        FIREBASE_SERVICE_ACCOUNT_BASE64: '',
        FIREBASE_PROJECT_ID: '',
        FIREBASE_CLIENT_EMAIL: '',
        FIREBASE_PRIVATE_KEY: '',
        TINYCLOUD_AUTHORS: '',
        TINYCLOUD_GROUPS: '',
        ANTHROPIC_API_KEY: '',
        SENDGRID_API_KEY: '',
        DISCORD_BOT_TOKEN: '',
        MATRIX_SERVER_URL: '',
      },
      stdio: 'pipe',
    });
    await waitForServer(TEST_PORT);
    await claimHandle(MOD_KEY, 'modtester');
    await claimHandle(USER_KEY, 'regularuser');
  }, 45000);

  afterAll(() => {
    if (!serverProcess?.pid) return;
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(serverProcess.pid), '/t', '/f'], { stdio: 'ignore' });
    } else {
      serverProcess.kill('SIGTERM');
    }
  });

  it('rejects unauthenticated, non-moderator, and query-param key requests', async () => {
    const anon = await fetch(`http://127.0.0.1:${TEST_PORT}/api/runtime-diagnostics`);
    expect(anon.status).toBe(403);
    expect(anon.headers.get('cache-control')).toContain('no-store');

    const regular = await fetch(`http://127.0.0.1:${TEST_PORT}/api/runtime-diagnostics`, {
      headers: { Authorization: `Bearer ${USER_KEY}` },
    });
    expect(regular.status).toBe(403);

    const queryOnly = await fetch(`http://127.0.0.1:${TEST_PORT}/api/runtime-diagnostics?key=${MOD_KEY}`);
    expect(queryOnly.status).toBe(403);
  });

  it('returns non-sensitive memory, event-loop lag, session, and pending counts to a moderator', async () => {
    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/api/runtime-diagnostics`, {
      headers: { Authorization: `Bearer ${MOD_KEY}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const body = await res.json();
    expect(typeof body.uptimeSec).toBe('number');
    expect(body.memory.rss).toBeGreaterThan(0);
    expect(body.memory.heapUsed).toBeGreaterThan(0);
    expect(body.memory.heapSizeLimit).toBeGreaterThan(0);
    expect(typeof body.eventLoopDelayMs.p99).toBe('number');
    expect(typeof body.eventLoopDelayMs.mean).toBe('number');
    expect(typeof body.mcpSessions.active).toBe('number');
    expect(body.pending).toEqual({ entries: 0, conversations: 0 });
    expect(body.authorIndex).toBeNull();
  });
});
