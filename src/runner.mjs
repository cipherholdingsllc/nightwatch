// The durable scheduler: one writer, journal before effects, real monotonic time.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { JOB_ID, paths, POLICY_ID, runJob } from "./agents.mjs";
import { caseSpec, seedFrom, TIMEZONES } from "./campaign.mjs";
import { assessRun, writeReport } from "./report.mjs";
import { acquireLock, appendLine, isAlive, readLines, readSealed, root, treeHash } from "./state.mjs";
import { sha256 } from "./summarize.mjs";

const MAX_PAUSE_MS = 10_000;
const jobIdFor = (index) => `job-${String(index).padStart(5, "0")}`;
const omegaVersion = () => JSON.parse(readFileSync(path.join(root, "node_modules/@future-agi/omega-core/package.json"), "utf8")).version;
export const identityDigest = (identity) => sha256(JSON.stringify(identity));

export const DEFAULTS = { durationMs: 390 * 60_000, intervalMs: 60_000, casesPerBatch: 80, maxSize: 2000, suiteEvery: 10, controls: false, maxJobs: 0 };

export const runDirectory = (runId) => {
  if (!/^[A-Za-z0-9][\w-]{0,63}$/.test(runId)) throw new Error("run ID must be 1-64 letters, digits, '-' or '_'");
  return path.join(root, "runs", runId);
};

export function createRun(runId = `night-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`, overrides = {}) {
  const runDir = runDirectory(runId);
  const config = { ...DEFAULTS, ...overrides };
  for (const key of ["durationMs", "intervalMs", "casesPerBatch", "maxSize", "suiteEvery"]) {
    if (!Number.isFinite(config[key]) || config[key] <= 0) throw new Error(`${key} must be a positive number`);
  }
  mkdirSync(path.join(root, "runs"), { recursive: true });
  mkdirSync(runDir); // fails if the run ID was used before
  mkdirSync(path.join(runDir, "state"));
  const identity = { runId, tree: treeHash(), campaignSeed: seedFrom(runId), config, configDigest: sha256(JSON.stringify(config)), node: process.version, omega: omegaVersion(), policy: POLICY_ID, model: "none" };
  writeFileSync(path.join(runDir, "identity.json"), JSON.stringify(identity, null, 2), { flag: "wx", mode: 0o400 });
  return runId;
}

export const loadIdentity = (runDir) => JSON.parse(readFileSync(path.join(runDir, "identity.json"), "utf8"));
export const journalFile = (runDir) => path.join(runDir, "state/journal.jsonl");
export const receiptsFile = (runDir) => path.join(runDir, "state/receipts.jsonl");
export const eventsFile = (runDir) => path.join(runDir, "state/events.jsonl");

/** Ways the run's bound identity differs from this directory, checkout and runtime. */
export function identityProblems(runDir, identity) {
  const checks = [
    [identity.runId === path.basename(runDir), "run ID does not match its directory"],
    [identity.tree === treeHash(), "source tree changed"],
    [identity.node === process.version, "Node version changed"],
    [identity.omega === omegaVersion(), "Omega version changed"],
    [identity.policy === POLICY_ID && identity.model === "none", "policy or model changed"],
    [identity.campaignSeed === seedFrom(identity.runId), "campaign seed does not match the run ID"],
    [identity.configDigest === sha256(JSON.stringify(identity.config)), "configuration digest does not match"],
  ];
  return checks.filter(([ok]) => !ok).map(([, problem]) => problem);
}

/** Monotonic time observed across all segments of a run. */
export function observedMs(receipts) {
  const segments = new Map();
  for (const r of receipts) segments.set(r.segment, Math.max(segments.get(r.segment) ?? 0, r.elapsedMs ?? 0));
  return [...segments.values()].reduce((a, b) => a + b, 0);
}

const whole = (value) => Number.isInteger(value) && value >= 0;

/** Measured totals of an ok scout result must fit both the task and what it reported as failing. */
function totalsAgree(task, { status, measured, failures }) {
  if (status !== "ok") return true; // reported as inconclusive, never clean
  const m = measured ?? {};
  if (task.kind === "control") return m.controls === 1;
  if (task.kind === "suite") {
    if (![m.suiteTests, m.suitePass, m.suiteFail].every(whole) || m.suiteTests === 0 || m.suitePass + m.suiteFail > m.suiteTests) return false;
    return failures.length === 0 ? m.suitePass === m.suiteTests && m.suiteFail === 0 : m.suiteFail > 0;
  }
  const mutated = task.cases.filter((c) => c.mutation !== "none").length;
  if (m.cases !== task.cases.length || m.mutated !== mutated || !whole(m.bytes) || m.bytes === 0 || !whole(m.omittedSuspects)) return false;
  return failures.length + m.omittedSuspects <= m.cases && (failures.length > 0 || m.omittedSuspects === 0);
}

const completedList = (entry) => (Array.isArray(entry.completed) ? entry.completed.join() : "?");

// One letter per record, so that a whole job history can be matched against the only orders a run writes.
function journalLetter(e) {
  if (e.type === "child") return Number.isInteger(e.pid) && e.pid > 0 ? "C" : "?";
  if (e.type === "checkpoint") return { "after_superstep:scout": "1", "after_superstep:scout,triage": "2", "finished:scout,triage": "3" }[`${e.phase}:${completedList(e)}`] ?? "?";
  return { "job.start": "J", "scout.intent": "I", "scout.done": "D", "triage.intent": "T", "triage.done": "E", "job.done": "Z" }[e.type] ?? "?";
}

function eventLetter(e) {
  if (e.type === "handoff") return "h";
  if (e.type === "adopted") return "a";
  if (e.type === "resume-from-checkpoint") return completedList(e) === "scout" ? "r" : "?";
  if (e.type !== "omega") return "?";
  const step = e.kind?.startsWith?.("workflow.step.") ? `:${e.nodeId}` : "";
  return {
    "workflow.started": "W",
    "workflow.superstep.started": "S",
    "workflow.step.started:scout": "s",
    "workflow.step.finished:scout": "f",
    "workflow.step.started:triage": "t",
    "workflow.step.finished:triage": "g",
    "workflow.checkpointed": "c",
    "workflow.finished": "F",
  }[`${e.kind}${step}`] ?? "?";
}

const JOURNAL_ORDER = /^JICD1(?:TC*)+E23Z$/;
// Scout once (or interrupted before its checkpoint and then adopted), any interrupted triage attempts, one complete triage.
const EVENT_ORDER = /^(?:(?:W(?:S(?:sa?)?)?)+WSsa|WSs)fc(?:(?:S(?:th?)?)?(?:rW(?:S(?:th?)?)?)*rW)?SthgccF$/;

/** Proof status per job, recomputed from disk: PROVEN, STALE, MISSING, HELD or UNFINISHED. */
export function verifyRun(runDir) {
  const identity = loadIdentity(runDir);
  const journal = readLines(journalFile(runDir));
  const events = readLines(eventsFile(runDir));
  const ids = new Set(journal.filter((e) => e.type === "job.start").map((e) => e.jobId));
  return [...ids].map((jobId, position) => {
    const entries = journal.filter((e) => e.jobId === jobId);
    const of = (type) => entries.filter((e) => e.type === type);
    const base = { jobId, scoutRuns: of("scout.intent").length };
    if (!JOB_ID.test(jobId)) return { ...base, jobId: "invalid-job-id", proof: "STALE", reason: "untrusted job ID" };
    const files = paths(runDir, jobId);
    let job;
    try {
      job = JSON.parse(readFileSync(files.job, "utf8"));
    } catch { /* missing or unreadable: reported below */ }
    Object.assign(base, { kind: job?.task?.kind, final: job?.final === true });
    const held = of("job.held").at(-1);
    if (held) return { ...base, proof: "HELD", reason: held.reason };
    if (of("job.done").length === 0) return { ...base, proof: "UNFINISHED" };
    const [result, triage] = [files.result, files.triage].map((file) => readSealed(file));
    const own = events.filter((e) => e.jobId === jobId);
    const fail = (proof, reason) => ({ ...base, proof, reason });
    if (!job || result.state === "missing" || triage.state === "missing") return fail("MISSING", "job definition or sealed result is missing");
    if (result.state !== "valid" || triage.state !== "valid") return fail("STALE", "sealed result was altered");
    const completed = (e) => e.phase === "finished" && completedList(e) === "scout,triage";
    if (!of("checkpoint").some(completed)) return fail("MISSING", "finished checkpoint is missing");
    if (!own.some((e) => e.type === "omega" && e.kind === "workflow.finished")) return fail("MISSING", "Omega workflow.finished evidence is missing");
    if (of("job.start").length !== 1 || of("job.done").length !== 1 || of("scout.intent").length !== 1 || of("scout.done").length !== 1) return fail("STALE", "journal records are duplicated or missing");
    if (jobId !== jobIdFor(position) || !matchesPlan(identity, job, position)) return fail("STALE", "job does not match the run plan");
    const scoutDigest = of("scout.done")[0].digest;
    const bound = (body) => body.tree === identity.tree && body.jobId === jobId;
    if (result.digest !== scoutDigest || !bound(result.body) || !isDeepStrictEqual(result.body.task, job.task)) return fail("STALE", "scout evidence does not match");
    if (triage.digest !== of("triage.done").at(-1)?.digest || !bound(triage.body) || triage.body.scoutDigest !== scoutDigest) return fail("STALE", "triage evidence does not match");
    const handoffs = own.filter((e) => e.type === "handoff");
    const intents = of("triage.intent").length;
    const resumes = own.filter((e) => e.type === "resume-from-checkpoint" && completedList(e) === "scout").length;
    if (intents < 1 || handoffs.length < intents || intents - 1 > resumes || !handoffs.every((e) => e.from === "scout" && e.to === "triage" && e.digest === scoutDigest)) return fail("STALE", "handoff evidence does not match");
    const suspects = result.body.result?.failures?.reduce((n, s) => n + s.failures.length, 0);
    const expected = result.body.result?.status !== "ok" ? "inconclusive" : suspects === 0 ? "clean-sample" : "failures";
    const outcomes = [...of("triage.done"), ...of("job.done")].map((e) => e.outcome);
    if (triage.body.outcome !== expected || triage.body.verdicts?.length !== suspects || outcomes.some((o) => o !== expected) || triage.body.verdicts.some((v) => v.control !== (job.task.kind === "control"))) return fail("STALE", "outcomes contradict each other");
    if (!totalsAgree(job.task, result.body.result ?? {})) return fail("STALE", "measured totals contradict the task or outcome");
    if (!JOURNAL_ORDER.test(entries.map(journalLetter).join(""))) return fail("STALE", "journal history is incomplete, duplicated or out of order");
    if (!EVENT_ORDER.test(own.map(eventLetter).join(""))) return fail("STALE", "Omega event history is incomplete, duplicated or out of order");
    return { ...base, proof: "PROVEN", result: result.body.result, triage: triage.body };
  });
}

const finalIdentity = (identity) => ({ ...identity, config: { ...identity.config, controls: false, suiteEvery: 1 } });

/** True only when a saved job is exactly what this run would plan at `position`, with run-local scratch. */
export function matchesPlan(identity, job, position) {
  try {
    const final = job.final === true;
    if (final && identity.config.maxJobs) return false;
    const scratch = path.join(runDirectory(identity.runId), "state/scratch");
    const expected = planJob(final ? finalIdentity(identity) : identity, position, scratch);
    if (final) expected.final = true;
    // Pauses exist only for the bounded recovery demonstration.
    const bounded = (ms) => identity.config.maxJobs > 0 && Number.isInteger(ms) && ms > 0 && ms <= MAX_PAUSE_MS;
    if (job.triagePauseMs !== undefined) {
      if (!bounded(job.triagePauseMs)) return false;
      expected.triagePauseMs = job.triagePauseMs;
    }
    if (job.task.pauseMs !== undefined) {
      if (!bounded(job.task.pauseMs)) return false;
      expected.task = { ...expected.task, pauseMs: job.task.pauseMs };
    }
    return isDeepStrictEqual(job, expected);
  } catch {
    return false;
  }
}

export function planJob(identity, index, scratch) {
  const { campaignSeed, config } = identity;
  const jobId = jobIdFor(index);
  const seed = seedFrom(campaignSeed, index);
  let task;
  if (config.controls && (index === 1 || index === 2)) task = { kind: "control", mode: index === 1 ? "intermittent" : "reproducible" };
  else if (index % config.suiteEvery === config.suiteEvery - 1) task = { kind: "suite", seed, tz: TIMEZONES[seed % TIMEZONES.length], concurrency: 1 + (seed % 2) };
  else {
    const cases = Array.from({ length: config.casesPerBatch }, (_, i) => caseSpec(campaignSeed, index, i, config.maxSize));
    task = { kind: "cases", cases, concurrency: 1 + (seed % 4), scratch };
  }
  return { jobId, index, seed, tree: identity.tree, task };
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

/** Runs or resumes a run. `demo` injects real pauses into named jobs for the recovery demonstration. */
export async function executeRun(runId, { demo = {}, log = () => {} } = {}) {
  const runDir = runDirectory(runId);
  const identity = loadIdentity(runDir);
  const { config } = identity;
  if (demo.pause && !(config.maxJobs > 0 && demo.pause.ms > 0 && demo.pause.ms <= MAX_PAUSE_MS)) throw new Error("pauses are only for the bounded recovery demonstration");
  const release = acquireLock(path.join(runDir, "state"));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop).on("SIGTERM", stop);
  try {
    const [problem] = identityProblems(runDir, identity);
    if (problem) throw new Error(`HOLD: ${problem}; earlier evidence does not apply. Start a new run.`);
    process.env.OMEGA_HOME = path.join(runDir, "state/omega-home");
    const scratch = path.join(runDir, "state/scratch");
    const journal = readLines(journalFile(runDir), { repair: true });
    const receipts = readLines(receiptsFile(runDir), { repair: true });
    readLines(eventsFile(runDir), { repair: true });
    if (receipts.some((r) => r.type === "start" && r.identity !== identityDigest(identity))) throw new Error("HOLD: run identity changed since an earlier segment");
    if (receipts.some((r) => r.type === "stop" && r.status === "COMPLETE")) throw new Error("run is already complete");
    const finished = new Set(journal.filter((e) => e.type === "job.done" || e.type === "job.held").map((e) => e.jobId));
    if (journal.some((e) => e.type === "child" && !finished.has(e.jobId) && isAlive(e.pid))) throw new Error("HOLD: a child of an unfinished job may still be running");
    const closings = journal.filter((e) => e.type === "job.done" || e.type === "job.held");
    if (closings.length !== finished.size || verifyRun(runDir).some((j) => finished.has(j.jobId) && (j.proof === "STALE" || j.proof === "MISSING"))) throw new Error("HOLD: an earlier completion is duplicated, stale or missing evidence");
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch, { recursive: true });

    const record = (entry) => appendLine(journalFile(runDir), entry);
    const segment = new Set(receipts.map((r) => r.segment)).size + 1;
    const before = observedMs(receipts);
    const started = process.hrtime.bigint();
    const elapsed = () => Number(process.hrtime.bigint() - started) / 1e6;
    const receipt = (type, extra = {}) => appendLine(receiptsFile(runDir), { type, segment, elapsedMs: Math.round(elapsed()), ...extra });
    receipt("start", { elapsedMs: 0, resumed: segment > 1, cpus: os.availableParallelism(), identity: identityDigest(identity) });

    const execute = async (job) => {
      const outcome = await runJob({ runDir, job, journal: readLines(journalFile(runDir)), record, signal: controller.signal });
      receipt("heartbeat", { jobId: job.jobId });
      log(`${job.jobId} ${job.task.kind} ${outcome.status}${outcome.outcome ? ` ${outcome.outcome}` : ""}${outcome.reason ? `: ${outcome.reason}` : ""}`);
    };

    // Reconcile interrupted jobs first: adopt what is proven, resume from checkpoints, hold the rest.
    const startedIds = [...new Set(journal.filter((e) => e.type === "job.start").map((e) => e.jobId))];
    if (startedIds.some((id, position) => id !== jobIdFor(position))) throw new Error("HOLD: journal job IDs are not the planned sequence");
    for (const [position, jobId] of startedIds.entries()) {
      if (finished.has(jobId)) continue;
      const file = paths(runDir, jobId).job;
      if (!existsSync(file)) {
        record({ type: "job.held", jobId, reason: "job definition missing" });
        continue;
      }
      let saved;
      try {
        saved = JSON.parse(readFileSync(file, "utf8"));
      } catch { /* held below */ }
      if (saved && matchesPlan(identity, saved, position)) await execute(saved);
      else record({ type: "job.held", jobId, reason: "saved job plan does not match this run" });
    }

    let index = startedIds.length;
    const startJob = async (job) => {
      if (demo.pause?.job === job.index) {
        if (demo.pause.stage === "scout") job.task = { ...job.task, pauseMs: demo.pause.ms };
        else job.triagePauseMs = demo.pause.ms;
      }
      record({ type: "job.start", jobId: job.jobId });
      await execute(job);
    };
    const remaining = config.maxJobs ? Infinity : Math.max(0, config.durationMs - before);
    let slot = 0;
    let holdReason;
    while (!controller.signal.aborted && elapsed() < remaining) {
      if (config.maxJobs && index >= config.maxJobs) break;
      const due = slot * config.intervalMs;
      if (due >= remaining) {
        await sleep(remaining - elapsed(), controller.signal);
        continue;
      }
      if (elapsed() >= due + config.intervalMs && slot > 0) {
        record({ type: "slot.missed", slot, segment });
        slot += 1;
        continue;
      }
      await sleep(due - elapsed(), controller.signal);
      if (controller.signal.aborted) break;
      if (treeHash() !== identity.tree) {
        holdReason = "source tree changed during the run";
        break;
      }
      await startJob(planJob(identity, index, scratch));
      index += 1;
      slot += 1;
    }

    // Final check: the project's own tests, shuffled, on the same tree.
    let finalCheck = "not run";
    if (!controller.signal.aborted && !holdReason && !config.maxJobs) {
      const job = { ...planJob(finalIdentity(identity), index, scratch), final: true };
      await startJob(job);
      const proof = verifyRun(runDir).find((j) => j.jobId === job.jobId);
      finalCheck = proof?.proof !== "PROVEN" ? "inconclusive" : proof.triage.outcome === "clean-sample" ? "passed" : proof.triage.outcome;
    }
    holdReason ??= identityProblems(runDir, identity)[0];

    const total = before + elapsed();
    let status = "PARTIAL";
    if (holdReason) status = "HELD";
    else if (config.maxJobs) status = index >= config.maxJobs ? "BOUNDED-DEMO" : "PARTIAL";
    else if (!controller.signal.aborted && total >= config.durationMs && finalCheck !== "not run") status = "COMPLETE";
    receipt("stop", { status, totalObservedMs: Math.round(total), finalCheck, ...(holdReason ? { holdReason } : {}), stoppedBySignal: controller.signal.aborted });
    const report = writeReport(runDir);
    const { quality, problems } = assessRun(runDir);
    return { status, quality, problems, report, runDir, finalCheck };
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
    release();
  }
}

export const listRuns = () => (existsSync(path.join(root, "runs")) ? readdirSync(path.join(root, "runs")).filter((id) => existsSync(path.join(root, "runs", id, "identity.json"))) : []);
