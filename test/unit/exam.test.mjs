// A hand-made run and a candidate that answers from a table; no campaign is started.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { paths } from "../../src/agents.mjs";
import { recordExam, runExam } from "../../src/exam.mjs";
import { planJob } from "../../src/runner.mjs";
import { appendLine, writeSealed } from "../../src/state.mjs";

const temporary = mkdtempSync(path.join(os.tmpdir(), "nightwatch-exam-test-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
const scratch = path.join(temporary, "scratch");

const config = { casesPerBatch: 2, maxSize: 5, suiteEvery: 10, controls: false, maxJobs: 0 };
const identity = { runId: "fake", tree: "t".repeat(64), campaignSeed: 7, config };
const answers = [0, 1].map((index) => ({ cases: 2, mutated: index, bytes: 100 + index }));

function fakeRun(name) {
  const runDir = path.join(temporary, name);
  mkdirSync(path.join(runDir, "state/jobs"), { recursive: true });
  writeFileSync(path.join(runDir, "identity.json"), JSON.stringify(identity));
  for (const [index, measured] of answers.entries()) {
    const job = planJob(identity, index, scratch);
    const { jobId } = job;
    const files = paths(runDir, jobId);
    writeFileSync(files.job, JSON.stringify(job));
    const scout = writeSealed(files.result, { jobId, tree: identity.tree, task: job.task, result: { status: "ok", measured, failures: [] } });
    const triage = writeSealed(files.triage, { jobId, tree: identity.tree, scoutDigest: scout, outcome: "clean-sample", verdicts: [] });
    const journal = path.join(runDir, "state/journal.jsonl");
    appendLine(journal, { type: "scout.done", jobId, digest: scout });
    appendLine(journal, { type: "triage.done", jobId, digest: triage, outcome: "clean-sample" });
    appendLine(journal, { type: "job.done", jobId, outcome: "clean-sample" });
  }
  return runDir;
}

const WORKER = `
import { readFileSync } from "node:fs";
const table = JSON.parse(readFileSync(new URL("../table.json", import.meta.url), "utf8"));
process.stdin.once("data", (line) => {
  const measured = table[JSON.parse(line).cases[0].seed];
  if (!measured) process.exit(1);
  process.stdout.write(JSON.stringify({ status: "ok", measured, failures: [] }) + "\\n", () => process.exit(0));
});
`;

/** A candidate that knows the right answers unless \`edit\` changes its table. */
function candidate(name, edit = () => {}) {
  const directory = path.join(temporary, name);
  mkdirSync(path.join(directory, "src"), { recursive: true });
  writeFileSync(path.join(directory, "src/worker.mjs"), WORKER);
  const seeds = answers.map((_, index) => planJob(identity, index, scratch).task.cases[0].seed);
  const table = Object.fromEntries(seeds.map((seed, index) => [seed, { ...answers[index] }]));
  edit(table, seeds);
  writeFileSync(path.join(directory, "table.json"), JSON.stringify(table));
  return directory;
}

describe("exam", () => {
  const exam = recordExam(fakeRun("run"));
  const sit = (directory, paper = exam) => runExam({ exam: paper, candidate: directory, scratch });

  it("records the clean case jobs", () => {
    assert.equal(exam.version, 1);
    assert.deepEqual(exam.jobs.map(({ index, cases, mutated, bytes }) => ({ index, cases, mutated, bytes })), answers.map((a, index) => ({ index, ...a })));
  });

  it("refuses altered or missing evidence", () => {
    const altered = fakeRun("altered");
    writeFileSync(paths(altered, "job-00000").result, "{}");
    assert.throws(() => recordExam(altered), /HOLD/);
    const missing = fakeRun("missing");
    rmSync(paths(missing, "job-00001").triage);
    assert.throws(() => recordExam(missing), /HOLD/);
  });

  it("passes a candidate that agrees", async () => {
    const result = await sit(candidate("same"));
    assert.equal(result.status, "passed");
    assert.equal(result.agreed, 2);
  });

  it("fails one wrong count", async () => {
    const result = await sit(candidate("wrong", (table, seeds) => (table[seeds[1]].bytes += 1)));
    assert.equal(result.status, "failed");
    assert.equal(result.agreed, 1);
    assert.deepEqual(result.disagreed, [{ index: 1, reason: "bytes differs" }]);
  });

  it("is unknown after a crash", async () => {
    const result = await sit(candidate("crash", (table, seeds) => delete table[seeds[0]]));
    assert.equal(result.status, "unknown");
    assert.deepEqual(result.disagreed, [{ index: 0, reason: "worker crashed" }]);
  });

  it("is unknown on a digest mismatch, an empty exam and an abort", async () => {
    const directory = candidate("unused");
    const forged = structuredClone(exam);
    forged.jobs[0].taskDigest = "0".repeat(64);
    assert.equal((await sit(directory, forged)).status, "unknown");
    assert.equal((await sit(directory, { ...exam, jobs: [] })).status, "unknown");
    assert.equal((await runExam({ exam, candidate: directory, scratch, signal: AbortSignal.abort() })).status, "unknown");
  });
});
