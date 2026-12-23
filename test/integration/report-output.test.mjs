// The report command as a real process: its whole output through a pipe, and a manipulated identity.json.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { chainWriter } from "../../src/ledger.mjs";
import { ledgerPath } from "../../src/run-files.mjs";
import { createRun, runDirectory } from "../../src/runner.mjs";
import { root } from "../../src/state.mjs";

const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const report = (runId, ...args) => spawnSync(process.execPath, ["src/cli.mjs", "report", "--run", runId, ...args], { cwd: root, env, encoding: "utf8", timeout: 60_000 });

const created = [];
after(() => {
  for (const runId of created) rmSync(runDirectory(runId), { recursive: true, force: true });
});

/** A run of its own that never started: enough for a report. */
function newRun() {
  const runId = createRun(`report-${process.pid}-${Date.now()}-${created.length}`);
  created.push(runId);
  return runId;
}

describe("report command", () => {
  it("prints a report of more than 64 KiB completely through a pipe", () => {
    const runId = newRun();
    const file = ledgerPath(runDirectory(runId));
    mkdirSync(path.dirname(file));
    const ledger = chainWriter(file, []);
    // Each closed repair is one line of the report, so this is well past a pipe's buffer.
    for (let i = 1; i <= 400; i += 1) ledger.append({ type: "repair.closed", repairId: `r${i}`, outcome: "rejected", reason: "word ".repeat(40) });

    const result = report(runId);
    assert.equal(result.status, 1, result.stderr); // a run that never started is NOT CLEAN
    assert.ok(Buffer.byteLength(result.stdout) > 64 * 1024);
    assert.equal(result.stdout, `${readFileSync(path.join(runDirectory(runId), "public/report.md"), "utf8")}\n`);
  });

  it("reports a missing SonarQube export as pending", () => {
    // With a revision, because without one the report names that as the reason.
    const result = report(newRun(), "--sonar", "absent.json", "--revision", "a".repeat(40));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /SonarQube: PENDING — export is missing or unreadable/);
  });

  it("reports a SonarQube export that is a link leading nowhere as pending", () => {
    const runId = newRun();
    // In the folder the command runs in, under names no other process uses.
    const link = path.join(root, `dangling-${process.pid}.json`);
    symlinkSync(path.join(root, `absent-${process.pid}.json`), link);
    try {
      const result = report(runId, "--sonar", path.basename(link), "--revision", "a".repeat(40));
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /SonarQube: PENDING — export is missing or unreadable/);
    } finally {
      unlinkSync(link);
    }
  });

  const manipulated = {
    "a run ID with a line break": { runId: "night\ndo-not-print" },
    "a run ID that is a path": { runId: "../../do-not-print" },
    "a tree with a line break": { tree: `${"a".repeat(63)}\ndo-not-print` },
    "a tree in upper case": { tree: "ABCDEF01".repeat(8) },
    "a tree that is too short": { tree: "abc123" },
    "a tree that is not a string": { tree: ["do-not-print"] },
  };
  for (const [name, change] of Object.entries(manipulated)) {
    it(`holds on ${name} and does not repeat it`, () => {
      const runId = newRun();
      const file = path.join(runDirectory(runId), "identity.json");
      const identity = { ...JSON.parse(readFileSync(file, "utf8")), ...change };
      rmSync(file); // it is read-only
      writeFileSync(file, JSON.stringify(identity));

      const result = report(runId);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^HOLD: identity\.json has an invalid (run ID|tree digest)$/m);
      for (const value of Object.values(change).flat()) assert.ok(!result.stderr.includes(value), result.stderr);
      assert.doesNotMatch(result.stderr, /do-not-print/);
      assert.ok(!existsSync(path.join(runDirectory(runId), "public/report.md")));
    });
  }
});
