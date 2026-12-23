// The durable scheduler: one writer, journal before effects, real monotonic time.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { JOB_ID, paths, POLICY_ID, runJob } from "./agents.mjs";
import { caseSpec, seedFrom, TIMEZONES } from "./campaign.mjs";
import { completedList, eventLetter, historyProblem, splitPasses } from "./history.mjs";
import { assessRun, writeReport } from "./report.mjs";
import { openRecords } from "./run-chain.mjs";
import { eventsFile, isRunId, journalFile, loadIdentity, observedMs, runDirectory } from "./run-files.mjs";
import { acquireLock, isAlive, readLines, readSealed, root, treeHash, writeAtomic } from "./state.mjs";
import { sha256 } from "./summarize.mjs";

const MAX_PAUSE_MS = 10_000;
const jobIdFor = (index) => `job-${String(index).padStart(5, "0")}`;
const omegaVersion = () => JSON.parse(readFileSync(path.join(root, "node_modules/@future-agi/omega-core/package.json"), "utf8")).version;
export const identityDigest = (identity) => sha256(JSON.stringify(identity));

export const DEFAULTS = { durationMs: 390 * 60_000, intervalMs: 60_000, casesPerBatch: 80, maxSize: 2000, suiteEvery: 10, controls: false, maxJobs: 0 };

export { eventsFile, journalFile, loadIdentity, observedMs, receiptsFile, runDirectory } from "./run-files.mjs";

export function createRun(runId = `night-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`, overrides = {}) {
  const runDir = runDirectory(runId);
  const config = { ...DEFAULTS, ...overrides };
  for (const key of ["durationMs", "intervalMs", "casesPerBatch", "maxSize", "suiteEvery"]) {
    if (!Number.isFinite(config[key]) || config[key] <= 0) throw new Error(`${key} must be a positive number`);
  }
  mkdirSync(path.join(root, "runs"), { recursive: true });
  mkdirSync(runDir); // fails if the run ID was used before
  mkdirSync(path.join(runDir, "state"));
  const identity = { runId, tree: treeHash(), campaignSeed: seedFrom(runId), config, configDigest: sha256(JSON.stringify(config)), node: process.version, omega: omegaVersion(), policy: POLICY_ID, model: "none", chained: true };
  writeFileSync(path.join(runDir, "identity.json"), JSON.stringify(identity, null, 2), { flag: "wx", mode: 0o400 });
  return runId;
}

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

function readDefinition(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined; // missing or unreadable: the caller reports it
  }
}

/** Why a closed job's evidence is incomplete, as [proof, reason]. */
function evidenceGap({ job, result, triage, entries, own }) {
  if (!job || result.state === "missing" || triage.state === "missing") return ["MISSING", "job definition or sealed result is missing"];
  if (result.state !== "valid" || triage.state !== "valid") return ["STALE", "sealed result was altered"];
  const completed = (e) => e.type === "checkpoint" && e.phase === "finished" && completedList(e) === "scout,triage";
  if (!entries.some(completed)) return ["MISSING", "finished checkpoint is missing"];
  if (!own.some((e) => e.type === "omega" && e.kind === "workflow.finished")) return ["MISSING", "Omega workflow.finished evidence is missing"];
  return undefined;
}

/** Records, plan and sealed evidence must all bind to each other. */
function bindingProblem({ identity, jobId, position, job, result, triage, of }) {
  const once = ["job.start", "job.done", "scout.done"].every((type) => of(type).length === 1);
  if (!once || of("scout.intent").length !== of("scout.retry").length + 1) return "journal records are duplicated or missing";
  if (jobId !== jobIdFor(position) || !matchesPlan(identity, job, position)) return "job does not match the run plan";
  const scoutDigest = of("scout.done")[0].digest;
  const bound = (body) => body.tree === identity.tree && body.jobId === jobId;
  if (result.digest !== scoutDigest || !bound(result.body) || !isDeepStrictEqual(result.body.task, job.task)) return "scout evidence does not match";
  if (triage.digest !== of("triage.done").at(-1)?.digest || !bound(triage.body) || triage.body.scoutDigest !== scoutDigest) return "triage evidence does not match";
  return undefined;
}

function handoffProblem({ of, own }) {
  const scoutDigest = of("scout.done")[0].digest;
  const handoffs = own.filter((e) => e.type === "handoff");
  const intents = of("triage.intent").length;
  // A pass that adopted a finished triage verified nothing, so it has no intent.
  const verifying = splitPasses(own.map(eventLetter).join("")).filter((pass) => pass.includes("t") && !pass.includes("b")).length;
  const genuine = handoffs.every((e) => e.from === "scout" && e.to === "triage" && e.digest === scoutDigest);
  if (intents < 1 || handoffs.length < intents || intents > verifying || !genuine) return "handoff evidence does not match";
  return undefined;
}

function outcomeProblem({ job, result, triage, of }) {
  const suspects = result.body.result?.failures?.reduce((n, s) => n + s.failures.length, 0);
  let expected = suspects === 0 ? "clean-sample" : "failures";
  if (result.body.result?.status !== "ok") expected = "inconclusive";
  const outcomes = [...of("triage.done"), ...of("job.done")].map((e) => e.outcome);
  const control = job.task.kind === "control";
  if (triage.body.outcome !== expected || triage.body.verdicts?.length !== suspects || outcomes.some((o) => o !== expected) || triage.body.verdicts.some((v) => v.control !== control)) return "outcomes contradict each other";
  if (!totalsAgree(job.task, result.body.result ?? {})) return "measured totals contradict the task or outcome";
  return undefined;
}

/** Proof status per job, recomputed from disk: PROVEN, STALE, MISSING, HELD or UNFINISHED. */
export function verifyRun(runDir) {
  const identity = loadIdentity(runDir);
  const journal = readLines(journalFile(runDir));
  const events = readLines(eventsFile(runDir));
  const ids = new Set(journal.filter((e) => e.type === "job.start").map((e) => e.jobId));
  return [...ids].map((jobId, position) => {
    const entries = journal.filter((e) => e.jobId === jobId);
    const of = (type) => entries.filter((e) => e.type === type);
    const base = { jobId, scoutRuns: of("scout.intent").length, scoutRetries: of("scout.retry").length };
    if (!JOB_ID.test(jobId)) return { ...base, jobId: "invalid-job-id", proof: "STALE", reason: "untrusted job ID" };
    const files = paths(runDir, jobId);
    const job = readDefinition(files.job);
    Object.assign(base, { kind: job?.task?.kind, final: job?.final === true });
    const held = of("job.held").at(-1);
    if (held) return { ...base, proof: "HELD", reason: held.reason };
    if (of("job.done").length === 0) return { ...base, proof: "UNFINISHED" };
    const [result, triage] = [files.result, files.triage].map((file) => readSealed(file));
    const own = events.filter((e) => e.jobId === jobId);
    const evidence = { identity, jobId, position, job, result, triage, entries, own, of };
    const gap = evidenceGap(evidence);
    if (gap) return { ...base, proof: gap[0], reason: gap[1] };
    const problem = bindingProblem(evidence) ?? handoffProblem(evidence) ?? outcomeProblem(evidence) ?? historyProblem(evidence);
    if (problem) return { ...base, proof: "STALE", reason: problem };
    return { ...base, proof: "PROVEN", result: result.body.result, triage: triage.body };
  });
}

const finalIdentity = (identity) => ({ ...identity, config: { ...identity.config, controls: false, suiteEvery: 1 } });

// A saved run may be checked in another folder, so only the shape of its recorded path can be judged.
function isRunScratch(runId, scratch) {
  const ending = path.join(path.sep, "runs", runId, "state", "scratch");
  return typeof scratch === "string" && path.isAbsolute(scratch) && path.normalize(scratch) === scratch && scratch.endsWith(ending);
}

/** True only when a saved job is exactly what this run would plan at `position`, with scratch inside a run of this ID. */
export function matchesPlan(identity, job, position) {
  try {
    const final = job.final === true;
    if (final && identity.config.maxJobs) return false;
    runDirectory(identity.runId); // refuses an unsafe run ID
    const { scratch } = job.task;
    const expected = planJob(final ? finalIdentity(identity) : identity, position, scratch);
    if (expected.task.kind === "cases" && !isRunScratch(identity.runId, scratch)) return false;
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

/** Closed jobs whose process died before the heartbeat. One writer works one job, so at most one. */
function lostHeartbeats(finished, receipts) {
  const beats = new Set(receipts.filter((r) => r.type === "heartbeat").map((r) => r.jobId));
  const lost = [...finished].filter((jobId) => !beats.has(jobId));
  if (lost.length > 1) throw new Error("HOLD: more than one closed job has no heartbeat");
  return lost;
}

/** Refuses to resume when earlier records cannot be built on; returns the IDs of closed jobs. */
function closedJobs({ runDir, identity, journal, receipts }) {
  if (receipts.some((r) => r.type === "start" && r.identity !== identityDigest(identity))) throw new Error("HOLD: run identity changed since an earlier segment");
  if (receipts.some((r) => r.type === "stop" && r.status === "COMPLETE")) throw new Error("run is already complete");
  const closings = journal.filter((e) => e.type === "job.done" || e.type === "job.held");
  const finished = new Set(closings.map((e) => e.jobId));
  if (journal.some((e) => e.type === "child" && !finished.has(e.jobId) && isAlive(e.pid))) throw new Error("HOLD: a child of an unfinished job may still be running");
  const damaged = (j) => finished.has(j.jobId) && (j.proof === "STALE" || j.proof === "MISSING");
  if (closings.length !== finished.size || verifyRun(runDir).some(damaged)) throw new Error("HOLD: an earlier completion is duplicated, stale or missing evidence");
  return finished;
}

/** Reconciles interrupted jobs first: adopt what is proven, resume from checkpoints, hold the rest. */
async function reconcile({ runDir, identity, startedIds, finished, record, receipt, execute, scratch }) {
  // A job closed here gets its heartbeat like any other, or a later resume would count it as lost.
  const hold = (jobId, reason) => {
    record({ type: "job.held", jobId, reason });
    receipt("heartbeat", { jobId });
  };
  if (startedIds.some((id, position) => id !== jobIdFor(position))) throw new Error("HOLD: journal job IDs are not the planned sequence");
  for (const [position, jobId] of startedIds.entries()) {
    if (finished.has(jobId)) continue;
    const file = paths(runDir, jobId).job;
    if (!existsSync(file)) {
      hold(jobId, "job definition missing");
      continue;
    }
    const saved = readDefinition(file);
    if (!saved || !matchesPlan(identity, saved, position)) hold(jobId, "saved job plan does not match this run");
    // A worker writes into the scratch directory, so only this run's real one will do.
    else if (saved.task.scratch !== undefined && saved.task.scratch !== scratch) hold(jobId, "saved job names another scratch directory");
    else await execute(saved);
  }
}

/** Starts and executes jobs; `wasInterrupted` says whether a stop cut one short. */
function jobRunner({ runDir, record, receipt, signal, demo, log }) {
  let interrupted = false;
  const execute = async (job) => {
    const outcome = await runJob({ runDir, job, journal: readLines(journalFile(runDir)), record, signal });
    // A stopped job is left as a crash would leave it: no heartbeat.
    if (outcome.status === "stopped") interrupted = true;
    else receipt("heartbeat", { jobId: job.jobId });
    const summary = [job.jobId, job.task.kind, outcome.status, outcome.outcome].filter(Boolean).join(" ");
    log(outcome.reason ? `${summary}: ${outcome.reason}` : summary);
  };
  const startJob = async (job) => {
    if (demo.pause?.job === job.index) {
      if (demo.pause.stage === "scout") job.task = { ...job.task, pauseMs: demo.pause.ms };
      else job.triagePauseMs = demo.pause.ms;
    }
    // Definition first, so a crash can never leave a started job without one.
    writeAtomic(paths(runDir, job.jobId).job, JSON.stringify(job));
    record({ type: "job.start", jobId: job.jobId });
    await execute(job);
  };
  return { execute, startJob, wasInterrupted: () => interrupted };
}

/** Works the timed slots until the time, job limit, a stop or a changed tree ends them. */
async function runSlots({ identity, index, remaining, elapsed, signal, segment, scratch, record, startJob }) {
  const { config } = identity;
  let next = index;
  let slot = 0;
  while (!signal.aborted && elapsed() < remaining) {
    if (config.maxJobs && next >= config.maxJobs) break;
    const due = slot * config.intervalMs;
    if (due >= remaining) {
      await sleep(remaining - elapsed(), signal);
      continue;
    }
    if (elapsed() >= due + config.intervalMs && slot > 0) {
      record({ type: "slot.missed", slot, segment });
      slot += 1;
      continue;
    }
    await sleep(due - elapsed(), signal);
    if (signal.aborted) break;
    if (treeHash() !== identity.tree) return { index: next, holdReason: "source tree changed during the run" };
    await startJob(planJob(identity, next, scratch));
    next += 1;
    slot += 1;
  }
  return { index: next };
}

/** Final check: the project's own tests, shuffled, on the same tree. */
async function finalSuite({ runDir, identity, index, scratch, startJob }) {
  let proof = verifyRun(runDir).at(-1);
  // A final suite that a resume has just completed is finished work: do not run another.
  if (!(proof?.final && proof.proof === "PROVEN")) {
    const job = { ...planJob(finalIdentity(identity), index, scratch), final: true };
    await startJob(job);
    proof = verifyRun(runDir).find((j) => j.jobId === job.jobId);
  }
  if (proof?.proof !== "PROVEN") return "inconclusive";
  return proof.triage.outcome === "clean-sample" ? "passed" : proof.triage.outcome;
}

function runStatus({ config, holdReason, index, interrupted, aborted, total, finalCheck }) {
  if (holdReason) return "HELD";
  if (config.maxJobs) return index >= config.maxJobs && !interrupted ? "BOUNDED-DEMO" : "PARTIAL";
  return !aborted && total >= config.durationMs && finalCheck !== "not run" ? "COMPLETE" : "PARTIAL";
}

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
    const records = openRecords(runDir, identity);
    const { journal, receipts, record } = records;
    readLines(eventsFile(runDir), { repair: true });
    const finished = closedJobs({ runDir, identity, journal, receipts });
    const lost = lostHeartbeats(finished, receipts);
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch, { recursive: true });

    const segment = new Set(receipts.map((r) => r.segment)).size + 1;
    const before = observedMs(receipts);
    const started = process.hrtime.bigint();
    const elapsed = () => Number(process.hrtime.bigint() - started) / 1e6;
    const receipt = (type, extra = {}) => records.receipt({ type, segment, elapsedMs: Math.round(elapsed()), ...extra });
    receipt("start", { elapsedMs: 0, resumed: segment > 1, cpus: os.availableParallelism(), identity: identityDigest(identity) });
    for (const jobId of lost) receipt("heartbeat", { jobId, recovered: true });

    const { execute, startJob, wasInterrupted } = jobRunner({ runDir, record, receipt, signal: controller.signal, demo, log });
    const startedIds = [...new Set(journal.filter((e) => e.type === "job.start").map((e) => e.jobId))];
    await reconcile({ runDir, identity, startedIds, finished, record, receipt, execute, scratch });

    const remaining = config.maxJobs ? Infinity : Math.max(0, config.durationMs - before);
    const slots = await runSlots({ identity, index: startedIds.length, remaining, elapsed, signal: controller.signal, segment, scratch, record, startJob });
    const { index } = slots;
    let { holdReason } = slots;

    let finalCheck = "not run";
    if (!controller.signal.aborted && !holdReason && !config.maxJobs) finalCheck = await finalSuite({ runDir, identity, index, scratch, startJob });
    holdReason ??= identityProblems(runDir, identity)[0];

    const total = before + elapsed();
    const status = runStatus({ config, holdReason, index, interrupted: wasInterrupted(), aborted: controller.signal.aborted, total, finalCheck });
    receipt("stop", { status, totalObservedMs: Math.round(total), finalCheck, ...(holdReason ? { holdReason } : {}), stoppedBySignal: controller.signal.aborted });
    const report = writeReport(runDir);
    const { quality, problems } = assessRun(runDir);
    return { status, quality, problems, report, runDir, finalCheck };
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
    release();
  }
}

/** Folders of `runsRoot` that hold a run. Others, such as an old runs/published/, are left out. */
export function runsIn(runsRoot) {
  if (!existsSync(runsRoot)) return [];
  return readdirSync(runsRoot).filter((id) => isRunId(id) && existsSync(path.join(runsRoot, id, "identity.json")));
}

export const listRuns = () => runsIn(path.join(root, "runs"));
