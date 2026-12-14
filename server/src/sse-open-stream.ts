/**
 * Keeps the Streamable HTTP event stream (GET /mcp/http) moving.
 *
 * The MCP SDK answers that GET with headers and then stays silent until the
 * server has something to send. A proxy that holds a response until its first
 * body byte (the enclave's gateway does) then never passes the headers on, and
 * a client that waits for them while connecting (Antigravity does) hangs.
 * An SSE comment right away, and one every so often after, fixes both: clients
 * ignore comments, and idle-timeout proxies see traffic.
 */

export const SSE_KEEPALIVE_MS = 25_000;

export interface StreamResponse {
  headersSent: boolean;
  writableEnded: boolean;
  destroyed?: boolean;
  statusCode: number;
  write(chunk: string): unknown;
  once(event: 'close', listener: () => void): unknown;
}

/**
 * Call after the SDK has handled a GET. On /mcp/http a GET left open with
 * status 200 is the event stream; refusals (405, 406, 409) are ended.
 * Returns true when the stream is now being kept alive.
 */
export function keepEventStreamOpen(res: StreamResponse, intervalMs = SSE_KEEPALIVE_MS): boolean {
  if (!res.headersSent || res.writableEnded || res.destroyed || res.statusCode !== 200) {
    return false;
  }
  try {
    res.write(': stream open\n\n');
  } catch {
    return false;
  }
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(timer);
      return;
    }
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(timer);
    }
  }, intervalMs);
  timer.unref?.();
  res.once('close', () => clearInterval(timer));
  return true;
}
