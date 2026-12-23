import assert from "node:assert/strict";
import { it } from "node:test";
import { buildRecords, caseInput, caseSpec, checkInput, render } from "../../src/campaign.mjs";

it("regenerates exactly the same input from the same seed", () => {
  const spec = caseSpec(1, 2, 3, 100);
  assert.deepEqual(caseSpec(1, 2, 3, 100), spec);
  assert.equal(caseInput(spec), caseInput(spec));
});

it("passes its invariants across a fixed seed sample", () => {
  for (let i = 0; i < 150; i += 1) {
    const spec = caseSpec(99, 0, i, 60);
    assert.deepEqual(checkInput(spec, caseInput(spec)), [], JSON.stringify(spec));
  }
});

it("detects wrong output when the input does not match its ground truth", () => {
  const spec = { seed: 5, size: 40, format: "tap", mutation: "none", tz: "UTC" };
  const short = render(buildRecords({ ...spec, size: 39 }), "tap");
  assert.ok(checkInput(spec, short).some((f) => f.check === "counts"));
  assert.ok(checkInput({ ...spec, mutation: "truncate" }, render(buildRecords(spec), "tap")).some((f) => f.check === "malformed-is-flagged"));
});
