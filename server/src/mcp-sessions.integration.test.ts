/**
 * Integration tests for bounded MCP session lifecycle on /mcp/http.
 *
 * Verifies that Streamable HTTP sessions:
 * 1. Are evicted once idle past MCP_SESSION_IDLE_TTL_MS without HTTP DELETE.
 * 2. Refresh their idle timer on authorized requests (but not unauthorized 403s).
 * 3. Enforce MCP_MAX_SESSIONS by evicting the least-recently-used session.
 * 4. Close open GET /mcp/http SSE streams when evicted.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { generateSecretKey } from './identity.js';

const TEST_PORT = 10800 + Math.floor(Math.random() * 1000);
const KEY_A = generateSecretKey();
const KEY_B = generateSecretKey();
const IDLE_TTL_MS = 900;
const MAX_SESSIONS = 2;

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

async function initHttpSession(secretKey: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${TEST_PORT}/mcp/http?key=${secretKey}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'session-test', version: '1.0.0' },
      },
    }),
  });
  expect(res.status).toBe(200);
  const sid = res.headers.get('mcp-session-id');
  expect(sid).toBeTruthy();
  await res.text();
  return sid!;
}

async function pingSession(secretKey: string, sessionId: string): Promise<number> {
  const res = await fetch(`http://127.0.0.1:${TEST_PORT}/mcp/http?key=${secretKey}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'mcp-session-id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }),
  });
  await res.text();
  return res.status;
}

describe('MCP HTTP session eviction integration', () => {
  beforeAll(async () => {
    serverProcess = spawn(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        STAGING_DELAY_MS: '3600000',
        STAGED_STORAGE: 'memory',
        TINYCLOUD_GROUPS: 'memory',
        MCP_SESSION_IDLE_TTL_MS: String(IDLE_TTL_MS),
        MCP_MAX_SESSIONS: String(MAX_SESSIONS),
        MCP_SWEEP_INTERVAL_MS: '150',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    await waitForServer(TEST_PORT);
  }, 45000);

  afterAll(() => {
    if (serverProcess && !serverProcess.killed) {
      serverProcess.kill('SIGTERM');
    }
  });

  it('evicts an abandoned /mcp/http session after idle TTL and closes its GET stream', async () => {
    const sid = await initHttpSession(KEY_A);
    expect(await pingSession(KEY_A, sid)).toBe(200);

    // Open the standalone GET SSE stream and confirm it closes when evicted
    const streamRes = await fetch(`http://127.0.0.1:${TEST_PORT}/mcp/http?key=${KEY_A}`, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'mcp-session-id': sid,
      },
    });
    expect(streamRes.status).toBe(200);

    // Reading the stream to EOF should complete shortly after IDLE_TTL_MS when the sweep closes it
    const streamClosed = (async () => {
      const reader = streamRes.body!.getReader();
      while (true) {
        const { done } = await reader.read();
        if (done) return true;
      }
    })();

    // An unauthorized probe with another key gets 403 and must NOT keep the session alive
    await new Promise((r) => setTimeout(r, 500));
    expect(await pingSession(KEY_B, sid)).toBe(403);

    const closedInTime = await Promise.race([
      streamClosed,
      new Promise<boolean>((r) => setTimeout(() => r(false), IDLE_TTL_MS + 1500)),
    ]);
    expect(closedInTime).toBe(true);

    // Subsequent call with the evicted session ID gets 404
    expect(await pingSession(KEY_A, sid)).toBe(404);
  }, 15000);

  it('enforces MCP_MAX_SESSIONS by evicting the least-recently-used session', async () => {
    const s1 = await initHttpSession(KEY_A);
    const s2 = await initHttpSession(KEY_A);

    // Touch s1 so s2 becomes the least-recently-used session
    expect(await pingSession(KEY_A, s1)).toBe(200);

    // Adding s3 exceeds MAX_SESSIONS=2 and must evict s2 while keeping s1 and s3
    const s3 = await initHttpSession(KEY_A);
    expect(await pingSession(KEY_A, s2)).toBe(404);
    expect(await pingSession(KEY_A, s1)).toBe(200);
    expect(await pingSession(KEY_A, s3)).toBe(200);

    // Clean up explicit DELETE works without error
    const delRes = await fetch(`http://127.0.0.1:${TEST_PORT}/mcp/http?key=${KEY_A}`, {
      method: 'DELETE',
      headers: { 'mcp-session-id': s3 },
    });
    expect(delRes.status).toBe(200);
    expect(await pingSession(KEY_A, s3)).toBe(404);
  }, 15000);

  it('handles non-initialize requests without session ID cleanly', async () => {
    const badRes = await fetch(`http://127.0.0.1:${TEST_PORT}/mcp/http?key=${KEY_A}`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    });
    expect(badRes.status).toBe(400);
    await badRes.text();

    // Server remains healthy
    const health = await fetch(`http://127.0.0.1:${TEST_PORT}/health`);
    expect(health.status).toBe(200);
  }, 15000);
});
