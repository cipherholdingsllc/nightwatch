// Limits and suite results. Only tiny injected limits are waited for; no suite is started.
import assert from "node:assert/strict";
import os from "node:os";
import { describe, it } from "node:test";
import { CHILD_LIMIT_MS, childLimitMs, SUITE_CHILD_LIMIT_MS, SUITE_LIMIT_MS } from "../../src/limits.mjs";
import { runTests, SUITE_OVERFLOWED, SUITE_TIMED_OUT, suiteResult } from "../../src/suite.mjs";

const PASSING = "TAP version 13\nok 1 - adds\n1..1\n";
const FAILING = "TAP version 13\nnot ok 1 - adds\n1..1\n";
const SHAPE = ["status", "measured", "inputsSha256", "failures"];
const result = (run) => suiteResult({ kind: "suite" }, ["test/unit/a.test.mjs"], { output: PASSING, code: 0, overflow: false, timedOut: false, ...run });

describe("task limits", () => {
  it("gives only the suite the long limit, and runChild more than the worker", () => {
    assert.equal(SUITE_LIMIT_MS, 300_000);
    assert.equal(childLimitMs({ kind: "suite" }), SUITE_CHILD_LIMIT_MS);
    assert.equal(SUITE_CHILD_LIMIT_MS, 330_000);
    for (const kind of ["cases", "control"]) assert.equal(childLimitMs({ kind }), CHILD_LIMIT_MS);
    assert.equal(CHILD_LIMIT_MS, 120_000);
  });
});

describe("suite result", () => {
  it("keeps the recorded shape when no limit was hit", () => {
    for (const run of [{}, { output: FAILING, code: 1 }, { output: "", code: 1 }]) assert.deepEqual(Object.keys(result(run)), SHAPE);
  });

  it("names the limit that was hit", () => {
    const late = result({ code: null, timedOut: true });
    assert.deepEqual([late.status, late.reason], ["inconclusive", SUITE_TIMED_OUT]);
    const loud = result({ overflow: true });
    assert.deepEqual([loud.status, loud.reason], ["inconclusive", SUITE_OVERFLOWED]);
  });
});

describe("running the tests", () => {
  const run = (script, options) => runTests(["-e", script], { cwd: os.tmpdir(), env: process.env, limitMs: 60_000, ...options });

  it("stops a run at its injected time limit", async () => {
    const { code, timedOut } = await run("setInterval(() => {}, 1000)", { limitMs: 100 });
    assert.deepEqual([code, timedOut], [null, true]);
  });

  it("notes output beyond its injected size", async () => {
    const { overflow, timedOut } = await run("process.stdout.write('x'.repeat(100))", { maxOutput: 10 });
    assert.deepEqual([overflow, timedOut], [true, false]);
  });

  it("reports neither for a run that finishes", async () => {
    assert.deepEqual(await run("process.stdout.write('done')"), { output: "done", code: 0, overflow: false, timedOut: false });
  });
});
