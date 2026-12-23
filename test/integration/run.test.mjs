// Real processes: the smoke path, the SIGKILL recovery demonstration and a Ctrl-C style stop.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { createRun, journalFile, runDirectory } from "../../src/runner.mjs";
import { readLines, root } from "../../src/state.mjs";

const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 180_000 });

it("smoke completes with a handoff, proofs and both control verdicts", () => {
  const result = node("src/smoke.mjs");
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

it("recovers from real SIGKILLs without reissuing work", () => {
  const result = node("src/recovery.mjs");
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

it("records PARTIAL when stopped and refuses to reuse a run ID", async () => {
  const runId = createRun(`stop-${Date.now()}`, { durationMs: 600_000, intervalMs: 500, casesPerBatch: 5, maxSize: 50 });
  assert.throws(() => createRun(runId), /EEXIST/);
  const child = spawn(process.execPath, ["src/cli.mjs", "night", "--resume", runId], { cwd: root, env, stdio: "ignore" });
  const closed = new Promise((resolve) => child.on("close", resolve));
  const file = journalFile(runDirectory(runId));
  while (!readLines(file).some((e) => e.type === "job.done")) {
    assert.equal(child.exitCode, null, "scheduler exited early");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill("SIGINT");
  assert.equal(await closed, 1);
  assert.match(readFileSync(path.join(runDirectory(runId), "public/report.md"), "utf8"), /status \*\*PARTIAL\*\*/);
});
