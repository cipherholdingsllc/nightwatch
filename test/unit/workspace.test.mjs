import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createWorkspace } from "../../src/workspace.mjs";

const made = [];
after(() => made.forEach((directory) => rmSync(directory, { recursive: true, force: true })));

// A fixed path keeps another "git" on PATH from being run; the plain name is the last resort.
const FIXED_GITS = ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"];
const GIT = FIXED_GITS.find((file) => existsSync(file)) ?? "git";
const git = (cwd, ...args) => execFileSync(GIT, ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const node = (code) => [process.execPath, "-e", code];
const BRANCH = "nightwatch/repair-one";

function setup({ checks = [node("process.exit(0)")], checkTimeoutMs = 10_000 } = {}) {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "nightwatch-workspace-")));
  made.push(base);
  const source = path.join(base, "source");
  const remote = path.join(base, "remote.git");
  mkdirSync(path.join(source, "src"), { recursive: true });
  git(base, "init", "--bare", "-b", "main", remote);
  git(source, "init", "-b", "main");
  git(source, "config", "user.name", "Test Person");
  git(source, "config", "user.email", "test@example.invalid");
  writeFileSync(path.join(source, ".gitignore"), "node_modules/\nruns/\n*.log\n");
  writeFileSync(path.join(source, "src/a.mjs"), "export const a = 1;\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "start");
  git(source, "push", remote, "main");
  const directory = path.join(source, "runs/r/repairs/work/one");
  const config = { repository: "owner/name", baseBranch: "main", editable: ["src/"], checks, checkTimeoutMs, limits: { maxFiles: 3, maxLines: 220 } };
  const workspace = createWorkspace({ directory, source, remoteUrl: remote, config });
  return { base, source, remote, directory, config, workspace, start: git(source, "rev-parse", "HEAD") };
}

async function committed(fixture) {
  const { workspace, directory, start } = fixture;
  await workspace.prepare({ branch: BRANCH, start });
  writeFileSync(path.join(directory, "src/a.mjs"), "export const a = 2;\n");
  writeFileSync(path.join(directory, "src/b.mjs"), "export const b = 2;\n");
  const seen = await workspace.inspect();
  assert.deepEqual(seen.reasons, []);
  return workspace.commit({ message: "Repair one issue", files: seen.files });
}

const remoteBranch = ({ remote }) => git(remote, "rev-parse", `refs/heads/${BRANCH}`);

test("the workspace must lie inside runs/", () => {
  const { source, base, config, remote } = setup();
  for (const directory of [base, source, path.join(source, "src"), path.join(source, "runs"), path.join(source, "runs/../src")]) {
    assert.throws(() => createWorkspace({ directory, source, remoteUrl: remote, config }), /inside runs/);
  }
});

test("a repair is prepared, inspected, committed, checked and pushed once", async () => {
  const fixture = setup();
  const { workspace, directory, source, start } = fixture;
  const commit = await committed(fixture);
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.equal(git(directory, "log", "-1", "--format=%an"), "Test Person");
  const checks = await workspace.runChecks({});
  assert.equal(checks.status, "passed");
  assert.equal(checks.results.length, 1);
  const request = { branch: BRANCH, commit, repairId: "one" };
  assert.deepEqual(await workspace.push(request), { pushed: true, already: false });
  assert.deepEqual(await workspace.push(request), { pushed: false, already: true });
  assert.equal(remoteBranch(fixture), commit);
  assert.equal(git(source, "rev-parse", "HEAD"), start);

  // A second round starts from the pushed commit, which the source does not have.
  await workspace.prepare({ branch: BRANCH, start: commit });
  assert.equal(git(directory, "rev-parse", "HEAD"), commit);
  await workspace.remove();
  assert.equal(existsSync(directory), false);
});

test("inspect refuses changes outside the editable paths and ignored files", async () => {
  const { workspace, directory, start } = setup();
  await workspace.prepare({ branch: BRANCH, start });
  writeFileSync(path.join(directory, "other.mjs"), "export const x = 1;\n");
  writeFileSync(path.join(directory, "src/hidden.log"), "x\n");
  const seen = await workspace.inspect();
  assert.equal(seen.ok, false);
  assert.ok(seen.reasons.includes("a path is outside the editable paths"));
  assert.ok(seen.reasons.includes("ignored files were created"));
});

test("changed git settings stop the workspace", async () => {
  const { workspace, directory, start } = setup();
  await workspace.prepare({ branch: BRANCH, start });
  appendFileSync(path.join(directory, ".git/config"), "[diff]\n\texternal = false\n");
  assert.equal((await workspace.inspect()).ok, false);
  await assert.rejects(workspace.runChecks({}), /git settings/);
});

test("commit refuses a change made after the inspection", async () => {
  const { workspace, directory, start } = setup();
  await workspace.prepare({ branch: BRANCH, start });
  writeFileSync(path.join(directory, "src/a.mjs"), "export const a = 2;\n");
  const { files } = await workspace.inspect();
  writeFileSync(path.join(directory, "src/a.mjs"), "export const a = 3;\n");
  await assert.rejects(workspace.commit({ message: "Repair", files }), /differs from the inspected/);
});

test("checks stop at the first that does not pass", async () => {
  const fixture = setup({ checks: [node("process.exit(3)"), node("process.exit(0)")] });
  await committed(fixture);
  const outcome = await fixture.workspace.runChecks({});
  assert.equal(outcome.status, "failed");
  assert.deepEqual(outcome.results.map((r) => r.code), [3]);
});

test("a timeout, an abort or a missing program is unknown", async () => {
  const cases = [
    { options: { checks: [node("setTimeout(() => {}, 8000)")], checkTimeoutMs: 200 } },
    { options: { checks: [["nightwatch-no-such-program"]] } },
    { options: {}, signal: AbortSignal.abort() },
  ];
  for (const { options, signal } of cases) {
    const fixture = setup(options);
    await committed(fixture);
    assert.equal((await fixture.workspace.runChecks({ signal })).status, "unknown");
  }
});

test("checks that leave the tree dirty do not pass", async () => {
  const fixture = setup({ checks: [node("require('node:fs').writeFileSync('src/a.mjs', 'changed')")] });
  await committed(fixture);
  assert.equal((await fixture.workspace.runChecks({})).status, "failed");
});

test("push refuses other work on the remote branch and a foreign branch name", async () => {
  const fixture = setup();
  const commit = await committed(fixture);
  const { source, remote, workspace } = fixture;
  git(source, "commit", "--allow-empty", "-m", "someone else");
  const other = git(source, "rev-parse", "HEAD");
  git(source, "push", remote, `HEAD:refs/heads/${BRANCH}`);
  await assert.rejects(workspace.push({ branch: BRANCH, commit, repairId: "one" }), /other work/);
  assert.equal(remoteBranch(fixture), other);
  await assert.rejects(workspace.push({ branch: "main", commit, repairId: "one" }), /push not allowed/);
});

test("push refuses a clone whose origin is not the configured remote", async () => {
  const fixture = setup();
  const commit = await committed(fixture);
  const { base, source, directory, config } = fixture;
  const elsewhere = path.join(base, "elsewhere.git");
  const workspace = createWorkspace({ directory, source, remoteUrl: elsewhere, config });
  await assert.rejects(workspace.push({ branch: BRANCH, commit, repairId: "one" }), /origin of the clone/);
  assert.throws(() => remoteBranch(fixture));
});

test("prepare refuses an unknown start and differing lock files", async () => {
  const { workspace, source, start } = setup();
  await assert.rejects(workspace.prepare({ branch: BRANCH, start: "1".repeat(40) }), /cat-file/);
  mkdirSync(path.join(source, "node_modules"));
  writeFileSync(path.join(source, "package-lock.json"), "{}");
  await assert.rejects(workspace.prepare({ branch: BRANCH, start }), /package-lock/);
});
