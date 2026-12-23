// The writer lock, in temporary directories.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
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
const state = pathToFileURL(path.join(root, "src/state.mjs")).href;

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

  it("takes a dead lock and removes a dead process's temporary file", () => {
    const dir = directory();
    const dead = deadPid();
    writeFileSync(lockIn(dir), String(dead));
    writeFileSync(path.join(dir, `writer.lock.${dead}.new`), String(dead));
    const release = acquireLock(dir);
    assert.deepEqual(readdirSync(dir), ["writer.lock"]);
    assert.equal(readFileSync(lockIn(dir), "utf8"), String(process.pid));
    release();
    assert.deepEqual(readdirSync(dir), []);
  });

  it("does not release a lock that holds another PID", () => {
    const dir = directory();
    const release = acquireLock(dir);
    writeFileSync(lockIn(dir), String(process.ppid));
    release();
    assert.equal(readFileSync(lockIn(dir), "utf8"), String(process.ppid));
  });

  it("is not disturbed by a leftover file of an older version", () => {
    const dir = directory();
    const dead = deadPid();
    writeFileSync(path.join(dir, `writer.lock.stale-${dead}`), String(dead));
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

  it("refuses while another living process is taking the lock, and keeps its file", () => {
    const dir = directory();
    const other = `writer.lock.${process.ppid}.new`;
    writeFileSync(path.join(dir, other), "");
    assert.throws(() => acquireLock(dir), /another writer holds this run/);
    assert.deepEqual(readdirSync(dir), [other]);
  });

  it("never has two holders when processes race for a stale lock", { timeout: 60000 }, async () => {
    // Each child waits for the common start time; only a winner writes to the log.
    const script = `
      import { appendFileSync } from "node:fs";
      import { acquireLock } from ${JSON.stringify(state)};
      const [dir, log, start] = process.argv.slice(1);
      const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      sleep(Math.max(0, Number(start) - Date.now()));
      try {
        const release = acquireLock(dir);
        appendFileSync(log, "enter " + process.pid + "\\n");
        sleep(20);
        appendFileSync(log, "leave " + process.pid + "\\n");
        release();
      } catch (error) {
        if (!/another writer holds this run/.test(error.message)) throw error;
      }
    `;
    for (let round = 0; round < 3; round += 1) {
      const dir = directory();
      const log = path.join(directory(), "log");
      writeFileSync(lockIn(dir), String(deadPid()));
      const args = ["--input-type=module", "-e", script, dir, log, String(Date.now() + 300)];
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "pipe"], timeout: 30000 });
          let stderr = "";
          child.stderr.on("data", (chunk) => (stderr += chunk));
          const [code] = await once(child, "close");
          assert.equal(code, 0, stderr);
        }),
      );
      assert.ok(existsSync(log), "no process got the lock");
      const lines = readFileSync(log, "utf8").trim().split("\n");
      for (let index = 0; index < lines.length; index += 2) {
        assert.match(lines[index], /^enter \d+$/);
        assert.equal(lines[index + 1], lines[index].replace("enter", "leave"), `overlap: ${lines.join(", ")}`);
      }
      assert.deepEqual(readdirSync(dir), []);
      acquireLock(dir)();
    }
  });
});
