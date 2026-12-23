import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { appendRecord, readLedger } from "../../src/ledger.mjs";
import { mergePull } from "../../src/merge.mjs";

const COMMIT = "b".repeat(40);
const CONFIG = { repository: "owner/name", baseBranch: "main" };
const SOURCE = fileURLToPath(new URL("../../src", import.meta.url));
const MERGE_COMMAND = /["'`]pr["'`]\s*,\s*["'`]merge["'`]|\bpr merge\b|\/merge["'`?]|mergePullRequest|enablePullRequestAutoMerge/;

// Plain string work, so that no input can make the search take super-linear time.
const quotedParts = (line) => line.split(/["'`]/).slice(1, -1);
const refersToMerge = (line) => quotedParts(line).some((part) => part.endsWith("/merge.mjs"));
const isImport = (line) => line.includes("import") || line.includes("from");
const importsMerge = (text) => text.split("\n").some((line) => isImport(line) && refersToMerge(line));

function readyLedger(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "merge-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "ledger.jsonl");
  const events = [
    { type: "repair.picked", issueDigest: "i1", base: "a".repeat(40) },
    { type: "fix.started", round: 1, attempt: 1 },
    { type: "fix.finished", round: 1, commit: COMMIT, patchDigest: "p1" },
    { type: "checks.finished", commit: COMMIT, tests: "passed", exam: "passed" },
    { type: "branch.pushed", commit: COMMIT, branch: "nightwatch/r001-abcd1234" },
    { type: "pull.opened", commit: COMMIT, number: 7 },
    { type: "gate.observed", commit: COMMIT, status: "passed" },
    { type: "repair.closed", outcome: "ready", reason: "ready" },
  ];
  for (const event of events) appendRecord(file, { repairId: "r001-abcd1234", ...event });
  return file;
}

function attempt(ledger, { pull = {}, gate = "passed", typed = "7", tty = true } = {}) {
  const calls = [];
  const answer = { number: 7, state: "open", base: { ref: "main" }, head: { sha: COMMIT }, ...pull };
  const deps = {
    ledger,
    input: { isTTY: tty },
    output: { isTTY: tty, write() {} },
    gh: "fake-gh",
    async run(command, args) {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify(answer), stderr: "" };
    },
    github: { gate: async () => ({ status: gate }) },
    ask: async () => typed,
  };
  return { calls, result: mergePull({ runId: "test-run", number: 7, config: CONFIG, deps }) };
}

const merged = (calls) => calls.filter((args) => args[0] === "pr");

test("a confirmed, verified pull request is merged for exactly that commit", async (t) => {
  const file = readyLedger(t);
  const before = readLedger(file).length;
  const { calls, result } = attempt(file);
  await result;
  assert.deepEqual(merged(calls), [["pr", "merge", "7", "--repo", "owner/name", "--squash", "--match-head-commit", COMMIT]]);
  assert.equal(readLedger(file).length, before);
});

test("any doubt refuses to merge", async (t) => {
  const file = readyLedger(t);
  const doubts = [
    { tty: false },
    { typed: "8" },
    { gate: "pending" },
    { gate: "unknown" },
    { pull: { state: "closed" } },
    { pull: { base: { ref: "other" } } },
    { pull: { head: { sha: "c".repeat(40) } } },
  ];
  for (const doubt of doubts) {
    const { calls, result } = attempt(file, doubt);
    await assert.rejects(result, /REFUSED/, JSON.stringify(doubt));
    assert.deepEqual(merged(calls), []);
  }
});

test("a missing ledger refuses to merge", async () => {
  const { calls, result } = attempt(path.join(os.tmpdir(), "no-such-ledger.jsonl"));
  await assert.rejects(result, /REFUSED/);
  assert.deepEqual(calls, []);
});

test("only merge.mjs can merge and nothing imports it", () => {
  const files = readdirSync(SOURCE, { recursive: true }).filter((name) => name.endsWith(".mjs"));
  const holding = (matches) => files.filter((name) => matches(readFileSync(path.join(SOURCE, name), "utf8")));
  assert.deepEqual(holding((text) => MERGE_COMMAND.test(text)), ["merge.mjs"]);
  assert.deepEqual(holding(importsMerge), []);
});
