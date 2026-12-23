// A real worker process replays a cases unit with run-local scratch supplied at dispatch.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { dispatchTask, runChild } from "../../src/agents.mjs";
import { caseSpec } from "../../src/campaign.mjs";

it("replays a cases unit that carries no scratch of its own", async () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "nightwatch-replay-"));
  try {
    const unit = { kind: "cases", cases: [caseSpec(1, 0, 0, 20)], concurrency: 1 };
    const result = await runChild(dispatchTask(unit, scratch));
    assert.equal(result.status, "ok", result.reason);
    assert.equal(result.measured.cases, 1);
    assert.deepEqual(readdirSync(scratch), []);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
