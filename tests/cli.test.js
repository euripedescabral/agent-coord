import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const cli = path.join(root, "bin", "agentctl");

test("documented CLI quick-start flow works", () => {
  const cwd = tempDir();

  run(["init"], cwd);
  const agent = JSON.parse(run(["register", "--id", "codex-main", "--role", "codex", "--task", "smoke"], cwd));
  assert.equal(agent.id, "codex-main");

  run(["claim", "src/auth", "--owner", "codex-main", "--reason", "smoke"], cwd);
  assert.match(run(["locks"], cwd), /src\/auth/);

  run(["broadcast", "running tests", "--from", "codex-main"], cwd);
  assert.match(run(["broadcasts"], cwd), /running tests/);

  run(["send", "claude-main", "avoid src/auth", "--from", "codex-main"], cwd);
  assert.match(run(["inbox", "--id", "claude-main"], cwd), /avoid src\/auth/);

  run(["release", "src/auth", "--owner", "codex-main"], cwd);
  assert.match(run(["locks"], cwd), /No locks/);
});

test("doctor reports initialized state", () => {
  const cwd = tempDir();

  run(["init", "--stale-after", "15", "--max-message-bytes", "12000"], cwd);
  const doctor = JSON.parse(run(["doctor"], cwd));

  assert.equal(doctor.initialized, true);
  assert.equal(doctor.config.staleAfterMinutes, 15);
  assert.equal(doctor.config.maxMessageBytes, 12000);
});

function run(args, cwd) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8"
  });

  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agent-coord-cli-"));
}
