// The recorded exam judges every repair, so it is checked like code.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runExam } from "../../src/exam.mjs";
import { DEFAULTS } from "../../src/runner.mjs";
import { root } from "../../src/state.mjs";

const raw = readFileSync(path.join(root, "test/fixtures/exam.json"), "utf8");
const exam = JSON.parse(raw);
const byName = (a, b) => a.localeCompare(b);
const keys = (value) => Object.keys(value).sort(byName);
const DIGEST = /^[0-9a-f]{64}$/;
const whole = (value) => Number.isInteger(value) && value >= 0;

test("the recorded exam is well formed and holds only the known fields", () => {
  assert.deepEqual(keys(exam), ["campaignSeed", "config", "jobs", "runId", "tree", "version"]);
  assert.equal(exam.version, 1);
  assert.match(exam.runId, /^[A-Za-z0-9][\w-]{0,63}$/);
  assert.match(exam.tree, DIGEST);
  assert.ok(whole(exam.campaignSeed));
  assert.deepEqual(keys(exam.config), keys(DEFAULTS));
  for (const [name, value] of Object.entries(exam.config)) assert.equal(typeof value, typeof DEFAULTS[name], name);
  assert.ok(exam.jobs.length >= 100);
  for (const job of exam.jobs) {
    assert.deepEqual(keys(job), ["bytes", "cases", "index", "mutated", "taskDigest"]);
    assert.ok([job.index, job.cases, job.mutated, job.bytes].every(whole));
    assert.match(job.taskDigest, DIGEST);
  }
  assert.equal(new Set(exam.jobs.map((job) => job.index)).size, exam.jobs.length);
  assert.ok(!raw.includes("/") && !raw.includes("\\"), "no path");
});

test("the first, middle and last jobs give the same answers here", async () => {
  const { jobs } = exam;
  const sample = [jobs[0], jobs[Math.floor(jobs.length / 2)], jobs.at(-1)];
  const result = await runExam({ exam: { ...exam, jobs: sample }, candidate: root });
  assert.deepEqual(result.disagreed, []);
  assert.equal(result.status, "passed");
  assert.equal(result.agreed, 3);
});
