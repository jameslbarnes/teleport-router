import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { enabledTraceModels, traceAccessTool } from './trace-access-tool.js';
import { SYSTEM_SKILLS } from './http.js';
import { MODEL_LIMITS } from './trace-model.js';

/** SHA-256 of the trace-only pairing tool description and schema with no model providers enabled.
 *  Changed on Nov 29, 2026 for sets of requests (objective, role and the sent action), and again the same day when
 *  a set became final, made at once with request_set and a message to the author, and once more when that
 *  message became the agent's own summary of the set. Updated Dec 7, 2026 for optional quest and quest_group fields. */
const MASTER_TOOL_SHA256 = '30f60d67dbcad359fde1184efc711955077bed49738c32e7d237fa1aabdc7f79';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('router_trace_access as agents read it', () => {
  it('says nothing about models or keys while no provider is enabled, exactly as before model calls', () => {
    const off = traceAccessTool([]);
    expect(sha256(JSON.stringify(off))).toBe(MASTER_TOOL_SHA256);
    const text = JSON.stringify(off);
    for (const word of ['model_key', 'language model', 'redpill', 'tinfoil', 'replies']) expect(text).not.toContain(word);
    // This test process has no TRACE_MODELS, so the server's own tool list is the same.
    const served = SYSTEM_SKILLS.find(s => s.name === 'router_trace_access')!;
    expect(JSON.stringify({ description: served.description, inputSchema: served.inputSchema })).toBe(text);
  });

  it('offers the model fields, for the enabled providers only, and says the key stays in the agent\'s own log', () => {
    const on = traceAccessTool(['redpill']);
    const schema = on.inputSchema.properties as any;
    expect(schema.model.properties.provider.enum).toEqual(['redpill']);
    expect(schema.model_key.type).toBe('string');
    expect(on.description).toContain('return {ask: prompt}');
    expect(on.description).toContain('(here redpill)');
    expect(on.description).toContain('The key you send stays in your own conversation log, so make a key for this with a small spending limit.');
    expect(on.description).not.toMatch(/\bClaudes?\b/);
    expect((traceAccessTool(['redpill', 'tinfoil']).inputSchema.properties as any).model.properties.provider.enum).toEqual(['redpill', 'tinfoil']);
  });

  it('lets a declared prompt be as large as a whole trace and 64 KB, and says older owner tools stop at 256 KB', () => {
    const on = traceAccessTool(['redpill']);
    expect((on.inputSchema.properties as any).model.properties.prompt_bytes.maximum).toBe(MODEL_LIMITS.promptBytes);
    expect(MODEL_LIMITS.promptBytes).toBe(16 * 1024 * 1024 + 64 * 1024);
    expect(on.description).toContain(`prompt_bytes may be up to ${MODEL_LIMITS.promptBytes}, a whole trace and 64 KB for your question`);
    expect(on.description).toContain('older than 0.6.6 cannot review a prompt_bytes over 262144 (256 KB)');
  });

  it('reads the enabled providers from TRACE_MODELS, ignoring anything that is not an attested provider', () => {
    expect(enabledTraceModels(undefined)).toEqual([]);
    expect(enabledTraceModels('')).toEqual([]);
    expect(enabledTraceModels(' Tinfoil , openai,redpill')).toEqual(['redpill', 'tinfoil']);
    expect(enabledTraceModels('anthropic')).toEqual([]);
  });
});
