import { useState } from "react";
import { createRoot } from "react-dom/client";
import { RouterPanel } from "../client/panel.js";
import { Store, type Source } from "../client/store.js";
import type { AgentBridge } from "../client/handoff.js";

// The Router column in a browser page, talking to tests/harness.mjs over HTTP the way it talks to the
// plugin's server through Paseo.
const params = new URLSearchParams(location.search);
const dark = { surface0: "#181a19", surface1: "#1e211f", surface2: "#292e2a", border: "#353b36", foreground: "#edeee8", foregroundMuted: "#a3aca5", accent: "#b3c7b0", accentForeground: "#1b241d", statusSuccess: "#a9c3a2", statusWarning: "#c8b588", statusDanger: "#dba99c" };
const light = { surface0: "#faf9f6", surface1: "#ffffff", surface2: "#eceee7", border: "#dfe2d9", foreground: "#2a332d", foregroundMuted: "#6d776f", accent: "#58725b", accentForeground: "#fff", statusSuccess: "#506d51", statusWarning: "#8a723f", statusDanger: "#a15f4e" };

const call = (name: string) => async (input: unknown) => {
  const response = await fetch(`/rpc/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  return response.json();
};
const source = { sync: call("sync"), send: call("send"), shown: call("shown"), undo: call("undo"), publish: call("publish"), remove: call("remove"), read: call("read"), people: call("people"), questNote: call("questNote"), badgesSeen: call("badgesSeen") } as Source;
const store = new Store(Number(params.get("poll") ?? 1000));
store.attach(source);
const opened: string[] = [];
// Chats the column asked the app to open. ?chats=off stands for an app that can't open one.
const chats: string[] = [];
const openChat = params.get("chats") === "off" ? undefined : (agentId: string) => { chats.push(agentId); };
// What "Give to my agent" asked the app to do. ?agents=off stands for an app that can't start chats.
const handoffs: { prompt: string; title: string; target: string }[] = [];
const started: string[] = [];
const agents: AgentBridge | undefined = params.get("agents") === "off" ? undefined : {
  async recent() { return [{ id: "agent-busy", title: "Router column badges", running: true }, { id: "agent-idle", title: "Patrick's setup email", running: false }]; },
  async start(input) { handoffs.push(input); const agentId = input.target === "new" ? "agent-new" : input.target; started.push(agentId); return { ok: true, agentId }; },
};
store.handoffAvailable = !!agents;
let setThemeFromTest: (light: boolean) => void = () => {};
(window as unknown as { routerTest: unknown }).routerTest = { store, opened, chats, handoffs, started, theme: (isLight: boolean) => setThemeFromTest(isLight) };

function App() {
  const [isLight, setLight] = useState(params.get("theme") !== "dark");
  setThemeFromTest = setLight;
  const colors = isLight ? light : dark;
  return <div style={{ display: "flex", height: "100vh", width: "100%", background: colors.surface0 }}>
    <div style={{ display: "flex", flex: 1, minWidth: 0, flexDirection: "column", borderLeft: `1px solid ${colors.border}` }}>
      <RouterPanel store={store} colors={colors} compact={false} openUrl={url => { opened.push(url); }} openChat={openChat} agents={agents} />
    </div>
  </div>;
}
createRoot(document.getElementById("root")!).render(<App />);
