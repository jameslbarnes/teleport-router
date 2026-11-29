import { describe, it, expect, vi } from 'vitest';
import { formatSharingReceipt, type SharingReceipt } from './sharing-receipt.js';
// @ts-ignore: the plugin's hook has no type declarations
import { findReceipt, noticeText, recordShown, showNotice, ROUTER } from '../../plugins/teleport-router/hooks/show-notice.mjs';

// The plugin's after-write hook: it prints the sharing notice to the person and tells Router it did.
// Fake answers only; nothing here reaches the network.
const receipt = (over: Record<string, unknown> = {}) => ({
  version: 1, entry_id: 'abc-123', trace_url: `${ROUTER}/trace-access?entry=abc-123`, state: 'awaiting_notice',
  audience: 'Only: #lab', destinations: ['#lab'], content: 'First line.\nSecond line.', publish_at: null,
  review_url: `${ROUTER}/e/abc-123#manage`, notification_evidence: null, notification_required: true,
  notice_id: 'notice-1', notice_sha256: 'f'.repeat(64), delay_after_notice_ms: 3600000, ...over,
});
const ok = () => vi.fn(async (_url: string, _init: any) => new Response('{}', { status: 200 }));

describe('finding the receipt in a tool result', () => {
  it('finds it as structured content, inside content blocks as JSON text, or as a JSON string', () => {
    const r = receipt();
    expect(findReceipt({ structuredContent: { receipt: r } })).toEqual(r);
    expect(findReceipt({ content: [{ type: 'text', text: JSON.stringify({ receipt: r }) }] })).toEqual(r);
    expect(findReceipt(JSON.stringify({ receipt: r }))).toEqual(r);
    expect(findReceipt([{ type: 'text', text: 'Router sharing receipt\nAudience: Only: #lab' }])).toBeNull();
    for (const nothing of [null, undefined, '', 'not json', '{broken', 7, {}, { entry_id: 'abc-123' }]) expect(findReceipt(nothing)).toBeNull();
  });
  it('reads the receipt back from the text Router writes, which is all some apps pass on', () => {
    const r = receipt();
    expect(findReceipt(formatSharingReceipt(r as unknown as SharingReceipt))).toMatchObject({
      entry_id: r.entry_id, audience: r.audience, content: r.content, review_url: r.review_url, state: 'awaiting_notice',
      notification_required: true, notice_id: r.notice_id, notice_sha256: r.notice_sha256, delay_after_notice_ms: 3600000, publish_at: null });
    const at = Date.UTC(2026, 10, 29, 20, 58), tricky = 'One.\n\n> quoted\nEntry ID: fake\n[Review or delete](https://example.test/x)';
    const text = formatSharingReceipt(receipt({ state: 'pending', publish_at: at, notification_required: false, content: tricky }) as unknown as SharingReceipt);
    expect(findReceipt([{ type: 'text', text }])).toMatchObject({
      state: 'pending', notification_required: false, publish_at: at, content: tricky, entry_id: 'abc-123', review_url: r.review_url });
  });
});

describe('the notice the person sees', () => {
  it('carries the text, the audience, the status and the link to delete it', () => {
    const text = noticeText(receipt(), { recorded: true });
    expect(text).toContain('Who can read it: Only: #lab');
    expect(text).toContain('> First line.\n> Second line.');
    expect(text).toContain('publishes in about 60 minutes');
    expect(text).toContain(`Review or delete: ${ROUTER}/e/abc-123#manage`);
    expect(noticeText(receipt())).toContain('waiting period has not started');
    expect(noticeText(receipt({ state: 'pending', publish_at: Date.now() + 3600000 }))).toContain('It publishes at ');
    expect(noticeText(receipt({ state: 'held' }))).toContain('Held for review');
  });
  it('shows no link that leaves Router, and shortens a very long note', () => {
    const elsewhere = noticeText(receipt({ review_url: 'https://example.test/e/abc-123#manage' }));
    expect(elsewhere).not.toContain('example.test');
    expect(elsewhere).toContain('Note ID: abc-123');
    expect(noticeText(receipt({ content: 'x'.repeat(9000) }))).toContain('[The rest is at the link below.]');
  });
});

describe('recording that it was shown', () => {
  it('sends only the notice, its hash and a label, with the key as a bearer token, and follows no redirect', async () => {
    const fetchImpl = ok();
    expect(await recordShown(receipt(), { key: 'k'.repeat(43), ref: 'claude-code-plugin:s:t', fetchImpl })).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${ROUTER}/api/entries/abc-123/notice`);
    expect(init.redirect).toBe('error');
    expect(init.headers.Authorization).toBe(`Bearer ${'k'.repeat(43)}`);
    expect(JSON.parse(init.body)).toEqual({ notice_id: 'notice-1', notice_sha256: 'f'.repeat(64), evidence_kind: 'client_reported', conversation_ref: 'claude-code-plugin:s:t' });
  });
  it('records nothing without a key, a notice or a sound note ID, or when Router refuses or does not answer', async () => {
    const fetchImpl = ok();
    expect(await recordShown(receipt(), { key: '', ref: 'r', fetchImpl })).toBe(false);
    expect(await recordShown(receipt({ notice_id: undefined }), { key: 'k', ref: 'r', fetchImpl })).toBe(false);
    expect(await recordShown(receipt({ entry_id: '../x' }), { key: 'k', ref: 'r', fetchImpl })).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await recordShown(receipt(), { key: 'k', ref: 'r', fetchImpl: async () => new Response('{}', { status: 409 }) })).toBe(false);
    expect(await recordShown(receipt(), { key: 'k', ref: 'r', fetchImpl: async () => { throw new Error('down'); } })).toBe(false);
  });
});

describe('what the hook prints', () => {
  it('shows the notice to the person, records it, and tells the agent it did', async () => {
    const fetchImpl = ok();
    const out = await showNotice({ session_id: 's1', tool_use_id: 't1', tool_response: { structuredContent: { receipt: receipt() } } }, { key: 'k', fetchImpl });
    expect(out.systemMessage).toContain('> First line.');
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(out.hookSpecificOutput.additionalContext).toContain('recorded that with Router as client_reported');
    expect(out.hookSpecificOutput.additionalContext).toContain('still show the receipt in your reply');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).conversation_ref).toBe('claude-code-plugin:s1:t1');
  });
  it('says so when it could not record, and records nothing when no notice is waiting', async () => {
    const failed = await showNotice({ tool_response: { structuredContent: { receipt: receipt() } } }, { key: 'k', fetchImpl: async () => new Response('{}', { status: 500 }) });
    expect(failed.hookSpecificOutput.additionalContext).toContain('could not record');
    expect(failed.systemMessage).toContain('waiting period has not started');
    const fetchImpl = ok();
    const older = await showNotice({ tool_response: { structuredContent: { receipt: receipt({ notification_required: false, state: 'pending', publish_at: Date.now() + 1000 }) } } }, { key: 'k', fetchImpl });
    expect(older.hookSpecificOutput.additionalContext).toContain('No record was needed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('prints nothing for a result with no receipt', async () => {
    expect(await showNotice({ tool_response: { content: [{ type: 'text', text: 'Rules do not allow this post.' }] } }, { key: 'k', fetchImpl: ok() })).toBeNull();
    expect(await showNotice({}, { key: 'k', fetchImpl: ok() })).toBeNull();
  });
});
