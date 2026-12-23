// Replays an earlier night's test jobs against a candidate copy and demands the same answers.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { paths } from "./agents.mjs";
import { cleanEnv, killGroup, redact } from "./process.mjs";
import { journalFile, loadIdentity, planJob, runDirectory } from "./runner.mjs";
import { readLines, readSealed, root } from "./state.mjs";
import { sha256 } from "./summarize.mjs";

const MAX_OUTPUT = 4 * 1024 * 1024;
const COUNTS = ["cases", "mutated", "bytes"];

function taskDigest(task) {
  const portable = structuredClone(task);
  delete portable.scratch; // differs between machines and runs
  return sha256(JSON.stringify(portable));
}

const refuse = (jobId, what) => {
  throw new Error(`HOLD: ${jobId}: ${what}`);
};

function loadEvidence(runDir, jobId) {
  const files = paths(runDir, jobId);
  let job;
  try {
    job = JSON.parse(readFileSync(files.job, "utf8"));
  } catch {
    refuse(jobId, "job definition is missing or unreadable");
  }
  const sealed = readSealed(files.result);
  if (sealed.state !== "valid") refuse(jobId, `sealed result is ${sealed.state}`);
  return { job, sealed };
}

// The outcome decides what is asked, so it must be backed by the sealed triage as well.
function checkTriage({ runDir, journal, done, scoutDigest }) {
  const { jobId } = done;
  const triage = readSealed(paths(runDir, jobId).triage);
  if (triage.state !== "valid") refuse(jobId, `sealed triage is ${triage.state}`);
  const recorded = journal.findLast((e) => e.type === "triage.done" && e.jobId === jobId);
  const bound = triage.digest === recorded?.digest && triage.body.scoutDigest === scoutDigest;
  if (!bound || triage.body.outcome !== done.outcome) refuse(jobId, "triage evidence was altered");
}

/** The saved answer of one completed job, or undefined when it is not an exam question. */
function examJob({ runDir, identity, journal, done }) {
  const { jobId } = done;
  const { job, sealed } = loadEvidence(runDir, jobId);
  const scout = journal.find((e) => e.type === "scout.done" && e.jobId === jobId);
  const { body } = sealed;
  const bound = sealed.digest === scout?.digest && body.jobId === jobId && body.tree === identity.tree;
  if (!bound || job.jobId !== jobId || !isDeepStrictEqual(body.task, job.task)) refuse(jobId, "evidence was altered");
  checkTriage({ runDir, journal, done, scoutDigest: sealed.digest });
  if (job.task?.kind !== "cases" || done.outcome !== "clean-sample") return undefined;
  const { status, measured, failures } = body.result ?? {};
  if (status !== "ok" || failures?.length !== 0 || !COUNTS.every((name) => Number.isInteger(measured?.[name]))) refuse(jobId, "clean outcome contradicts its result");
  return { index: job.index, taskDigest: taskDigest(job.task), cases: measured.cases, mutated: measured.mutated, bytes: measured.bytes };
}

export function recordExam(runDir) {
  const identity = loadIdentity(runDir);
  const journal = readLines(journalFile(runDir)); // never repaired: the run may still be writing
  const jobs = journal
    .filter((e) => e.type === "job.done")
    .map((done) => examJob({ runDir, identity, journal, done }))
    .filter(Boolean)
    .sort((a, b) => a.index - b.index);
  const { runId, tree, campaignSeed, config } = identity;
  return { version: 1, runId, tree, campaignSeed, config, jobs };
}

function parseAnswer(code, output) {
  if (code !== 0) return { problem: "worker crashed" };
  try {
    const answer = JSON.parse(output);
    return answer !== null && typeof answer === "object" ? { answer } : { problem: "worker answer is not an object" };
  } catch {
    return { problem: "worker answer is not JSON" };
  }
}

/** One task in a fresh candidate process. Its stdin stays open: the worker exits when it closes. */
function askCandidate(task, { candidate, timeoutMs, signal }) {
  return new Promise((resolve) => {
    const script = path.join(candidate, "src/worker.mjs");
    const child = spawn(process.execPath, ["--max-old-space-size=512", script], { cwd: candidate, env: cleanEnv(), detached: true, stdio: ["pipe", "pipe", "ignore"] });
    let output = "";
    let problem;
    const stop = (reason) => {
      problem ??= reason;
      killGroup(child.pid, "SIGKILL");
      child.stdout?.destroy();
    };
    const abort = () => stop("aborted");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    const finish = (result) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      killGroup(child.pid, "SIGKILL"); // nothing the candidate started may linger
      resolve(result);
    };
    child.on("error", () => {
      if (!child.pid) finish({ problem: "worker could not start" });
    });
    child.on("close", (code) => finish(problem ? { problem } : parseAnswer(code, output)));
    if (!child.pid) return;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (output.length + chunk.length > MAX_OUTPUT) stop("worker output is too large");
      else output += chunk;
    });
    child.stdin.on("error", () => {
      // A worker that died early is reported through its exit code.
    });
    child.stdin.write(`${JSON.stringify(task)}\n`);
  });
}

function difference(answer, expected) {
  if (answer.status !== "ok") return "status is not ok";
  if (!Array.isArray(answer.failures) || answer.failures.length > 0) return "failures reported";
  const wrong = COUNTS.find((name) => answer.measured?.[name] !== expected[name]);
  return wrong ? `${wrong} differs` : undefined;
}

async function examine({ expected, task }, options) {
  if (options.signal?.aborted) return { index: expected.index, unknown: true, reason: "aborted" };
  const { answer, problem } = await askCandidate(task, options);
  if (problem) return { index: expected.index, unknown: true, reason: problem };
  return { index: expected.index, unknown: false, reason: difference(answer, expected) };
}

const wellFormed = (job) => [job?.index, ...COUNTS.map((name) => job?.[name])].every((n) => Number.isInteger(n) && n >= 0) && typeof job.taskDigest === "string";

/** Rebuilds every question from trusted code; any doubt refuses the whole exam. */
function questions(exam, planner, scratch) {
  if (exam?.version !== 1 || !Array.isArray(exam.jobs) || exam.jobs.length === 0) throw new Error("exam is empty or unreadable");
  if (!exam.jobs.every(wellFormed) || new Set(exam.jobs.map((j) => j.index)).size !== exam.jobs.length) throw new Error("exam jobs are malformed");
  const identity = { campaignSeed: exam.campaignSeed, config: exam.config, tree: exam.tree };
  return exam.jobs.map((expected) => {
    const { task } = planner(identity, expected.index, scratch);
    if (taskDigest(task) !== expected.taskDigest) throw new Error(`task digest differs for job index ${expected.index}`);
    return { expected, task };
  });
}

async function askAll(list, concurrency, options) {
  const results = new Array(list.length);
  let next = 0;
  const lane = async () => {
    while (next < list.length) {
      const index = next;
      next += 1;
      results[index] = await examine(list[index], options);
    }
  };
  const lanes = Math.max(1, Math.min(Number.isInteger(concurrency) ? concurrency : 1, 4, list.length));
  await Promise.all(Array.from({ length: lanes }, lane));
  return results;
}

function verdict(results, aborted) {
  if (aborted || results.some((r) => r.unknown)) return "unknown";
  return results.some((r) => r.reason) ? "failed" : "passed";
}

export async function runExam({ exam, candidate, scratch, concurrency = 2, signal, planner = planJob, timeoutMs = 120_000 }) {
  const started = performance.now();
  const total = Array.isArray(exam?.jobs) ? exam.jobs.length : 0;
  const report = (status, agreed, disagreed) => ({ status, total, agreed, disagreed: disagreed.slice(0, 10), durationMs: Math.round(performance.now() - started) });
  let temporary;
  try {
    if (!scratch) temporary = mkdtempSync(path.join(os.tmpdir(), "nightwatch-exam-"));
    const directory = path.resolve(scratch ?? temporary);
    mkdirSync(directory, { recursive: true });
    const list = questions(exam, planner, directory);
    const results = await askAll(list, concurrency, { candidate: path.resolve(candidate), timeoutMs, signal });
    const disagreed = results.filter((r) => r.reason).map(({ index, reason }) => ({ index, reason }));
    return report(verdict(results, signal?.aborted), results.length - disagreed.length, disagreed);
  } catch (error) {
    return report("unknown", 0, [{ index: null, reason: redact(error.message) }]);
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

async function record(source, output) {
  const runDir = existsSync(path.join(source, "identity.json")) ? path.resolve(source) : runDirectory(source);
  const exam = recordExam(runDir);
  writeFileSync(output, JSON.stringify(exam), { flag: "wx" });
  console.log(`recorded ${exam.jobs.length} jobs`);
  return 0;
}

async function replay(file, candidate = root) {
  const exam = JSON.parse(readFileSync(file, "utf8"));
  const controller = new AbortController();
  const stop = () => controller.abort();
  // Workers are detached, so an interrupt has to be passed on to them.
  process.on("SIGINT", stop).on("SIGTERM", stop);
  try {
    const { status, total, agreed, disagreed, durationMs } = await runExam({ exam, candidate, signal: controller.signal });
    const first = disagreed[0] ? ` first: job ${disagreed[0].index} ${disagreed[0].reason}` : "";
    console.log(`exam ${status}: ${agreed}/${total} agreed in ${durationMs} ms${first}`);
    return status === "passed" ? 0 : 1;
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
  }
}

async function main([command, first, second]) {
  if (command === "record" && first && second) return record(first, second);
  if (command === "run" && first) return replay(first, second);
  console.error("usage: exam.mjs record <run-id-or-directory> <output.json> | run <exam.json> [candidate directory]");
  return 2;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`exam error: ${redact(error.message)}`);
    process.exitCode = 1;
  }
}
