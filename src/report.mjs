// The morning report. It is derived only from state on disk and omits local paths and process IDs.
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { eventsFile, identityDigest, identityProblems, loadIdentity, observedMs, receiptsFile, verifyRun, journalFile } from "./runner.mjs";
import { sonarStatus } from "./sonar.mjs";
import { readLines, root, treeHash, writeAtomic } from "./state.mjs";

const clean = (value) => String(value).replaceAll(root, "<project>").replaceAll(os.homedir(), "~").replace(/[\r\n|`]+/g, " ").slice(0, 200);
const minutes = (ms) => (ms / 60_000).toFixed(2);
const sum = (jobs, key) => jobs.reduce((total, job) => total + (job.result?.measured?.[key] ?? 0), 0);

function repro(verdict) {
  const unit = verdict.unit;
  if (unit.kind === "suite") return `TZ=${unit.tz} node --test --test-randomize --test-random-seed=${unit.seed} --test-concurrency=${unit.concurrency} test/unit/*.test.mjs`;
  const spec = unit.kind === "control" ? { kind: "control", mode: unit.mode } : { kind: "cases", cases: unit.cases };
  return `npm run repro -- '${JSON.stringify(spec)}'`;
}

const whole = (value) => Number.isInteger(value) && value >= 0;

/** Local shape of one receipt. */
function validReceipt(r) {
  if (!whole(r.segment) || r.segment === 0 || !whole(r.elapsedMs)) return false;
  if (r.type === "start") return r.elapsedMs === 0 && typeof r.identity === "string";
  if (r.type === "heartbeat") return typeof r.jobId === "string";
  return r.type === "stop" && ["COMPLETE", "PARTIAL", "HELD", "BOUNDED-DEMO"].includes(r.status) && whole(r.totalObservedMs) && typeof r.finalCheck === "string" && typeof r.stoppedBySignal === "boolean";
}

/** Every record belongs to a started job, and jobs are worked one at a time in plan order. */
function historyProblems(runDir, journal) {
  const problems = [];
  const order = new Map([...new Set(journal.filter((e) => e.type === "job.start").map((e) => e.jobId))].map((id, i) => [id, i]));
  const files = [journalFile(runDir), eventsFile(runDir), receiptsFile(runDir)];
  if (files.some((file) => existsSync(file) && !/(^|\n)$/.test(readFileSync(file, "utf8")))) problems.push("a state file ends in a torn record");
  for (const [name, records] of [["journal", journal.filter((e) => e.type !== "slot.missed")], ["event", readLines(eventsFile(runDir))]]) {
    const positions = records.map((r) => order.get(r.jobId));
    if (positions.includes(undefined)) problems.push(`orphan ${name} record`);
    else if (positions.some((p, i) => i > 0 && p < positions[i - 1])) problems.push(`${name} records are out of order`);
  }
  return problems;
}

/** Receipts must form numbered segments, with one heartbeat for each completed job. */
function telemetryProblems(receipts, journal) {
  const problems = new Set();
  const segments = [...new Set(receipts.map((r) => r.segment))];
  if (segments.some((segment, i) => segment !== i + 1)) problems.add("receipt segments are not sequential");
  if (receipts.some((r) => !validReceipt(r))) problems.add("a receipt is incomplete or malformed");
  if (receipts.some((r, i) => i > 0 && r.segment < receipts[i - 1].segment)) problems.add("receipt segments are interleaved");
  if (receipts.some((r, i) => r.type === "stop" && r.status === "COMPLETE" && i !== receipts.length - 1)) problems.add("receipts continue after completion");
  // A stop receipt's total is taken just before its own elapsed time, so only rounding and jitter separate them.
  if (receipts.some((r, i) => r.type === "stop" && !(Math.abs(r.totalObservedMs - observedMs(receipts.slice(0, i + 1))) <= 50))) problems.add("observed time disagrees with the stop receipt");
  for (const segment of segments) {
    const own = receipts.filter((r) => r.segment === segment);
    if (own[0].type !== "start" || own.filter((r) => r.type === "start").length !== 1) problems.add("a segment has a missing or duplicate start receipt");
    if (own.filter((r) => r.type === "stop").length > 1) problems.add("duplicate stop receipt");
    if (own.some((r, i) => r.type === "stop" && i !== own.length - 1)) problems.add("receipts continue after a stop");
    if (own.some((r, i) => !Number.isFinite(r.elapsedMs) || (i > 0 && r.elapsedMs < own[i - 1].elapsedMs))) problems.add("receipt times are inconsistent");
  }
  const ids = (type) => journal.filter((e) => e.type === type).map((e) => e.jobId);
  const started = new Set(ids("job.start"));
  const beats = receipts.filter((r) => r.type === "heartbeat").map((r) => r.jobId);
  if (new Set(beats).size !== beats.length || beats.some((id) => !started.has(id))) problems.add("duplicate or unknown heartbeat");
  if (ids("job.done").some((id) => !beats.includes(id))) problems.add("a completed job has no heartbeat");
  const closed = journal.filter((e) => (e.type === "job.done" || e.type === "job.held") && beats.includes(e.jobId)).map((e) => e.jobId);
  if (closed.join() !== beats.join()) problems.add("heartbeat order disagrees with the journal");
  if ([...ids("job.done"), ...ids("job.held")].some((id) => !started.has(id))) problems.add("a job was closed without being started");
  return [...problems];
}

const RECOVERABLE = new Set(["checkpoint", "triage.done", "heartbeat"]);

/** Only a restart restores bookkeeping, and a lost heartbeat is written right after its start receipt. */
function recoveryProblems(records, receipts) {
  const restarted = new Set(receipts.map((r) => r.segment)).size > 1;
  const unexplained = (r) => r.recovered !== undefined && !(restarted && r.recovered === true && RECOVERABLE.has(r.type));
  const misplaced = (r, i) => r.type === "heartbeat" && r.recovered === true && !(r.segment > 1 && receipts[i - 1]?.type === "start" && receipts[i - 1].segment === r.segment);
  return [...records, ...receipts].some(unexplained) || receipts.some(misplaced) ? ["a recovered record without a restart"] : [];
}

/** A process start resumes a job at most once, so more workflow starts than segments is unexplained. */
function restartedTooOften(events, receipts) {
  const segments = receipts.filter((r) => r.type === "start").length;
  const starts = new Map();
  for (const e of events.filter((entry) => entry.kind === "workflow.started")) starts.set(e.jobId, (starts.get(e.jobId) ?? 0) + 1);
  return [...starts.values()].some((count) => count > segments);
}

/** Recomputes local quality from disk. CLEAN says nothing about authenticity or external quality. */
export function assessRun(runDir) {
  const identity = loadIdentity(runDir);
  const receipts = readLines(receiptsFile(runDir));
  const journal = readLines(journalFile(runDir));
  const jobs = verifyRun(runDir);
  const { config } = identity;
  const stop = receipts.findLast((r) => r.type === "stop");
  const stopped = stop && receipts.at(-1) === stop;
  const total = observedMs(receipts);
  const problems = [...identityProblems(runDir, identity), ...telemetryProblems(receipts, journal), ...historyProblems(runDir, journal), ...recoveryProblems([...journal, ...readLines(eventsFile(runDir))], receipts)];
  const check = (bad, problem) => bad && problems.push(problem);
  check(receipts.some((r) => r.type === "start" && r.identity !== identityDigest(identity)), "run identity changed between segments");
  check(jobs.length === 0, "no jobs ran");
  check(restartedTooOften(readLines(eventsFile(runDir)), receipts), "a job restarted more often than the run did");
  check(jobs.some((j) => j.proof !== "PROVEN"), "some jobs are held, stale, missing or unfinished");
  const proven = jobs.filter((j) => j.proof === "PROVEN");
  check(proven.some((j) => j.triage.outcome === "inconclusive" || j.triage.verdicts.some((v) => v.verdict === "inconclusive")), "inconclusive evidence");
  check(proven.some((j) => j.triage.verdicts.some((v) => !v.control)), "failures were observed");
  check(proven.some((j) => j.result.measured?.omittedSuspects > 0), "some suspects were omitted and not verified");
  const final = jobs.at(-1);
  const passed = !config.maxJobs && final?.final === true && final.proof === "PROVEN" && final.triage.outcome === "clean-sample";
  check(!passed, "final suite is missing or did not pass");
  check(!stopped, "no final stop receipt");
  if (stopped) {
    check(stop.status !== "COMPLETE" || stop.stoppedBySignal || stop.holdReason, "execution did not complete");
    check((stop.finalCheck === "passed") !== passed, "final check receipt disagrees with the evidence");
    check(stop.status === "COMPLETE" && total + 5 < config.durationMs, "observed time is short of the target");
  }
  let status = stopped ? stop.status : "UNSTOPPED";
  if (status === "COMPLETE" && (config.maxJobs || total + 5 < config.durationMs || stop.finalCheck === "not run")) status = "PARTIAL";
  const longestMs = Math.max(0, ...receipts.map((r) => r.elapsedMs ?? 0));
  return { identity, receipts, journal, jobs, status, longestMs, problems, quality: problems.length === 0 ? "CLEAN" : "NOT CLEAN" };
}

export function buildReport(runDir, { sonarFile, revision } = {}) {
  const { identity, receipts, journal, jobs, status, longestMs, problems, quality } = assessRun(runDir);
  const proven = jobs.filter((j) => j.proof === "PROVEN");
  const stop = receipts.findLast((r) => r.type === "stop");
  const stopped = stop && receipts.at(-1) === stop;
  const count = (proof) => jobs.filter((j) => j.proof === proof).length;
  const outcome = (name) => proven.filter((j) => j.triage.outcome === name).length;
  const current = treeHash() === identity.tree;

  const groups = new Map();
  for (const job of proven) {
    for (const v of job.triage.verdicts) {
      const key = `${v.signature}:${v.verdict}:${v.control}`;
      const group = groups.get(key) ?? { ...v, occurrences: 0, jobs: [] };
      group.occurrences += 1;
      if (group.jobs.length < 3) group.jobs.push(job.jobId);
      groups.set(key, group);
    }
  }
  const all = [...groups.values()].sort((a, b) => b.occurrences - a.occurrences);
  const findings = all.filter((g) => !g.control);
  const controls = all.filter((g) => g.control);
  const describe = (g) => [
    `- **${g.verdict}** \`${g.signature}\` ${clean(g.testId)} — ${clean(g.errorType)}: ${clean(g.message)}`,
    `  - occurrences: ${g.occurrences}; attempts in first observation: ${g.attempts.join(", ")}; jobs: ${g.jobs.join(", ")}`,
    ...(g.inputSha256 ? [`  - input sha256: ${g.inputSha256}`] : []),
    `  - repro: \`${repro(g)}\``,
  ].join("\n");

  const sonar = sonarStatus(sonarFile, revision);
  const unresolved = jobs.filter((j) => j.proof !== "PROVEN");
  let next = "Review this report; no failures were observed in the sampled inputs (this is not proof of absence).";
  if (!stop) next = "The run has not stopped cleanly: check the process, then resume it.";
  else if (!current) next = "The source tree has changed since this run; start a new run before relying on it.";
  else if (findings.length > 0) next = `Reproduce signature ${findings[0].signature} and decide whether it is a parser defect or a check defect.`;
  else if (unresolved.length > 0) next = `Inspect ${unresolved.length} job(s) without proof before accepting the run.`;
  else if (status !== "COMPLETE") next = "The full-length run is still outstanding; decide whether to launch or resume it.";
  else if (quality !== "CLEAN") next = "Resolve the local quality problems listed above before accepting the run.";

  return [
    "# NightWatch morning report",
    "",
    `Run \`${identity.runId}\` · tree \`${identity.tree.slice(0, 16)}\` (${current ? "matches the checkout" : "STALE: checkout differs"}) · status **${status}**`,
    "",
    `Local quality: **${quality}** (execution status and quality are separate; this is not an external quality or authenticity claim)`,
    ...problems.map((p) => `- ${clean(p)}`),
    "",
    "## Observed time",
    `- first start: ${receipts[0]?.at ?? "none"}`,
    `- last stop: ${stopped ? stop.at : "none recorded"}`,
    `- monotonic observed: ${minutes(observedMs(receipts))} min of ${identity.config.maxJobs ? `a ${identity.config.maxJobs}-job bounded demo (no duration target)` : `${minutes(identity.config.durationMs)} min target`}`,
    `- longest single segment: ${minutes(longestMs)} min (the total adds separate segments and is not continuous execution)`,
    `- segments: ${new Set(receipts.map((r) => r.segment)).size}; missed slots: ${journal.filter((e) => e.type === "slot.missed").length}`,
    "",
    "## Coverage and counts",
    `- jobs started: ${jobs.length}; proven: ${proven.length}; held: ${count("HELD")}; stale: ${count("STALE")}; missing: ${count("MISSING")}; unfinished: ${count("UNFINISHED")}`,
    `- generated cases: ${sum(proven, "cases")} (${sum(proven, "mutated")} deliberately malformed), ${(sum(proven, "bytes") / 1e6).toFixed(1)} MB parsed`,
    `- project suite runs: ${proven.filter((j) => j.kind === "suite").length} (${sum(proven, "suiteTests")} test executions, ${sum(proven, "suiteFail")} failed)`,
    `- suspects omitted from verification: ${sum(proven, "omittedSuspects")}`,
    `- labelled control jobs: ${proven.filter((j) => j.kind === "control").length}`,
    `- job outcomes: clean sample ${outcome("clean-sample")}, with failures ${outcome("failures")}, inconclusive ${outcome("inconclusive")}`,
    `- scout task attempts: ${jobs.reduce((n, j) => n + j.scoutRuns, 0)}`,
    `- interrupted scout tasks safely run again: ${proven.reduce((n, j) => n + j.scoutRetries, 0)}`,
    "",
    "## Findings",
    findings.length === 0 ? "None observed." : findings.slice(0, 20).map(describe).join("\n"),
    ...(findings.length > 20 ? [`(${findings.length - 20} more signatures omitted)`] : []),
    "",
    "## Labelled controls (not product findings)",
    controls.length === 0 ? "None in this run." : controls.map(describe).join("\n"),
    "",
    "## Holds and gaps",
    unresolved.length === 0 ? "None." : unresolved.slice(0, 20).map((j) => `- ${j.jobId}: ${j.proof}${j.reason ? ` — ${clean(j.reason)}` : ""}`).join("\n"),
    ...(stop?.holdReason ? [`- run held: ${clean(stop.holdReason)}`] : []),
    "",
    "## Quality checks",
    `- final shuffled suite: ${stopped ? stop.finalCheck : "not run"}`,
    `- SonarQube: ${sonar.status === "PENDING" ? `PENDING — ${sonar.reason}` : `${sonar.findings} finding(s) reported for ${sonar.revision} ${JSON.stringify(sonar.bySeverity)}; not a gate verdict`}`,
    "- lint, type check, coverage: not configured",
    "- main branch status: not assessed",
    "",
    "## Method",
    "Scout and Triage are Omega 1.9.0 agents driven by a fixed local policy. No language model was called and no code was edited.",
    "",
    "## Next human decision",
    next,
    "",
  ].join("\n");
}

export function writeReport(runDir, options) {
  const file = path.join(runDir, "public/report.md");
  writeAtomic(file, buildReport(runDir, options));
  return file;
}
