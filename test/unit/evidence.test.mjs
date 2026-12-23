import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { classify } from "../../src/agents.mjs";
import { sonarStatus } from "../../src/sonar.mjs";
import { acquireLock, appendLine, readLines, readSealed, treeHash, writeSealed } from "../../src/state.mjs";
import { summarize } from "../../src/summarize.mjs";

const directory = mkdtempSync(path.join(os.tmpdir(), "nightwatch-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
const file = (name) => path.join(directory, name);

describe("durable state", () => {
  it("discards only a torn final journal record", () => {
    appendLine(file("j"), { type: "a" });
    appendFileSync(file("j"), '{"type":"torn');
    assert.deepEqual(readLines(file("j"), { repair: true }).map((e) => e.type), ["a"]);
    appendLine(file("j"), { type: "b" });
    assert.equal(readLines(file("j")).length, 2);
    appendFileSync(file("j"), 'damaged\n{"type":"c"}\n');
    assert.throws(() => readLines(file("j")), /HOLD/);
  });

  it("reports missing and altered results", () => {
    assert.equal(readSealed(file("none")).state, "missing");
    writeSealed(file("r"), { n: 1 });
    assert.equal(readSealed(file("r")).state, "valid");
    writeFileSync(file("r"), '{"digest":"x","body":{"n":2}}');
    assert.equal(readSealed(file("r")).state, "stale");
  });

  it("allows one writer and takes over only from a dead one", () => {
    const release = acquireLock(directory);
    assert.throws(() => acquireLock(directory), /HOLD/);
    release();
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(file("writer.lock"), String(dead));
    acquireLock(directory)();
  });

  it("changes the tree identity when source changes", () => {
    writeFileSync(file("package.json"), "{}");
    const before = treeHash(directory);
    writeFileSync(file("package.json"), "{ }");
    assert.notEqual(treeHash(directory), before);
  });
});

describe("verification verdicts", () => {
  const failure = { signature: "s", testId: "t" };
  const observed = { status: "ok", failures: [{ unit: {}, failures: [failure] }] };
  const again = { status: "ok", failures: [{ failures: [failure] }] };
  const passed = { status: "ok", failures: [] };
  const other = { status: "ok", failures: [{ failures: [{ signature: "z" }] }] };
  const verdict = async (reruns) => (await classify(observed, async ({ attempt }) => reruns[attempt - 1])).verdicts[0].verdict;

  it("separates reproducible, intermittent and inconclusive", async () => {
    assert.equal(await verdict([again, again, again]), "reproducible");
    assert.equal(await verdict([again, passed, again]), "intermittent");
    assert.equal(await verdict([passed, passed, passed]), "intermittent");
    assert.equal(await verdict([again, { status: "inconclusive", failures: [] }, again]), "inconclusive");
    assert.equal(await verdict([other, passed, passed]), "inconclusive");
  });

  it("calls a run clean only when the task itself completed", async () => {
    assert.equal((await classify(passed, null)).outcome, "clean-sample");
    assert.equal((await classify({ status: "inconclusive", failures: [] }, null)).outcome, "inconclusive");
  });
});

describe("SonarQube export", () => {
  const revision = "a".repeat(40);
  const now = Date.parse("2026-05-01T12:00:00Z");
  const write = (body) => {
    writeFileSync(file("sonar.json"), JSON.stringify(body));
    return sonarStatus(file("sonar.json"), revision, now);
  };
  const good = { revision, analyzedAt: "2026-05-01T10:00:00Z", issues: [{ severity: "MAJOR" }] };

  it("reads PENDING for missing, wrong-revision or stale evidence", () => {
    assert.equal(sonarStatus(undefined, revision).status, "PENDING");
    assert.equal(sonarStatus(file("absent"), revision).status, "PENDING");
    assert.equal(write({ ...good, revision: "b".repeat(40) }).status, "PENDING");
    assert.equal(write({ ...good, analyzedAt: "2026-04-01T00:00:00Z" }).status, "PENDING");
    assert.equal(write({ ...good, issues: undefined }).status, "PENDING");
  });

  it("reports counts for matching evidence without a verdict", () => {
    assert.deepEqual(write(good), { status: "REPORTED", revision, findings: 1, bySeverity: { MAJOR: 1 } });
  });
});

it("summarizes a real failing node --test run with a stable signature", () => {
  writeFileSync(file("fail.test.mjs"), 'import { it } from "node:test"; import assert from "node:assert/strict"; it("breaks", () => assert.equal(1, 2));');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = () => summarize(spawnSync(process.execPath, ["--test", "--test-reporter=tap", file("fail.test.mjs")], { env, encoding: "utf8" }).stdout);
  const first = run();
  assert.equal(first.status, "ok", first.problems.join());
  assert.deepEqual(first.counts, { total: 1, pass: 0, fail: 1, skip: 0 });
  assert.equal(first.groups[0].errorType, "AssertionError");
  assert.equal(run().groups[0].signature, first.groups[0].signature);
});
