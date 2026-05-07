import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createStore } from "../lib/store.js";

test("init creates configurable store layout", () => {
  const dir = tempDir();
  const store = createStore({ home: path.join(dir, ".agents") });

  store.init({ staleAfterMinutes: 10, maxMessageBytes: 512 });

  assert.equal(fs.existsSync(path.join(dir, ".agents", "config.json")), true);
  assert.equal(fs.existsSync(path.join(dir, ".agents", "registry")), true);
  assert.equal(store.config().staleAfterMinutes, 10);
  assert.equal(store.config().maxMessageBytes, 512);
});

test("register, message, broadcast, and lock flow", () => {
  const store = createStore({ home: path.join(tempDir(), ".agents") });
  store.init();

  const agent = store.register({ id: "codex-main", role: "codex", task: "test" });
  assert.equal(agent.id, "codex-main");

  store.send({ from: "codex-main", to: "claude-main", body: "avoid src/auth" });
  assert.equal(store.inbox("claude-main")[0].body, "avoid src/auth");

  store.broadcast({ from: "codex-main", body: "running tests" });
  assert.equal(store.broadcasts()[0].body, "running tests");

  const lock = store.claim({ targetPath: "src/auth", owner: "codex-main", reason: "editing" });
  assert.equal(lock.path, "src/auth");
  assert.equal(store.locks().length, 1);

  assert.equal(store.release({ targetPath: "src/auth", owner: "codex-main" }), true);
  assert.equal(store.locks().length, 0);
});

test("message size limit blocks transcript dumps", () => {
  const store = createStore({ home: path.join(tempDir(), ".agents") });
  store.init({ maxMessageBytes: 5 });

  assert.throws(
    () => store.broadcast({ body: "too large" }),
    /Message exceeds maxMessageBytes/
  );
});

test("lock conflict requires force", () => {
  const store = createStore({ home: path.join(tempDir(), ".agents") });
  store.init();
  store.claim({ targetPath: "src/auth", owner: "codex-main" });

  assert.throws(
    () => store.claim({ targetPath: "src/auth", owner: "claude-main" }),
    /Path already locked/
  );

  const lock = store.claim({ targetPath: "src/auth", owner: "claude-main", force: true });
  assert.equal(lock.owner, "claude-main");
});

test("expired lock can be taken over without force", () => {
  const store = createStore({ home: path.join(tempDir(), ".agents") });
  store.init();
  store.claim({ targetPath: "src/auth", owner: "codex-main", ttlMinutes: 1 });

  const current = store.readLock("src/auth");
  current.expiresAt = "2000-01-01T00:00:00.000Z";
  store.writeJson(path.join(store.config().paths.locks, `${lockFileName("src/auth")}.json`), current);

  const lock = store.claim({ targetPath: "src/auth", owner: "claude-main" });
  assert.equal(lock.owner, "claude-main");
});

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agent-coord-"));
}

function lockFileName(targetPath) {
  return crypto.createHash("sha256").update(targetPath).digest("hex").slice(0, 24);
}
