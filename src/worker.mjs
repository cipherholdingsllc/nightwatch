// The single bounded child process. It exits as soon as its parent's pipe closes.
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCase } from "./campaign.mjs";
import { sha256, signatureOf, summarize } from "./summarize.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_SUITE_OUTPUT = 2 * 1024 * 1024;
let grandchild;
const stopAll = () => {
  if (grandchild?.pid) {
    try { process.kill(-grandchild.pid, "SIGKILL"); } catch { /* already gone */ }
  }
};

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

async function runSuite(task) {
  const files = (await readdir(path.join(root, "test/unit"))).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => `test/unit/${f}`);
  const env = { ...process.env, TZ: task.tz };
  delete env.NODE_TEST_CONTEXT;
  const args = ["--test", "--test-reporter=tap", "--test-randomize", `--test-random-seed=${task.seed}`, `--test-concurrency=${task.concurrency}`, ...files];
  let output = "";
  let overflow = false;
  grandchild = spawn(process.execPath, args, { cwd: root, env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  grandchild.stdout.setEncoding("utf8");
  grandchild.stdout.on("data", (chunk) => {
    if (output.length + chunk.length > MAX_SUITE_OUTPUT) overflow = true;
    else output += chunk;
  });
  const timer = setTimeout(stopAll, 60_000);
  const code = await new Promise((resolve) => grandchild.on("close", resolve));
  clearTimeout(timer);
  grandchild = undefined;
  const summary = summarize(output);
  const inconclusive = overflow || code === null || summary.status !== "ok" || summary.counts.total === 0 || (code !== 0 && summary.counts.fail === 0);
  const failures = summary.groups.map((g) => ({ signature: g.signature, testId: g.testId, errorType: g.errorType, message: g.message, frames: g.frames }));
  return {
    status: inconclusive ? "inconclusive" : "ok",
    measured: { suiteTests: summary.counts.total, suitePass: summary.counts.pass, suiteFail: summary.counts.fail },
    inputsSha256: sha256(files.join()),
    failures: failures.length > 0 ? [{ unit: task, failures }] : [],
  };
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
