// Pull-the-plug test: real schedulers SIGKILLed at a durable write, then resumed.
// NIGHTWATCH_PLUG=all tries every write in every mode instead of a sample.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { paths } from "../../src/agents.mjs";
import { assessRun } from "../../src/report.mjs";
import { createRun, journalFile, runDirectory, verifyRun } from "../../src/runner.mjs";
import { isAlive, readLines, root } from "../../src/state.mjs";

const MODES = ["before", "half", "after"];
const SAMPLES = 12;
const everything = process.env.NIGHTWATCH_PLUG === "all";
const fixture = path.join(root, "test/fixtures/crash.cjs");
const created = [];

function newRun() {
  const runId = createRun(`plug-${process.pid}-${Date.now()}-${created.length}`, { intervalMs: 300, casesPerBatch: 2, maxSize: 15, suiteEvery: 100, maxJobs: 1 });
  created.push(runId);
  return runId;
}

/** Runs or resumes the scheduler, with the crash fixture when `plug` is given. */
function schedule(runId, plug) {
  const env = { ...process.env, ...plug };
  delete env.NODE_TEST_CONTEXT;
  const preload = plug ? ["--require", fixture] : [];
  const child = spawn(process.execPath, [...preload, "src/cli.mjs", "night", "--resume", runId], { cwd: root, env, stdio: "ignore", timeout: 30_000 });
  return new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
}

/** Counts the durable writes of one undisturbed run and notes what its report says. */
async function cleanRun() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "nightwatch-plug-"));
  try {
    const count = path.join(directory, "count");
    const runId = newRun();
    assert.equal((await schedule(runId, { NIGHTWATCH_PLUG_COUNT: count })).code, 1); // bounded: never COMPLETE
    return { writes: Number(readFileSync(count, "utf8")), problems: assessRun(runDirectory(runId)).problems };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function killPoints(writes) {
  if (everything) return Array.from({ length: writes }, (_, i) => MODES.map((mode) => ({ at: i + 1, mode }))).flat();
  return Array.from({ length: SAMPLES }, (_, i) => ({ at: 1 + Math.round((i * (writes - 1)) / (SAMPLES - 1)), mode: MODES[i % MODES.length] }));
}

/** The sealed files that exist, with their exact bytes. */
function evidence(runDir) {
  const { result, triage } = paths(runDir, "job-00000");
  return [result, triage].filter((file) => existsSync(file)).map((file) => [file, readFileSync(file, "utf8")]);
}

/** A resume holds while a worker of the killed scheduler is still alive. */
async function workersGone(runDir) {
  const pids = readLines(journalFile(runDir)).filter((e) => e.type === "child").map((e) => e.pid);
  for (let i = 0; i < 200 && pids.some(isAlive); i += 1) await sleep(50);
}

async function pullPlug({ at, mode }, clean) {
  const where = `kill ${mode} write ${at}`;
  const runId = newRun();
  const runDir = runDirectory(runId);
  const killed = await schedule(runId, { NIGHTWATCH_PLUG_AT: String(at), NIGHTWATCH_PLUG_MODE: mode });
  assert.equal(killed.signal, "SIGKILL", where);
  await workersGone(runDir);
  const before = evidence(runDir);
  assert.equal((await schedule(runId)).code, 1, where);
  assert.deepEqual(verifyRun(runDir).map((j) => [j.proof, j.reason]), [["PROVEN", undefined]], where);
  for (const [file, bytes] of before) assert.equal(readFileSync(file, "utf8"), bytes, where);
  const types = readLines(journalFile(runDir)).map((e) => e.type);
  for (const once of ["scout.done", "job.done"]) assert.equal(types.filter((type) => type === once).length, 1, `${where}: ${once}`);
  assert.deepEqual(assessRun(runDir).problems, clean.problems, where);
}

it("recovers when the plug is pulled at a durable write", { timeout: everything ? 1_800_000 : 60_000 }, async () => {
  try {
    const clean = await cleanRun();
    const points = killPoints(clean.writes);
    for (let i = 0; i < points.length; i += 4) {
      // Settle all four before cleaning up, so that no scheduler loses its directory while running.
      const results = await Promise.allSettled(points.slice(i, i + 4).map((point) => pullPlug(point, clean)));
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
  } finally {
    for (const runId of created) rmSync(runDirectory(runId), { recursive: true, force: true });
  }
});
