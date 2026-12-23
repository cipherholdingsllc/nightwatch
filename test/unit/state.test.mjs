// The writer lock, in temporary directories.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { acquireLock, root } from "../../src/state.mjs";

const temporary = mkdtempSync(path.join(os.tmpdir(), "nightwatch-state-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
const directory = () => mkdtempSync(path.join(temporary, "lock-"));
const lockIn = (dir) => path.join(dir, "writer.lock");
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

describe("writer lock", () => {
  it("holds the complete PID and leaves no temporary file", () => {
    const dir = directory();
    const release = acquireLock(dir);
    assert.equal(readFileSync(lockIn(dir), "utf8"), String(process.pid));
    assert.deepEqual(readdirSync(dir), ["writer.lock"]);
    release();
    assert.ok(!existsSync(lockIn(dir)));
  });

  for (const mode of ["before", "half", "after"]) {
    it(`is not visible when the writer is killed ${mode} writing its PID`, () => {
      const dir = directory();
      const state = pathToFileURL(path.join(root, "src/state.mjs")).href;
      const script = `import { acquireLock } from ${JSON.stringify(state)}; acquireLock(process.argv[1]);`;
      const args = ["--require", path.join(root, "test/fixtures/crash.cjs"), "--input-type=module", "-e", script, dir];
      const env = { ...process.env, NIGHTWATCH_PLUG_AT: "1", NIGHTWATCH_PLUG_MODE: mode };
      assert.equal(spawnSync(process.execPath, args, { env }).signal, "SIGKILL");
      assert.ok(!existsSync(lockIn(dir)));
      acquireLock(dir)();
      assert.deepEqual(readdirSync(dir), [], "the dead writer's temporary file is removed");
    });
  }

  it("takes over a stale lock", () => {
    const dir = directory();
    writeFileSync(lockIn(dir), String(deadPid()));
    const release = acquireLock(dir);
    assert.equal(readFileSync(lockIn(dir), "utf8"), String(process.pid));
    release();
  });

  it("holds for a living holder and for an unreadable lock", () => {
    for (const contents of [String(process.pid), "", "not a pid"]) {
      const dir = directory();
      writeFileSync(lockIn(dir), contents);
      assert.throws(() => acquireLock(dir), /HOLD/);
      assert.equal(readFileSync(lockIn(dir), "utf8"), contents);
    }
  });

  it("keeps the temporary file of a living process", () => {
    const dir = directory();
    const other = `writer.lock.${process.ppid}.new`;
    writeFileSync(path.join(dir, other), "");
    acquireLock(dir)();
    assert.deepEqual(readdirSync(dir), [other]);
  });
});
