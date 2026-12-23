import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LEASH, runCommand } from "../../src/process.mjs";
import { isAlive, root } from "../../src/state.mjs";

const leashed = (args, options) => runCommand(process.execPath, [LEASH, ...args], options);
const node = (code) => [process.execPath, "-e", code];

test("the leash passes stdin, stdout, stderr and the exit code through", async () => {
  const result = await leashed(node("process.stdin.pipe(process.stdout); process.stderr.write('note'); process.exitCode = 7;"), { input: "hello" });
  assert.deepEqual([result.code, result.stdout, result.stderr], [7, "hello", "note"]);
});

test("a program killed by a signal gives 128 plus its number", async () => {
  const result = await leashed(node("process.kill(process.pid, 'SIGTERM')"));
  assert.equal(result.code, 128 + os.constants.signals.SIGTERM);
});

test("a program that cannot be started gives 127 and one line", async () => {
  const result = await leashed(["nightwatch-no-such-program"]);
  assert.equal(result.code, 127);
  assert.equal(result.stderr, "leash: cannot start nightwatch-no-such-program\n");
});

async function readPid(file) {
  for (let i = 0; i < 200; i += 1) {
    const pid = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
    if (pid > 0) return pid;
    await sleep(25);
  }
  throw new Error("the program did not start");
}

test("the group ends within 4 seconds after the parent of the leash was killed", async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "nightwatch-leash-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "pid");
  const parent = spawn(process.execPath, [path.join(root, "test/fixtures/leash-parent.mjs"), file], { stdio: "ignore" });
  t.after(() => parent.kill("SIGKILL"));
  const pid = await readPid(file);
  parent.kill("SIGKILL");
  const deadline = Date.now() + 4000;
  while (isAlive(pid) && Date.now() < deadline) await sleep(50);
  assert.equal(isAlive(pid), false);
});
