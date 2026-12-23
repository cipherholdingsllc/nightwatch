// A small temporary tree and hand-written ledger records.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { dependents, impactOf, importGraph, traceRepair } from "../../src/graph.mjs";

const temporary = mkdtempSync(path.join(os.tmpdir(), "nightwatch-graph-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
const tree = path.join(temporary, "tree");

const files = {
  "src/a.mjs": 'import { b } from "./b.mjs";\nimport path from "node:path";\n',
  "src/b.mjs": 'export { a } from "./a.mjs";\n',
  "src/c.mjs": 'import "./b.mjs";\nimport x from "some-package";\nimport "../../outside.mjs";\n',
  "src/lone.mjs": "export const lone = 1;\n",
  "test/unit/c.test.mjs": 'const c = await import("../../src/c.mjs");\n',
  "test/unit/lone.test.mjs": 'import { lone } from "../../src/lone.mjs";\n',
};
for (const [name, source] of Object.entries(files)) {
  mkdirSync(path.dirname(path.join(tree, name)), { recursive: true });
  writeFileSync(path.join(tree, name), source);
}
symlinkSync(path.join(tree, "src"), path.join(tree, "test/linked"));

const A = "a".repeat(40);
const B = "b".repeat(40);
const record = (type, fields) => ({ repairId: "r1", type, ...fields });
const picked = record("repair.picked", { issueDigest: "issue", base: "base" });
const fixed = (commit) => record("fix.finished", { round: 1, commit, patchDigest: "patch" });
const checked = (commit) => record("checks.finished", { commit, tests: "passed", exam: "passed" });
const pushed = (commit) => record("branch.pushed", { commit, branch: "nightwatch/issue-1" });
const opened = record("pull.opened", { commit: A, number: 7 });
const gate = (commit, status = "passed") => record("gate.observed", { commit, status });
const closed = record("repair.closed", { outcome: "ready", reason: "passed" });
const complete = [picked, fixed(A), checked(A), pushed(A), opened, gate(A), closed];

describe("import graph", () => {
  it("reads relative imports and never follows a symlink", () => {
    const graph = importGraph(tree);
    assert.deepEqual([...graph.keys()], Object.keys(files));
    assert.deepEqual(graph.get("src/a.mjs"), ["src/b.mjs"]);
    assert.deepEqual(graph.get("src/c.mjs"), ["src/b.mjs"]);
    assert.deepEqual(graph.get("test/unit/c.test.mjs"), ["src/c.mjs"]);
    assert.equal(importGraph(tree, ["test/linked", ".."]).size, 0);
  });

  it("finds dependents through a cycle, and their tests", () => {
    const affected = ["src/a.mjs", "src/b.mjs", "src/c.mjs", "test/unit/c.test.mjs"];
    assert.deepEqual(dependents(importGraph(tree), ["src/a.mjs"]), affected);
    assert.deepEqual(impactOf(tree, ["./src/a.mjs"]), { changed: ["src/a.mjs"], affected, tests: ["test/unit/c.test.mjs"] });
    assert.throws(() => impactOf(tree, ["../outside.mjs"]), /HOLD/);
  });
});

describe("repair trace", () => {
  it("is complete when every link agrees", () => {
    const other = { ...gate(B), repairId: "r2" };
    assert.deepEqual(traceRepair([...complete, other], "r1"), { complete: true, path: complete, missing: [] });
  });

  it("follows a second round back to the earlier pull request", () => {
    const records = [picked, fixed(A), checked(A), pushed(A), opened, gate(A, "failed"), fixed(B), checked(B), pushed(B), gate(B), closed];
    const trace = traceRepair(records, "r1");
    assert.deepEqual(trace.missing, []);
    assert.deepEqual(trace.path, [picked, records[6], records[7], records[8], opened, records[9], closed]);
  });

  it("is not complete with a gate for another commit", () => {
    const trace = traceRepair(complete.with(5, gate(B)), "r1");
    assert.equal(trace.complete, false);
    assert.ok(trace.missing.includes("gate.observed is not for the pushed commit"));
  });

  it("is not complete with any record missing", () => {
    for (let index = 0; index < complete.length; index += 1) {
      assert.equal(traceRepair(complete.toSpliced(index, 1), "r1").complete, false, complete[index].type);
    }
    assert.equal(traceRepair(complete, "unknown").complete, false);
  });
});
