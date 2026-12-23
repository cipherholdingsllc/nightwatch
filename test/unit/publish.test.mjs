// Synthetic run folders in a temporary directory. Nothing here starts a process.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendRecord } from "../../src/ledger.mjs";
import { publishRun } from "../../src/publish.mjs";
import { openRecords } from "../../src/run-chain.mjs";
import { appendLine } from "../../src/state.mjs";
import { sha256 } from "../../src/summarize.mjs";

const HOME = "/nightwatch-test-home";
const PUBLISHED = ["SHA256SUMS", "events.jsonl", "journal.jsonl", "night.log", "receipts.jsonl", "report.md"];
const byName = (a, b) => a.localeCompare(b);

function setup(t, { stopped = true, report = "# report\nsee src/home/x.mjs\n" } = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), "publish-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runDir = path.join(base, "run-1");
  mkdirSync(path.join(runDir, "state/jobs"), { recursive: true });
  mkdirSync(path.join(runDir, "public"));
  writeFileSync(path.join(runDir, "identity.json"), JSON.stringify({ runId: "run-1", config: { durationMs: 60_000, maxJobs: 0 } }));
  writeFileSync(path.join(runDir, "state/store.key"), "never published");
  writeFileSync(path.join(runDir, "public/report.md"), report);
  appendLine(path.join(runDir, "state/journal.jsonl"), { type: "job.start", jobId: "job-00000" });
  appendLine(path.join(runDir, "state/events.jsonl"), { jobId: "job-00000", type: "omega" });
  appendLine(path.join(runDir, "state/receipts.jsonl"), { type: "start", segment: 1, elapsedMs: 0 });
  if (stopped) appendLine(path.join(runDir, "state/receipts.jsonl"), { type: "stop", segment: 1, elapsedMs: 1, status: "PARTIAL" });
  return { runDir, target: path.join(base, "published/run-1"), home: HOME };
}

const listed = (directory) => readdirSync(directory).sort(byName);

test("copies only the listed files, with their checksums", (t) => {
  const options = setup(t);
  publishRun(options);
  assert.deepEqual(listed(options.target), [...PUBLISHED].sort(byName));
  for (const row of readFileSync(path.join(options.target, "SHA256SUMS"), "utf8").trim().split("\n")) {
    const [digest, name] = row.split("  ");
    assert.equal(sha256(readFileSync(path.join(options.target, name), "utf8")), digest);
  }
  assert.doesNotMatch(readFileSync(path.join(options.target, "night.log"), "utf8"), /^PARTIAL/);
  assert.throws(() => publishRun(options), /already exists/);
});

test("writes the chain heads of a chained run, covered by the checksums", (t) => {
  const options = setup(t);
  writeFileSync(path.join(options.runDir, "identity.json"), JSON.stringify({ runId: "run-1", config: { durationMs: 60_000, maxJobs: 0 }, chained: true }));
  for (const name of ["journal.jsonl", "receipts.jsonl"]) rmSync(path.join(options.runDir, "state", name));
  const records = openRecords(options.runDir, { chained: true });
  records.record({ type: "job.start", jobId: "job-00000" });
  records.receipt({ type: "stop", segment: 1, elapsedMs: 1, status: "PARTIAL" });
  publishRun(options);
  const read = (name) => readFileSync(path.join(options.target, name), "utf8");
  const head = (name) => JSON.parse(read(name).trim().split("\n").at(-1)).hash;
  assert.equal(read("HEADS"), ["journal.jsonl", "receipts.jsonl"].map((name) => `${head(name)}  ${name}\n`).join(""));
  assert.ok(read("SHA256SUMS").includes(`${sha256(read("HEADS"))}  HEADS\n`));
});

test("adds the repair ledger when there is one", (t) => {
  const options = setup(t);
  mkdirSync(path.join(options.runDir, "repairs"));
  appendRecord(path.join(options.runDir, "repairs/ledger.jsonl"), { type: "crew.started", segment: 1 });
  publishRun(options);
  assert.ok(existsSync(path.join(options.target, "repairs-ledger.jsonl")));
});

test("an unfinished run needs --partial and says so first", (t) => {
  const options = setup(t, { stopped: false });
  assert.throws(() => publishRun(options), /no final stop receipt/);
  assert.ok(!existsSync(options.target));
  publishRun({ ...options, partial: true });
  assert.match(readFileSync(path.join(options.target, "night.log"), "utf8"), /^PARTIAL/);
});

test("refuses private text, naming the file and the kind but not the text", (t) => {
  // Assembled here, so that no scanner takes this file for a leak.
  const cases = [
    ["a credential", ["ghp", "a".repeat(24)].join("_")],
    ["the home directory", `${HOME}/notes`],
    ["an absolute path", "/Users/someone/notes"],
    ["an absolute path", String.raw`first\n/var/folders/x`],
    ["an e-mail address", ["someone", "example.org"].join("@")],
  ];
  for (const [kind, secret] of cases) {
    const options = setup(t, { report: `found ${secret} here\n` });
    assert.throws(() => publishRun(options), (error) => error.message === `REFUSED: report.md contains ${kind}` && !error.message.includes(secret));
    assert.ok(!existsSync(options.target), kind);
  }
});
