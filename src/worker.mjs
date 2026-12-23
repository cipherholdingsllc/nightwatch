// The single bounded child process. It exits as soon as its parent's pipe closes.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCase } from "./campaign.mjs";
import { SUITE_LIMIT_MS } from "./limits.mjs";
import { killGroup } from "./process.mjs";
import { runTests, suiteResult } from "./suite.mjs";
import { sha256, signatureOf } from "./summarize.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let grandchildPid;
const stopAll = () => killGroup(grandchildPid, "SIGKILL");

async function pool(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, 4)) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]);
        await new Promise((resolve) => setTimeout(resolve, 2)); // yield the CPU and notice a closed pipe
      }
    }),
  );
  return results;
}

async function runCases(task) {
  const scratch = await mkdtemp(path.join(task.scratch, "cases-"));
  try {
    const results = await pool(task.cases, task.concurrency, (spec) => runCase(spec, scratch));
    const failing = results.filter((r) => r.failures.length > 0);
    const units = failing
      .slice(0, 20)
      .map((r) => ({
        unit: { kind: "cases", cases: [r.spec], concurrency: 1 },
        inputSha256: r.inputSha256,
        failures: r.failures.map((f) => signatureOf({ testId: f.check, errorType: "InvariantFailure", message: f.detail })),
      }));
    const measured = { cases: results.length, bytes: results.reduce((n, r) => n + r.bytes, 0), mutated: results.filter((r) => r.spec.mutation !== "none").length, omittedSuspects: failing.length - units.length };
    return { status: "ok", measured, inputsSha256: sha256(results.map((r) => r.inputSha256).join()), failures: units };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Labelled control from the test fixtures; it proves detection and is never a product finding.
async function runControl(task) {
  const { controlFails } = await import("../test/fixtures/control.mjs");
  const failed = controlFails(task.mode, task.attempt ?? 0);
  const failure = signatureOf({ testId: `CONTROL ${task.mode}`, errorType: "ControlFailure", message: "labelled control fixture failed" });
  return { status: "ok", measured: { controls: 1 }, inputsSha256: sha256(task.mode), failures: failed ? [{ unit: task, control: true, failures: [failure] }] : [] };
}

// The task arrives on standard input, so only plain digits may reach the child's arguments.
function wholeNumber(value, name) {
  const text = String(value);
  if (!/^\d{1,10}$/.test(text)) throw new Error(`task ${name} must be a whole number`);
  return text;
}

async function runSuite(task) {
  const seed = wholeNumber(task.seed, "seed");
  const concurrency = wholeNumber(task.concurrency, "concurrency");
  const files = (await readdir(path.join(root, "test/unit"))).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => `test/unit/${f}`);
  const env = { ...process.env, TZ: task.tz };
  delete env.NODE_TEST_CONTEXT;
  const args = ["--test", "--test-reporter=tap", "--test-randomize", `--test-random-seed=${seed}`, `--test-concurrency=${concurrency}`, ...files];
  const onSpawn = (pid) => {
    grandchildPid = pid; // so that a closed parent pipe can stop the tests
  };
  const run = await runTests(args, { cwd: root, env, limitMs: SUITE_LIMIT_MS, onSpawn });
  grandchildPid = undefined;
  return suiteResult(task, files, run);
}

const runners = { cases: runCases, control: runControl, suite: runSuite };

let buffer = "";
let started = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  buffer += chunk;
  if (started || !buffer.includes("\n")) return;
  started = true;
  const task = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
  try {
    os.setPriority(10);
  } catch { /* priority is best effort */ }
  if (task.pauseMs) await new Promise((resolve) => setTimeout(resolve, task.pauseMs)); // recovery demonstration only
  const result = await runners[task.kind](task);
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
});
process.stdin.on("end", () => {
  stopAll();
  process.exit(3);
});
