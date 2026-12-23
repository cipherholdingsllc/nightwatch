// Real processes: the smoke path, the SIGKILL recovery demonstration and Ctrl-C style stops.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { SUITE_CHILD_LIMIT_MS } from "../../src/limits.mjs";
import { createRun, journalFile, runDirectory, verifyRun } from "../../src/runner.mjs";
import { readLines, root } from "../../src/state.mjs";

const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
// The smoke run needs the suite twice (job and final check), so this limit must outlast both, plus a minute for the rest.
const NODE_LIMIT_MS = 2 * SUITE_CHILD_LIMIT_MS + 60_000;
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: NODE_LIMIT_MS });

it("smoke completes with a handoff, proofs and both control verdicts", () => {
  const result = node("src/smoke.mjs");
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

it("recovers from real SIGKILLs without repeating finished work", () => {
  const result = node("src/recovery.mjs");
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

it("stops during a Scout task without holding the job, and finishes it on resume", async () => {
  const runId = createRun(`sigint-${Date.now()}`, { intervalMs: 50, casesPerBatch: 5, maxSize: 50, suiteEvery: 100, maxJobs: 2 });
  const pause = JSON.stringify({ job: 1, stage: "scout", ms: 5000 });
  const child = spawn(process.execPath, ["src/recovery.mjs", "--victim", runId, pause], { cwd: root, env, stdio: "ignore" });
  const closed = new Promise((resolve) => child.on("close", resolve));
  const file = journalFile(runDirectory(runId));
  while (!readLines(file).some((e) => e.type === "child" && e.jobId === "job-00001")) {
    assert.equal(child.exitCode, null, "scheduler exited early");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  child.kill("SIGINT");
  assert.equal(await closed, 0);
  const stopped = readLines(file).filter((e) => e.jobId === "job-00001");
  assert.deepEqual(stopped.map((e) => e.type), ["job.start", "scout.intent", "child"]);
  assert.match(readFileSync(path.join(runDirectory(runId), "public/report.md"), "utf8"), /status \*\*PARTIAL\*\*/);

  const resumed = node("src/cli.mjs", "night", "--resume", runId);
  assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr); // a bounded run is never COMPLETE
  assert.ok(!readLines(file).some((e) => e.type === "job.held"), "no job was held");
  assert.deepEqual(verifyRun(runDirectory(runId)).map((j) => [j.proof, j.scoutRetries]), [["PROVEN", 0], ["PROVEN", 1]]);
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
