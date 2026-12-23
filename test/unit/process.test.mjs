import assert from "node:assert/strict";
import os from "node:os";
import { describe, it } from "node:test";
import { cleanEnv, redact, runCommand } from "../../src/process.mjs";
import { isAlive } from "../../src/state.mjs";

const node = process.execPath;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function gone(pid) {
  for (let attempt = 0; attempt < 100 && isAlive(pid); attempt += 1) await pause(20);
  return !isAlive(pid);
}

describe("runCommand", () => {
  it("passes arguments without a shell", async () => {
    const hostile = "$(echo owned); `id` | cat && *";
    const result = await runCommand(node, ["-e", "process.stdout.write(process.argv[1])", hostile]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, hostile);
  });

  it("kills a child that ignores SIGTERM, together with its own child", async () => {
    const stubborn = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    const parent = [
      "const { spawn } = require('node:child_process');",
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(stubborn)}], { stdio: 'ignore' });`,
      "process.stdout.write(process.pid + ' ' + child.pid);",
      stubborn,
    ].join("\n");
    const result = await runCommand(node, ["-e", parent], { timeoutMs: 1500 });
    assert.equal(result.timedOut, true);
    assert.equal(result.code, -1);
    const pids = result.stdout.split(" ").map(Number);
    assert.equal(pids.length, 2);
    for (const pid of pids) assert.ok(await gone(pid), `process ${pid} survived`);
  });

  it("bounds output", async () => {
    const result = await runCommand(node, ["-e", "process.stdout.write('x'.repeat(100000))"], { maxBytes: 1000 });
    assert.equal(result.stdout.length, 1000);
    assert.equal(result.truncated, true);
  });

  it("reports a program that cannot start and an abort as -1", async () => {
    assert.equal((await runCommand("/nonexistent/program", [])).code, -1);
    assert.equal((await runCommand(node, ["-e", ""], { signal: AbortSignal.abort() })).code, -1);
  });
});

describe("cleanEnv and redact", () => {
  it("drops a planted variable", () => {
    assert.deepEqual(cleanEnv({ EXTRA: "1" }, { HOME: "/h", PLANTED_TOKEN: "no" }), { HOME: "/h", EXTRA: "1" });
  });

  it("removes every credential shape and local directories", () => {
    const filler = "A1b2".repeat(9);
    const secrets = [
      ...["p", "o", "u", "s", "r"].map((kind) => ["gh", kind, "_", filler].join("")),
      ["github", "_pat_", filler].join(""),
      ["Bear", "er ", filler].join(""),
      ["s", "k-", filler].join(""),
      ["AK", "IA", "ABCD".repeat(4)].join(""),
      ["-----BEGIN ", "RSA PRIVATE", " KEY-----\n", filler, "\n-----END ", "RSA PRIVATE", " KEY-----"].join(""),
    ];
    for (const secret of secrets) assert.equal(redact(`before ${secret} after`), "before <credential> after");
    assert.equal(redact(`${os.homedir()}/work/repo/a.js`, { root: `${os.homedir()}/work/repo` }), "<root>/a.js");
    assert.equal(redact(`${os.homedir()}/a`), "<home>/a");
    assert.equal(redact("y".repeat(5000)).length, 2000);
    assert.equal(redact("y".repeat(5000), { limit: Infinity }).length, 5000);
  });
});
