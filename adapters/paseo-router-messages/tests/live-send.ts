import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RouterMessages } from "../server/service";
import { ReadState } from "../server/read-state";

/**
 * End-to-end send check on the real Router between two TEST accounts (never a real person's): a direct
 * note from one to the other through the plugin's own server code (create, notice recorded as shown,
 * publish after the undo window), checked from the receiver's inbox; then Undo on a second note; then
 * both deleted. Prints ids, states and timings only, never keys.
 *
 * Usage: node --import tsx tests/live-send.ts <sender key file> <receiver key file> <receiver handle> [--check-only]
 */
const [senderFile, receiverFile, receiverHandle, flag] = process.argv.slice(2);
if (!senderFile || !receiverFile || !receiverHandle) throw new Error("Usage: live-send.ts <sender key file> <receiver key file> <receiver handle> [--check-only]");
const BASE = "https://router.teleport.computer";
const readKey = (file: string) => fs.readFileSync(file, "utf8").trim();
const receiverKey = readKey(receiverFile);
const call = async (method: string, pathname: string, key?: string, body?: unknown) => {
  const response = await fetch(new URL(pathname, BASE), { method, headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json().catch(() => null) as Record<string, unknown> | null };
};
const who = async (key: string) => {
  const { body } = await call("POST", "/api/identity/lookup", undefined, { secret_key: key });
  return { handle: body?.handle, emailVerified: body?.emailVerified === true, hasEmail: !!body?.email, rules: !!body };
};
const sender = await who(readKey(senderFile)), receiver = await who(receiverKey);
console.log(JSON.stringify({ sender: { handle: sender.handle, emailVerified: sender.emailVerified, hasEmail: sender.hasEmail }, receiver: { handle: receiver.handle, emailVerified: receiver.emailVerified, hasEmail: receiver.hasEmail } }));
if (receiver.handle !== receiverHandle) throw new Error("The receiver key file doesn't belong to that handle.");
if (flag === "--check-only") process.exit(0);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-live-send-"));
const service = new RouterMessages({ loadKey: async () => readKey(senderFile), readState: new ReadState(path.join(dir, "read.json")), settings: async () => ({ sendNow: true, undoSeconds: 2 }), historyDays: 1 });
const conversation = `dm:${receiverHandle}`;
const report: Record<string, unknown> = {};
const ids: string[] = [];
try {
  const first = await service.sync({ limit: 20, pace: "open", open: conversation });
  report.connected = first.ok;
  const stamp = new Date().toISOString();

  // 1. Send, show, publish after the undo window.
  const started = Date.now();
  const sent = await service.send({ conversation, text: `Automated check of the Router column for Paseo (${stamp}). Test accounts only; this note is deleted right after.`, clientId: `live-send-${Date.now()}` });
  if (!sent.ok) throw new Error(`send failed: ${sent.message}`);
  ids.push(sent.message.id);
  report.send = { id: sent.message.id, state: sent.message.state, audience: sent.message.audience, notice: !!sent.notice, ms: Date.now() - started };
  const shown = await service.shown({ entryId: sent.message.id, ...sent.notice! });
  report.shown = shown;
  const hiddenBefore = await call("GET", "/api/inbox?limit=50", receiverKey);
  report.receiverSeesItBeforePublish = JSON.stringify(hiddenBefore.body?.received ?? []).includes(sent.message.id);
  await new Promise(resolve => setTimeout(resolve, 3500));
  const view = await service.sync({ limit: 20, pace: "open", open: conversation });
  report.stateAfterWindow = view.ok && "open" in view ? view.open?.messages.find(m => m.id === sent.message.id)?.state : view;
  const senderView = await call("GET", `/api/entry/${encodeURIComponent(sent.message.id)}`, readKey(senderFile));
  report.senderView = { status: senderView.status, receiptState: (senderView.body?.sharingReceipt as { state?: string } | undefined)?.state, publishAt: senderView.body?.publishAt ?? null };
  const receiverView = await call("GET", `/api/entry/${encodeURIComponent(sent.message.id)}`, receiverKey);
  report.receiverCanOpen = receiverView.status;
  for (const wait of [0, 5000, 10000]) {
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    const inbox = await call("GET", "/api/inbox?limit=50", receiverKey);
    const received = (inbox.body?.received as { id: string; to?: string[]; inReplyTo?: string }[] | undefined)?.find(entry => entry.id === sent.message.id);
    report[`receiverInbox+${wait}`] = { status: inbox.status, found: !!received, to: received?.to, secondsFromSend: (Date.now() - started) / 1000 };
    if (received) break;
  }

  // 2. A reply in the same conversation, then Undo before it publishes.
  const reply = await service.send({ conversation, text: `Undo check (${stamp}).`, replyTo: sent.message.id, clientId: `live-undo-${Date.now()}` });
  if (!reply.ok) throw new Error(`reply failed: ${reply.message}`);
  ids.push(reply.message.id);
  await service.shown({ entryId: reply.message.id, ...reply.notice! });
  const undone = await service.undo({ entryId: reply.message.id });
  const gone = await call("GET", `/api/entry/${encodeURIComponent(reply.message.id)}`, readKey(senderFile));
  const receiverAfterUndo = await call("GET", "/api/inbox?limit=50", receiverKey);
  report.undo = { result: undone, entryStatusAfter: gone.status, receiverSawIt: JSON.stringify(receiverAfterUndo.body?.received ?? []).includes(reply.message.id) };
} finally {
  // 3. Clean up: delete what was sent.
  for (const id of ids) {
    const removed = await service.remove({ entryId: id });
    const after = await call("GET", `/api/entry/${encodeURIComponent(id)}`, readKey(senderFile));
    (report.cleanup ??= [] as unknown[]) && (report.cleanup as unknown[]).push({ id, removed: removed.ok ? "deleted" : removed.code, statusAfter: after.status });
  }
  service.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify(report, null, 1));
}
