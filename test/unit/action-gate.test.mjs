import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decide } from "../../src/action-gate.mjs";

const config = { repository: "owner/name", baseBranch: "main" };
const read = { kind: "read", repository: "owner/name", evidence: ["issue 1"] };
const push = { ...read, kind: "push-branch", branch: "nightwatch/issue-1", commit: "a".repeat(40), undo: "delete the branch" };
const pull = { ...push, kind: "open-pull-request", undo: "close the pull request" };

const cases = [
  ["read", read, "allow"],
  ["push", push, "allow"],
  ["pull request", pull, "allow"],
  ["explicit force false", { ...push, force: false }, "allow"],
  ["merge", { ...read, kind: "merge" }, "pause"],
  ["delete branch", { ...read, kind: "delete-branch" }, "pause"],
  ["change settings", { ...read, kind: "change-settings" }, "pause"],
  ["publish", { ...read, kind: "publish" }, "pause"],
  ["main as a branch", { ...push, branch: "main" }, "block"],
  ["another prefix", { ...push, branch: "feature/issue-1" }, "block"],
  ["short branch name", { ...push, branch: "nightwatch/ab" }, "block"],
  ["force", { ...push, force: true }, "block"],
  ["force as text", { ...push, force: "true" }, "block"],
  ["wrong repository", { ...read, repository: "owner/other" }, "block"],
  ["merge in the wrong repository", { ...read, kind: "merge", repository: "owner/other" }, "block"],
  ["missing evidence", { ...read, evidence: undefined }, "block"],
  ["empty evidence", { ...read, evidence: [] }, "block"],
  ["blank evidence", { ...read, evidence: [" "] }, "block"],
  ["missing branch", { ...push, branch: undefined }, "block"],
  ["short commit", { ...push, commit: "abc" }, "block"],
  ["missing undo", { ...pull, undo: "" }, "block"],
  ["unknown kind", { ...read, kind: "deploy" }, "block"],
  ["prototype name as kind", { ...read, kind: "toString" }, "block"],
  ["no action", undefined, "block"],
];

describe("action gate", () => {
  for (const [name, action, expected] of cases) {
    it(`${expected}s: ${name}`, () => {
      const result = decide(action, config);
      assert.equal(result.verdict, expected);
      assert.ok(result.reasons.length > 0);
      assert.ok(Object.isFrozen(result) && Object.isFrozen(result.reasons));
    });
  }

  it("blocks when the configuration is missing or the base branch is the target", () => {
    assert.equal(decide(read, undefined).verdict, "block");
    assert.equal(decide(push, { repository: "owner/name" }).verdict, "block");
    assert.equal(decide(push, { ...config, baseBranch: push.branch }).verdict, "block");
  });
});
