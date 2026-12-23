import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runsIn } from "../../src/runner.mjs";

test("only folders with a usable run ID and an identity are listed as runs", (t) => {
  const runsRoot = mkdtempSync(path.join(os.tmpdir(), "runs-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  for (const name of ["night-1", "published", "Published", ".hidden", "has space", "a".repeat(65)]) {
    mkdirSync(path.join(runsRoot, name), { recursive: true });
    writeFileSync(path.join(runsRoot, name, "identity.json"), "{}");
  }
  mkdirSync(path.join(runsRoot, "night-2"));
  assert.deepEqual(runsIn(runsRoot), ["night-1"]);
  assert.deepEqual(runsIn(path.join(runsRoot, "absent")), []);
});
