// One run of the project's own tests, and what came of it.
import { spawn } from "node:child_process";
import { killGroup } from "./process.mjs";
import { sha256, summarize } from "./summarize.mjs";

const MAX_SUITE_OUTPUT = 2 * 1024 * 1024;
export const SUITE_TIMED_OUT = "the test suite hit its time limit";
export const SUITE_OVERFLOWED = "the test suite printed too much output";

/** Runs Node in its own process group; `onSpawn` lets the caller stop that group early. */
export function runTests(args, { cwd, env, limitMs, maxOutput = MAX_SUITE_OUTPUT, onSpawn }) {
  const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  onSpawn?.(child.pid);
  let output = "";
  let overflow = false;
  let expired = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (output.length + chunk.length > maxOutput) overflow = true;
    else output += chunk;
  });
  const timer = setTimeout(() => {
    expired = true;
    killGroup(child.pid, "SIGKILL");
  }, limitMs);
  return new Promise((resolve) => {
    child.on("close", (code) => {
      clearTimeout(timer);
      // A run that ended with an exit code finished, however late the timer fired.
      resolve({ output, code, overflow, timedOut: expired && code === null });
    });
  });
}

function limitReason({ timedOut, overflow }) {
  if (timedOut) return SUITE_TIMED_OUT;
  return overflow ? SUITE_OVERFLOWED : undefined;
}

function isInconclusive({ code, overflow }, summary) {
  if (overflow || code === null) return true;
  if (summary.status !== "ok" || summary.counts.total === 0) return true;
  return code !== 0 && summary.counts.fail === 0;
}

/** The worker's answer. `reason` exists only when a limit was hit, so other sealed results keep their shape. */
export function suiteResult(task, files, run) {
  const summary = summarize(run.output);
  const failures = summary.groups.map((g) => ({ signature: g.signature, testId: g.testId, errorType: g.errorType, message: g.message, frames: g.frames }));
  const reason = limitReason(run);
  return {
    status: isInconclusive(run, summary) ? "inconclusive" : "ok",
    measured: { suiteTests: summary.counts.total, suitePass: summary.counts.pass, suiteFail: summary.counts.fail },
    inputsSha256: sha256(files.join()),
    failures: failures.length > 0 ? [{ unit: task, failures }] : [],
    ...(reason ? { reason } : {}),
  };
}
