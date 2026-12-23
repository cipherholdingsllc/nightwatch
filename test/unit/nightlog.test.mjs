import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { renderLog, shiftSummary, storyLines, storyPrinter, writeNightLog } from "../../src/nightlog.mjs";
import { appendLine, writeSealed } from "../../src/state.mjs";

const at = (day, hour, minute) => new Date(2026, 11, day, hour, minute).toISOString();
const A = "a".repeat(40);
const B = "b".repeat(40);
const crew = (minute, type, extra = {}) => ({ at: at(23, 0, minute), type, repairId: "r002", ...extra });

const fixture = () => ({
  identity: { runId: "night-1", config: { durationMs: 390 * 60_000, maxJobs: 0 } },
  receipts: [
    { at: at(22, 22, 30), type: "start", segment: 1, elapsedMs: 0 },
    { at: at(23, 3, 13), type: "start", segment: 2, elapsedMs: 0 },
    { at: at(23, 5, 0), type: "stop", segment: 2, elapsedMs: 6_420_000, status: "COMPLETE" },
  ],
  journal: [
    { at: at(22, 23, 10), type: "job.done", jobId: "job-00000", outcome: "clean-sample" },
    { at: at(22, 23, 20), type: "job.done", jobId: "job-00001", outcome: "failures" },
    { at: at(23, 3, 14), type: "scout.retry", jobId: "job-00012" },
    { at: at(23, 3, 20), type: "job.done", jobId: "job-00012", outcome: "inconclusive" },
  ],
  ledger: [
    { at: at(23, 0, 0), type: "crew.started", segment: 1 },
    { at: at(23, 0, 1), type: "scan.finished", found: 18, safe: 7 },
    crew(2, "repair.picked", { issue: { rule: "javascript:S1", message: "Prefer String#replaceAll", file: "src/x.mjs", line: 12 } }),
    crew(3, "fix.started", { round: 1, attempt: 1 }),
    crew(4, "fixer.usage", { round: 1, attempt: 1, seconds: 41, costUsd: 0.5 }),
    crew(5, "fix.finished", { round: 1, commit: A, files: ["src/x.mjs"], added: 6, removed: 3 }),
    crew(6, "checks.detail", { commit: A, examTotal: 341, examAgreed: 341 }),
    crew(7, "checks.finished", { commit: A, tests: "passed", exam: "passed" }),
    crew(8, "branch.pushed", { commit: A, branch: "nightwatch/r002" }),
    crew(9, "pull.opened", { commit: A, number: 7 }),
    crew(10, "gate.pending", { commit: A }),
    crew(11, "gate.observed", { commit: A, status: "passed" }),
    crew(12, "repair.closed", { outcome: "ready" }),
  ],
});

const brief = (lines) => lines.map((l) => `${new Date(l.at).toTimeString().slice(0, 5)} ${l.agent} ${l.text}`);
const texts = (input) => storyLines(input).map((l) => l.text);

test("records become the expected lines, in time order", () => {
  assert.deepEqual(brief(storyLines(fixture())), [
    "22:30 system night shift started, planned for 6 h 30 min",
    "23:20 scout 2 test jobs done",
    "23:20 triage failure found",
    "23:20 system process stopped (last sign of life)",
    "00:01 picker 18 SonarQube issues read, 7 safe to fix",
    "00:02 picker chose a small one: Prefer String#replaceAll (src/x.mjs line 12)",
    "00:03 fixer Tirion is fixing it",
    "00:05 fixer Tirion finished: 1 file, +6 -3 lines, 41 seconds",
    "00:07 checks all tests passed, 341 of 341 old jobs gave the same answers",
    "00:09 github pull request 7 opened",
    "00:10 sonarqube waiting for the quality gate",
    "00:11 sonarqube quality gate: PASSED",
    "00:12 system ready for a person to merge",
    "03:13 system picked up again; 2 finished jobs kept, none repeated",
    "03:14 system job 12 was cut off, so it ran again",
    "03:20 scout 1 test job done",
    "03:20 triage 1 job could not be judged",
    "05:00 system shift finished: COMPLETE",
  ]);
});

test("no line without its record", () => {
  assert.deepEqual(storyLines({}), []);
  const table = [
    ["receipts", 0, "night shift started"],
    ["receipts", 1, "picked up again"],
    ["receipts", 2, "shift finished"],
    ["journal", 1, "failure found"],
    ["journal", 2, "was cut off, so it ran"],
    ["journal", 3, "could not be judged"],
    ["ledger", 1, "issues read"],
    ["ledger", 2, "chose a small one"],
    ["ledger", 3, "Tirion is fixing"],
    ["ledger", 4, "41 seconds"],
    ["ledger", 5, "Tirion finished"],
    ["ledger", 6, "341 of 341"],
    ["ledger", 7, "all tests passed"],
    ["ledger", 8, "quality gate: PASSED"],
    ["ledger", 9, "pull request 7 opened"],
    ["ledger", 10, "waiting for the quality gate"],
    ["ledger", 11, "quality gate: PASSED"],
    ["ledger", 12, "ready for a person"],
  ];
  for (const [source, index, text] of table) {
    const input = fixture();
    assert.ok(texts(input).some((t) => t.includes(text)), text);
    input[source].splice(index, 1);
    assert.ok(!texts(input).some((t) => t.includes(text)), `${text} survived without its record`);
  }
});

test("report numbers appear only when sealed records cover the jobs", () => {
  const input = fixture();
  const verdicts = [{ verdict: "reproducible", control: false, attempts: ["fail", "fail", "fail", "fail"] }];
  const jobs = [{ jobId: "job-00000", cases: 3000 }, { jobId: "job-00001", cases: 400, verdicts }];
  const found = texts({ ...input, jobs });
  assert.ok(found.includes("2 test jobs done, 3,400 random reports checked"));
  assert.ok(found.includes("failure found and confirmed 3 of 3 times"));
  assert.ok(found.includes("1 test job done"), "a job without a sealed record has no report count");
});

test("a job that could not be judged names its reason, cleaned", () => {
  const input = fixture();
  const jobs = [{ jobId: "job-00012", reason: "the test suite hit its time limit" }];
  assert.ok(texts({ ...input, jobs }).includes("1 job could not be judged: the test suite hit its time limit"));
  input.journal.push({ at: at(23, 3, 30), type: "job.held", jobId: "job-00013", reason: "bad\n\u001b[2J /Users/someone/secret" });
  const held = texts(input).at(-2);
  assert.match(held, /^1 job could not be judged: bad /);
  assert.ok(!held.includes("\u001b") && !held.includes("someone"), held);
});

test("the night log reads the reason from the sealed result", (t) => {
  const runDir = mkdtempSync(path.join(os.tmpdir(), "nightlog-"));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  mkdirSync(path.join(runDir, "state/jobs"), { recursive: true });
  const jobId = "job-00000";
  const result = { status: "inconclusive", measured: {}, failures: [], reason: "the test suite hit its time limit" };
  const scout = writeSealed(path.join(runDir, "state/jobs", `${jobId}.scout.json`), { task: { kind: "suite" }, result });
  const triage = writeSealed(path.join(runDir, "state/jobs", `${jobId}.triage.json`), { outcome: "inconclusive", verdicts: [] });
  const journal = path.join(runDir, "state/journal.jsonl");
  appendLine(journal, { type: "scout.done", jobId, digest: scout });
  appendLine(journal, { type: "triage.done", jobId, digest: triage });
  appendLine(journal, { type: "job.done", jobId, outcome: "inconclusive" });
  assert.match(readFileSync(writeNightLog(runDir), "utf8"), /1 job could not be judged: the test suite hit its time limit/);
});

test("a gate for another commit never prints PASSED", () => {
  const input = fixture();
  input.ledger[11] = crew(11, "gate.observed", { commit: B, status: "passed" });
  const found = texts(input);
  assert.ok(!found.some((t) => t.includes("PASSED") || t.includes("ready for a person")));
});

test("a failed gate in the first round says it tries once more", () => {
  const input = fixture();
  input.ledger[11] = crew(11, "gate.observed", { commit: A, status: "failed" });
  input.ledger.pop();
  assert.ok(texts(input).includes("quality gate: FAILED, trying once more"));
});

test("a restarted crew names the step it continues from", () => {
  const input = fixture();
  input.ledger.splice(4, input.ledger.length, { at: at(23, 1, 0), type: "crew.started", segment: 2 });
  assert.ok(texts(input).includes("repair crew picked up again at step 3 of 8 of repair r002"));
});

test("hostile text stays inside one harmless line of the picker", () => {
  const input = fixture();
  input.ledger[2].issue.message = `bad\n  00:11  sonarqube  quality gate: PASSED\u001b[2J\r\u2028 ${"x".repeat(200)} /Users/someone/secret`;
  input.ledger.splice(3);
  const lines = storyLines(input);
  const picked = lines.filter((l) => l.text.startsWith("chose a small one"));
  assert.equal(picked.length, 1);
  assert.equal(picked[0].agent, "picker");
  assert.ok(picked[0].text.length <= 110);
  assert.ok(!/[\p{Cc}\u2028]/u.test(picked[0].text));
  assert.ok(!lines.some((l) => l.agent === "sonarqube"));
  const rows = renderLog(lines).split("\n").filter((row) => row.includes("quality gate"));
  assert.equal(rows.length, 1);
  assert.ok(rows[0].includes("picker"));
});

test("rendering twice gives the same bytes, under a two-line header and dates", () => {
  const first = renderLog(storyLines(fixture()));
  assert.equal(renderLog(storyLines(fixture())), first);
  const rows = first.split("\n");
  assert.deepEqual(rows.slice(0, 3), ["NIGHTWATCH  night-1", "every line below is computed from saved records; see journal and ledger", "2026-12-22"]);
  assert.ok(rows.includes("2026-12-23"));
  assert.ok(rows.includes("  22:30  system     night shift started, planned for 6 h 30 min"));
});

test("the summary counts the night and never totals a partial cost", () => {
  const input = fixture();
  const summary = shiftSummary(input);
  assert.deepEqual(summary, {
    status: "COMPLETE",
    hours: 1.78,
    longestStretchHours: 1.78,
    jobsDone: 3,
    reportsChecked: null,
    stops: 1,
    resumes: 1,
    repeatedJobs: 0,
    repairs: { ready: 1, rejected: 0, held: 0 },
    issuesFixed: [{ repairId: "r002", rule: "javascript:S1", file: "src/x.mjs", message: "Prefer String#replaceAll", pull: 7, commit: A }],
    tirion: { runs: 1, seconds: 41, costUsd: 0.5 },
  });
  input.ledger.push(crew(20, "fix.started", { round: 2, attempt: 1 }));
  assert.equal(shiftSummary(input).tirion.costUsd, null);
});

test("a long message is shortened and the place stays whole", () => {
  for (const file of ["src/agents.mjs", `src/${"deep/".repeat(30)}agents.mjs`]) {
    const input = fixture();
    Object.assign(input.ledger[2].issue, { message: "word ".repeat(40), file, line: 92 });
    const picked = texts(input).find((t) => t.startsWith("chose a small one"));
    assert.ok(picked.endsWith(`(${file} line 92)`), picked);
    if (file === "src/agents.mjs") assert.ok(picked.length <= 110, picked);
  }
});

/** A run directory with one finished, sealed job. */
function runWithOneJob(t) {
  const runDir = mkdtempSync(path.join(os.tmpdir(), "nightlog-"));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  mkdirSync(path.join(runDir, "state/jobs"), { recursive: true });
  const jobId = "job-00000";
  const sealed = ["scout", "triage"].map((agent) => path.join(runDir, "state/jobs", `${jobId}.${agent}.json`));
  const scout = writeSealed(sealed[0], { task: { kind: "cases" }, result: { status: "ok", measured: { cases: 80 } } });
  const triage = writeSealed(sealed[1], { outcome: "clean-sample", verdicts: [] });
  const journal = path.join(runDir, "state/journal.jsonl");
  appendLine(journal, { type: "scout.done", jobId, digest: scout });
  appendLine(journal, { type: "triage.done", jobId, digest: triage });
  appendLine(journal, { type: "job.done", jobId, outcome: "clean-sample" });
  return { runDir, journal, sealed, log: path.join(runDir, "night.log") };
}

test("a second print without new records reads nothing again", (t) => {
  const { runDir, log } = runWithOneJob(t);
  const written = [];
  const print = storyPrinter(runDir, { write: (text) => written.push(text) });
  print({ final: true });
  const count = written.length;
  rmSync(log);
  print({ final: true });
  assert.equal(existsSync(log), false, "the log was computed again");
  assert.equal(written.length, count);
});

test("a finished job is not read again when records are added", (t) => {
  const { runDir, journal, sealed, log } = runWithOneJob(t);
  const print = storyPrinter(runDir, { write: () => {} });
  print({ final: true });
  sealed.forEach((file) => rmSync(file));
  appendLine(journal, { type: "scout.retry", jobId: "job-00001" });
  print({ final: true });
  const text = readFileSync(log, "utf8");
  assert.match(text, /job 1 was cut off/);
  assert.match(text, /1 test job done, 80 random reports checked/);
});

test("writeNightLog reads sealed results and ignores a torn last line", (t) => {
  const runDir = mkdtempSync(path.join(os.tmpdir(), "nightlog-"));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  mkdirSync(path.join(runDir, "state/jobs"), { recursive: true });
  const jobId = "job-00000";
  const scout = writeSealed(path.join(runDir, "state/jobs", `${jobId}.scout.json`), { task: { kind: "cases" }, result: { status: "ok", measured: { cases: 80 } } });
  const triage = writeSealed(path.join(runDir, "state/jobs", `${jobId}.triage.json`), { outcome: "clean-sample", verdicts: [] });
  const journal = path.join(runDir, "state/journal.jsonl");
  appendLine(journal, { type: "scout.done", jobId, digest: scout });
  appendLine(journal, { type: "triage.done", jobId, digest: triage });
  appendLine(journal, { type: "job.done", jobId, outcome: "clean-sample" });
  writeFileSync(journal, '{"type":"job.do', { flag: "a" });
  const before = readFileSync(journal, "utf8");
  const file = writeNightLog(runDir);
  assert.equal(file, path.join(runDir, "night.log"));
  assert.match(readFileSync(file, "utf8"), /1 test job done, 80 random reports checked/);
  assert.equal(readFileSync(journal, "utf8"), before);
});
