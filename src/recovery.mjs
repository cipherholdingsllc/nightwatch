// Recovery demonstration. SIGKILLs only the disposable scheduler process it starts itself.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "./agents.mjs";
import { createRun, executeRun, journalFile, runDirectory, verifyRun } from "./runner.mjs";
import { isAlive, readLines, readSealed, root, writeSealed } from "./state.mjs";

const self = fileURLToPath(import.meta.url);

/** Starts a disposable process on the run, waits for `marker` in the journal, then SIGKILLs it. */
async function killDuring(runId, pause, marker) {
  const victim = spawn(process.execPath, [self, "--victim", runId, JSON.stringify(pause)], { cwd: root, stdio: "ignore" });
  const exited = new Promise((resolve) => victim.on("close", (code, signal) => resolve(signal ?? code)));
  const file = journalFile(runDirectory(runId));
  const deadline = Date.now() + 60_000;
  let entry;
  while (!(entry = readLines(file).find(marker))) {
    if (victim.exitCode !== null || Date.now() > deadline) {
      victim.kill("SIGKILL");
      throw new Error("disposable process did not reach the kill point");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await new Promise((resolve) => setTimeout(resolve, 300)); // let the task get under way
  victim.kill("SIGKILL");
  assert.equal(await exited, "SIGKILL");
  const children = readLines(file).filter((e) => e.type === "child" && e.jobId === entry.jobId);
  for (let i = 0; i < 100 && children.some((c) => isAlive(c.pid)); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(!children.some((c) => isAlive(c.pid)), "no orphaned worker");
  console.log(`killed disposable process during ${entry.type} of ${entry.jobId}; its worker exited`);
  return entry.jobId;
}

const done = (runDir) => readLines(journalFile(runDir)).filter((e) => e.type === "job.done").map((e) => e.jobId);

/** The exact bytes of each finished job's sealed result and triage files. */
const sealedFiles = (runDir, ids) =>
  ids.flatMap((id) => {
    const { result, triage } = paths(runDir, id);
    return [result, triage].map((file) => [file, readFileSync(file, "utf8")]);
  });

async function demonstrate() {
  const runId = createRun(`recovery-${Date.now()}`, { intervalMs: 50, casesPerBatch: 10, maxSize: 100, suiteEvery: 100, maxJobs: 7 });
  const runDir = runDirectory(runId);

  // Kill 1: while the third job's task is executing.
  const interrupted = await killDuring(runId, { job: 2, stage: "scout", ms: 5000 }, (e) => e.type === "child" && e.jobId === "job-00002");
  const firstDone = done(runDir);
  console.log(`completed before kill 1: ${firstDone.join(", ")}`);
  const firstSealed = sealedFiles(runDir, firstDone);

  // Kill 2: the resumed process runs that task again, then dies during a later job's triage.
  const triaging = await killDuring(runId, { job: 4, stage: "triage", ms: 5000 }, (e) => e.type === "triage.intent" && e.jobId === "job-00004");
  console.log(`completed before kill 2: ${done(runDir).join(", ")}`);
  const secondSealed = sealedFiles(runDir, done(runDir));

  // Final resume in this process, which did not exist for either earlier segment.
  await executeRun(runId, { log: console.log });
  const jobs = verifyRun(runDir);
  console.log("job        proof      scout attempts  recorded retries");
  for (const job of jobs) {
    const reason = job.reason ? `  (${job.reason})` : "";
    console.log(`${job.jobId}  ${job.proof.padEnd(10)} ${String(job.scoutRuns).padEnd(15)} ${job.scoutRetries}${reason}`);
  }
  assert.equal(jobs.length, 7);
  assert.ok(jobs.every((j) => j.proof === "PROVEN"), "every job is proven");
  for (const job of jobs) {
    const retries = job.jobId === interrupted ? 1 : 0;
    assert.deepEqual([job.scoutRuns, job.scoutRetries], [retries + 1, retries], `${job.jobId} scout attempts`);
  }
  const completed = done(runDir);
  assert.equal(completed.length, 7);
  assert.equal(new Set(completed).size, completed.length, "no job completed twice");
  for (const [file, before] of [...firstSealed, ...secondSealed]) assert.equal(readFileSync(file, "utf8"), before, "finished work was not repeated");
  const events = readLines(path.join(runDir, "state/events.jsonl"));
  assert.ok(events.some((e) => e.type === "resume-from-checkpoint" && e.jobId === triaging && e.completed.includes("scout")), "resumed from the Omega checkpoint");

  // Negative proof cases on a copy, so the real run's evidence is untouched.
  const copy = `${runDir}-proofcheck`;
  cpSync(runDir, copy, { recursive: true });
  rmSync(paths(copy, "job-00000").result);
  const stale = paths(copy, "job-00001").triage;
  const sealed = readSealed(stale);
  writeSealed(stale, { ...sealed.body, tree: "another-tree" });
  writeFileSync(paths(copy, "job-00003").result, '{"digest":"0","body":{}}');
  const proofs = Object.fromEntries(verifyRun(copy).map((j) => [j.jobId, j.proof]));
  assert.deepEqual([proofs["job-00000"], proofs["job-00001"], proofs["job-00003"]], ["MISSING", "STALE", "STALE"]);
  console.log(`negative proof cases: removed result -> ${proofs["job-00000"]}, other-tree result -> ${proofs["job-00001"]}, altered result -> ${proofs["job-00003"]}`);
  rmSync(copy, { recursive: true, force: true });
  console.log(`recovery ok: 2 real SIGKILLs, all 7 jobs proven; ${interrupted} scout run again once, ${triaging} resumed at triage, finished work unchanged`);
}

if (process.argv[2] === "--victim") await executeRun(process.argv[3], { demo: { pause: JSON.parse(process.argv[4]) } });
else await demonstrate();
