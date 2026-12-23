import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createGitHub } from "../../src/github.mjs";

const commit = "a".repeat(40);
const check = (id, extra = {}) => ({ id, app: { slug: "sonarqubecloud" }, head_sha: commit, status: "completed", conclusion: "success", output: { title: "Quality Gate", annotations_count: 0 }, ...extra });

/** A GitHub whose every `gh api` call gets the next prepared answer. */
function fake(...answers) {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    const answer = answers.shift();
    return { code: 0, stdout: typeof answer === "string" ? answer : JSON.stringify(answer), stderr: "", timedOut: false, truncated: false };
  };
  return { calls, github: createGitHub({ repository: "org/repo", baseBranch: "main", run }) };
}

const gateOf = (...runs) => fake({ total_count: runs.length, check_runs: runs }).github.gate(commit);

describe("gate", () => {
  const cases = [
    ["ignores another app's green check", [check(1, { app: { slug: "other" } })], "pending"],
    ["ignores a check for another commit", [check(1, { head_sha: "b".repeat(40) })], "pending"],
    ["treats in_progress as pending", [check(1, { status: "in_progress", conclusion: null })], "pending"],
    ["treats neutral as unknown", [check(1, { conclusion: "neutral" })], "unknown"],
    ["passes on success", [check(1)], "passed"],
    ["fails on cancelled", [check(1, { conclusion: "cancelled" })], "failed"],
    ["lets the newest run win", [check(2, { conclusion: "failure" }), check(1)], "failed"],
  ];
  for (const [name, runs, expected] of cases) {
    it(name, async () => {
      assert.equal((await gateOf(...runs)).status, expected);
    });
  }

  it("reads annotations only when the run reports some", async () => {
    const { github, calls } = fake({ check_runs: [check(7, { output: { annotations_count: 1 } })] }, [{ path: "src/a.mjs" }]);
    const gate = await github.gate(commit);
    assert.equal(gate.checkId, 7);
    assert.deepEqual(gate.annotations, [{ path: "src/a.mjs" }]);
    assert.equal(calls[1].args[1], "repos/org/repo/check-runs/7/annotations?per_page=50");
  });

  it("throws on strange answers", async () => {
    for (const answer of ["not json", {}, { check_runs: "x" }, { check_runs: [null] }, { total_count: 101, check_runs: [] }]) {
      await assert.rejects(fake(answer).github.gate(commit), /GitHub/);
    }
  });
});

describe("pull requests", () => {
  const pull = { number: 4, html_url: "https://github.com/org/repo/pull/4", state: "open", head: { ref: "crew/x", sha: commit, repo: { full_name: "org/repo" } }, base: { ref: "main" } };
  const shape = { number: 4, url: pull.html_url, commit };

  it("finds only a pull request from the same repository and base", async () => {
    const fork = { ...pull, head: { ...pull.head, repo: { full_name: "someone/repo" } } };
    assert.equal(await fake([fork, { ...pull, base: { ref: "dev" } }]).github.findPull("crew/x"), undefined);
    assert.deepEqual(await fake([fork, pull]).github.findPull("crew/x"), shape);
  });

  it("counts only open nightwatch/ branches of this repository into the base", async () => {
    const from = (ref, full_name = "org/repo") => ({ ...pull, head: { ref, sha: commit, repo: { full_name } } });
    const ours = from("nightwatch/r001");
    const others = [from("nightwatch/x", "someone/repo"), from("crew/x"), { ...ours, base: { ref: "dev" } }, { ...ours, state: "closed" }, { ...ours, head: { ...ours.head, repo: null } }];
    const { github, calls } = fake([ours, from("nightwatch/r002", "Org/Repo"), ...others]);
    assert.equal(await github.openPullCount(), 2);
    assert.equal(calls[0].args[1], "repos/org/repo/pulls?state=open&base=main&per_page=100");
  });

  it("does not count a full page or a strange answer", async () => {
    assert.equal(await fake(Array(99).fill(pull)).github.openPullCount(), 0);
    await assert.rejects(fake(Array(100).fill(pull)).github.openPullCount(), /GitHub: too many/);
    for (const answer of ["not json", {}, [null], [{}], [{ ...pull, head: { ref: "nightwatch/x" } }]]) {
      await assert.rejects(fake(answer).github.openPullCount(), /GitHub/);
    }
  });

  it("sends a new pull request through stdin", async () => {
    const { github, calls } = fake(pull);
    assert.deepEqual(await github.openPull({ branch: "crew/x", title: "t", body: "$(rm -rf /)" }), shape);
    assert.deepEqual(calls[0].args.slice(-2), ["--input", "-"]);
    assert.equal(JSON.parse(calls[0].options.input).body, "$(rm -rf /)");
    assert.equal(calls[0].command, "gh");
  });

  it("reads the base commit and refuses anything else", async () => {
    assert.equal(await fake({ ref: "refs/heads/main", object: { sha: commit } }).github.baseCommit(), commit);
    await assert.rejects(fake([{ ref: "refs/heads/main-2" }]).github.baseCommit(), /GitHub/);
  });

  it("has no operation beyond reading and opening", () => {
    assert.deepEqual(Object.keys(fake().github).sort((a, b) => a.localeCompare(b)), ["baseCommit", "findPull", "gate", "openPull", "openPullCount"]);
  });
});
