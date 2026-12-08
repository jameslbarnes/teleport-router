import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ReadState } from "../server/read-state.js";

test("read cursors only move forward and survive a restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-read-"));
  const file = path.join(dir, "read.json");
  try {
    const first = new ReadState(file, () => 1000);
    assert.equal(first.since(), 1000);
    assert.equal(await first.mark("dm:ben", { ts: 5, id: "b" }), true);
    assert.equal(await first.mark("dm:ben", { ts: 5, id: "a" }), false, "not backwards");
    assert.equal(await first.mark("dm:ben", { ts: 6, id: "a" }), true);
    const second = new ReadState(file, () => 9999);
    assert.equal(second.since(), 1000, "the first day is remembered");
    assert.deepEqual(second.get("dm:ben"), { ts: 6, id: "a" });
    fs.writeFileSync(file, "{not json");
    const third = new ReadState(file, () => 5);
    assert.equal(third.get("dm:ben"), undefined);
    assert.ok(fs.readdirSync(dir).some(name => name.startsWith("read.json.damaged-")), "a damaged file is set aside");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
