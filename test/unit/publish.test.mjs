// Synthetic run folders in a temporary directory. Nothing here starts a process.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// A repair crew started alone: a ledger and a night.log, no identity.json and no state/.
function crewSetup(t, { stopped = true, issue = { file: "src/x.mjs", message: "unused" } } = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), "publish-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runDir = path.join(base, "crew-1");
  const ledger = path.join(runDir, "repairs/ledger.jsonl");
  mkdirSync(path.join(runDir, "repairs"), { recursive: true });
  writeFileSync(path.join(runDir, "night.log"), "a line nobody recorded\n");
  appendRecord(ledger, { type: "crew.started", segment: 1 });
  appendRecord(ledger, { type: "repair.picked", repairId: "r1", issue });
  if (stopped) appendRecord(ledger, { type: "crew.stopped", segment: 1 });
  return { runDir, ledger, target: path.join(base, "published/crew-1"), home: HOME };
}

const published = (options, name) => readFileSync(path.join(options.target, name), "utf8");

test("publishes a finished run of the repair crew alone, with a computed log and the ledger head", (t) => {
  const options = crewSetup(t);
  assert.deepEqual(publishRun(options), ["night.log", "repairs-ledger.jsonl", "HEADS", "SHA256SUMS"]);
  assert.deepEqual(listed(options.target), ["HEADS", "SHA256SUMS", "night.log", "repairs-ledger.jsonl"].sort(byName));
  assert.match(published(options, "night.log"), /^NIGHTWATCH {2}crew-1\n[^]*chose a small one/);
  assert.doesNotMatch(published(options, "night.log"), /nobody recorded/);
  assert.equal(published(options, "repairs-ledger.jsonl"), readFileSync(options.ledger, "utf8"));
  const head = JSON.parse(published(options, "repairs-ledger.jsonl").trim().split("\n").at(-1)).hash;
  assert.equal(published(options, "HEADS"), `${head}  repairs-ledger.jsonl\n`);
  for (const name of ["night.log", "repairs-ledger.jsonl", "HEADS"]) {
    assert.ok(published(options, "SHA256SUMS").includes(`${sha256(published(options, name))}  ${name}\n`), name);
  }
});

test("an unfinished run of the crew alone needs --partial and says so first", (t) => {
  const options = crewSetup(t, { stopped: false });
  assert.throws(() => publishRun(options), /^Error: REFUSED: the run has no final crew.stopped record/);
  assert.ok(!existsSync(options.target));
  publishRun({ ...options, partial: true });
  assert.match(published(options, "night.log"), /^PARTIAL: this run has no final crew.stopped record\n/);
});

test("refuses a broken or corrupt ledger without repeating it", (t) => {
  const damages = [
    [(text) => text.replace("unused", "changed-text"), "REFUSED: the repair ledger chain is broken"],
    [(text) => `changed-text\n${text}`, "REFUSED: the repair ledger is corrupt"],
  ];
  for (const [damage, message] of damages) {
    const options = crewSetup(t);
    writeFileSync(options.ledger, damage(readFileSync(options.ledger, "utf8")));
    assert.throws(() => publishRun({ ...options, partial: true }), { message });
    assert.ok(!existsSync(options.target));
  }
});

test("refuses a credential in the ledger of the crew alone, without repeating it", (t) => {
  const secret = ["ghp", "a".repeat(24)].join("_");
  const options = crewSetup(t, { issue: { file: "src/x.mjs", message: secret } });
  assert.throws(() => publishRun(options), { message: "REFUSED: repairs-ledger.jsonl contains a credential" });
  assert.ok(!existsSync(options.target));
});

test("a folder with neither identity nor ledger, or with state/ but no identity, is no run", (t) => {
  const bare = crewSetup(t);
  rmSync(bare.ledger);
  const damaged = crewSetup(t);
  mkdirSync(path.join(damaged.runDir, "state"));
  for (const options of [bare, damaged]) assert.throws(() => publishRun(options), { message: "REFUSED: no such run" });
});

test("a chained night with a crew keeps the ledger in its place and out of HEADS", (t) => {
  const options = setup(t);
  writeFileSync(path.join(options.runDir, "identity.json"), JSON.stringify({ runId: "run-1", config: { durationMs: 60_000, maxJobs: 0 }, chained: true }));
  for (const name of ["journal.jsonl", "receipts.jsonl"]) rmSync(path.join(options.runDir, "state", name));
  const records = openRecords(options.runDir, { chained: true });
  records.record({ type: "job.start", jobId: "job-00000" });
  records.receipt({ type: "stop", segment: 1, elapsedMs: 1, status: "PARTIAL" });
  mkdirSync(path.join(options.runDir, "repairs"));
  appendRecord(path.join(options.runDir, "repairs/ledger.jsonl"), { type: "crew.started", segment: 1 });
  const names = ["night.log", "report.md", "journal.jsonl", "receipts.jsonl", "events.jsonl", "repairs-ledger.jsonl", "HEADS", "SHA256SUMS"];
  assert.deepEqual(publishRun(options), names);
  assert.doesNotMatch(published(options, "HEADS"), /ledger/);
});

test("an unfinished run needs --partial and says so first", (t) => {
  const options = setup(t, { stopped: false });
  assert.throws(() => publishRun(options), /no final stop receipt/);
  assert.ok(!existsSync(options.target));
  publishRun({ ...options, partial: true });
  assert.match(readFileSync(path.join(options.target, "night.log"), "utf8"), /^PARTIAL/);
});

const HALF = '{"type":"cut-off-marker';

// Every published .jsonl line parses, and SHA256SUMS fits every file.
function assertWhole(options) {
  for (const name of listed(options.target).filter((n) => n.endsWith(".jsonl"))) {
    const text = published(options, name);
    assert.ok(text === "" || text.endsWith("\n"), name);
    for (const row of text.split("\n").slice(0, -1)) assert.doesNotThrow(() => JSON.parse(row), name);
  }
  for (const name of listed(options.target).filter((n) => n !== "SHA256SUMS")) {
    assert.ok(published(options, "SHA256SUMS").includes(`${sha256(published(options, name))}  ${name}\n`), name);
  }
}

test("leaves a half last line of an unfinished crew ledger out and says so", (t) => {
  const options = crewSetup(t, { stopped: false });
  const complete = readFileSync(options.ledger, "utf8");
  appendFileSync(options.ledger, HALF);
  const before = readFileSync(options.ledger);
  publishRun({ ...options, partial: true });
  assertWhole(options);
  assert.equal(published(options, "repairs-ledger.jsonl"), complete);
  const [first] = published(options, "night.log").split("\n");
  assert.equal(first, "PARTIAL: this run has no final crew.stopped record; a half-written last line was left out of repairs-ledger.jsonl");
  assert.doesNotMatch(published(options, "night.log"), /cut-off-marker/);
  assert.deepEqual(readFileSync(options.ledger), before);
});

test("leaves a half last line of an unfinished chained night journal out and says so", (t) => {
  const options = setup(t, { stopped: false });
  writeFileSync(path.join(options.runDir, "identity.json"), JSON.stringify({ runId: "run-1", config: { durationMs: 60_000, maxJobs: 0 }, chained: true }));
  for (const name of ["journal.jsonl", "receipts.jsonl"]) rmSync(path.join(options.runDir, "state", name));
  const records = openRecords(options.runDir, { chained: true });
  records.record({ type: "job.start", jobId: "job-00000" });
  records.receipt({ type: "start", segment: 1, elapsedMs: 0 });
  const journal = path.join(options.runDir, "state/journal.jsonl");
  const complete = readFileSync(journal, "utf8");
  appendFileSync(journal, HALF);
  const before = readFileSync(journal);
  publishRun({ ...options, partial: true });
  assertWhole(options);
  assert.equal(published(options, "journal.jsonl"), complete);
  assert.ok(published(options, "HEADS").includes(`${JSON.parse(complete.trim()).hash}  journal.jsonl\n`));
  const [first] = published(options, "night.log").split("\n");
  assert.equal(first, "PARTIAL: this run has no final stop receipt; a half-written last line was left out of journal.jsonl");
  assert.doesNotMatch(published(options, "night.log"), /cut-off-marker/);
  assert.deepEqual(readFileSync(journal), before);
});

test("refuses a finished run with a half line, naming the file", (t) => {
  const night = setup(t);
  const crew = crewSetup(t);
  const cases = [
    [night, path.join(night.runDir, "state/journal.jsonl"), "journal.jsonl"],
    [crew, crew.ledger, "repairs-ledger.jsonl"],
  ];
  for (const [options, file, name] of cases) {
    appendFileSync(file, HALF);
    for (const partial of [false, true]) {
      assert.throws(() => publishRun({ ...options, partial }), { message: `REFUSED: ${name} ends in a half-written line` });
    }
    assert.ok(!existsSync(options.target), name);
  }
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
