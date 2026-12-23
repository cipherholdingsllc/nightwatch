// The morning report. It is derived only from state on disk and omits local paths and process IDs.
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chainProblems, headOf, readLedger } from "./ledger.mjs";
import { openRepairs, setAsideRepairs, shiftSummary } from "./nightlog.mjs";
import { chainSummaries } from "./run-chain.mjs";
import { isRunId, ledgerPath } from "./run-files.mjs";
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

/** Undefined without a ledger. One that cannot be read or verified is not intact. */
function readCrew(runDir) {
  const file = ledgerPath(runDir);
  if (!existsSync(file)) return undefined;
  try {
    const ledger = readLedger(file);
    return { intact: chainProblems(ledger).length === 0, ledger };
  } catch {
    // A corrupt record: the report says HELD instead of failing.
    return { intact: false, ledger: [] };
  }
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
  const problems = [...identityProblems(runDir, identity), ...telemetryProblems(receipts, journal), ...historyProblems(runDir, journal), ...recoveryProblems([...journal, ...readLines(eventsFile(runDir))], receipts), ...chainSummaries(identity, journal, receipts)];
  const check = (bad, problem) => bad && problems.push(problem);
  check(receipts.some((r) => r.type === "start" && r.identity !== identityDigest(identity)), "run identity changed between segments");
  check(jobs.length === 0, "no jobs ran");
  const crew = readCrew(runDir);
  check(crew?.intact === false, "the repair ledger is not intact");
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
  return { identity, receipts, journal, jobs, crew, status, longestMs, problems, quality: problems.length === 0 ? "CLEAN" : "NOT CLEAN" };
}

/** One entry per signature and verdict, most frequent first. */
function groupVerdicts(proven) {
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
  return [...groups.values()].sort((a, b) => b.occurrences - a.occurrences);
}

const describe = (g) => [
  `- **${g.verdict}** \`${g.signature}\` ${clean(g.testId)} — ${clean(g.errorType)}: ${clean(g.message)}`,
  `  - occurrences: ${g.occurrences}; attempts in first observation: ${g.attempts.join(", ")}; jobs: ${g.jobs.join(", ")}`,
  ...(g.inputSha256 ? [`  - input sha256: ${g.inputSha256}`] : []),
  `  - repro: \`${repro(g)}\``,
].join("\n");

function headerLines({ identity, status, problems, quality }, current) {
  const match = current ? "matches the checkout" : "STALE: checkout differs";
  return [
    "# NightWatch morning report",
    "",
    `Run \`${identity.runId}\` · tree \`${identity.tree.slice(0, 16)}\` (${match}) · status **${status}**`,
    "",
    `Local quality: **${quality}** (execution status and quality are separate; this is not an external quality or authenticity claim)`,
    ...problems.map((p) => `- ${clean(p)}`),
    "",
  ];
}

function targetText({ maxJobs, durationMs }) {
  if (maxJobs) return `a ${maxJobs}-job bounded demo (no duration target)`;
  return `${minutes(durationMs)} min target`;
}

const shortHead = (records) => clean(headOf(records)).slice(0, 16);

function chainLine({ identity, journal, receipts }) {
  if (identity.chained !== true) return "- the records of this run are not chained";
  return `- chain heads: journal ${shortHead(journal)}, receipts ${shortHead(receipts)}`;
}

function observedLines(assessed, stop) {
  const { identity, receipts, journal, longestMs } = assessed;
  return [
    "## Observed time",
    `- first start: ${receipts[0]?.at ?? "none"}`,
    `- last stop: ${stop ? stop.at : "none recorded"}`,
    `- monotonic observed: ${minutes(observedMs(receipts))} min of ${targetText(identity.config)}`,
    `- longest single segment: ${minutes(longestMs)} min (the total adds separate segments and is not continuous execution)`,
    `- segments: ${new Set(receipts.map((r) => r.segment)).size}; missed slots: ${journal.filter((e) => e.type === "slot.missed").length}`,
    chainLine(assessed),
    "",
  ];
}

const short = (commit) => clean(commit).slice(0, 12);
const readyLine = ({ message, file, pull, commit }) => `- ready: ${clean(message)} — ${clean(file)} — pull request ${clean(pull)}, commit ${short(commit)}`;
const setAsideLine = ({ repairId, outcome, reason }) => `- ${outcome} ${clean(repairId)}: ${clean(reason)}`;

function tirionLine({ runs, seconds, costUsd }) {
  const cost = costUsd === null ? "cost not fully reported" : `cost $${costUsd.toFixed(2)}`;
  const times = runs === 1 ? "time" : "times";
  return `Tirion ran ${runs} ${times}, ${Math.round(seconds)} seconds, ${cost}`;
}

function repairLines(crew, runId) {
  if (!crew) return [];
  if (!crew.intact) return ["## Repairs", "HELD: the repair ledger is not intact", ""];
  const { repairs, issuesFixed, tirion } = shiftSummary({ ledger: crew.ledger });
  const setAside = setAsideRepairs(crew.ledger);
  const open = openRepairs(crew.ledger);
  const example = issuesFixed[0]?.repairId ?? setAside[0]?.repairId ?? "REPAIR";
  return [
    "## Repairs",
    `- ready: ${repairs.ready}; rejected: ${repairs.rejected}; held: ${repairs.held}`,
    ...(open > 0 ? [`- still open: ${open}`] : []),
    ...issuesFixed.map(readyLine),
    ...setAside.map(setAsideLine),
    tirionLine(tirion),
    `Trail of one repair: \`npm run crew -- trace ${clean(runId)} ${clean(example)}\``,
    "",
  ];
}

function coverageLines({ jobs }, proven) {
  const count = (proof) => jobs.filter((j) => j.proof === proof).length;
  const outcome = (name) => proven.filter((j) => j.triage.outcome === name).length;
  return [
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
  ];
}

function findingLines(findings, controls) {
  return [
    "## Findings",
    findings.length === 0 ? "None observed." : findings.slice(0, 20).map(describe).join("\n"),
    ...(findings.length > 20 ? [`(${findings.length - 20} more signatures omitted)`] : []),
    "",
    "## Labelled controls (not product findings)",
    controls.length === 0 ? "None in this run." : controls.map(describe).join("\n"),
    "",
  ];
}

/** Judged by nobody, with the reason its sealed result gives. */
function inconclusiveLines(proven) {
  const explained = proven.filter((j) => j.triage.outcome === "inconclusive" && j.result.reason);
  if (explained.length === 0) return [];
  return [
    "## Inconclusive jobs",
    ...explained.slice(0, 20).map((j) => `- ${j.jobId}: ${clean(j.result.reason)}`),
    ...(explained.length > 20 ? [`(${explained.length - 20} more jobs omitted)`] : []),
    "",
  ];
}

function gapLine({ jobId, proof, reason }) {
  const why = reason ? ` — ${clean(reason)}` : "";
  return `- ${jobId}: ${proof}${why}`;
}

function holdLines(unresolved, holdReason) {
  return [
    "## Holds and gaps",
    unresolved.length === 0 ? "None." : unresolved.slice(0, 20).map(gapLine).join("\n"),
    ...(holdReason ? [`- run held: ${clean(holdReason)}`] : []),
    "",
  ];
}

function sonarLine(sonar) {
  if (sonar.status === "PENDING") return `- SonarQube: PENDING — ${sonar.reason}`;
  return `- SonarQube: ${sonar.findings} finding(s) reported for ${sonar.revision} ${JSON.stringify(sonar.bySeverity)}; not a gate verdict`;
}

function qualityLines(stop, sonar) {
  return [
    "## Quality checks",
    `- final shuffled suite: ${stop ? stop.finalCheck : "not run"}`,
    sonarLine(sonar),
    "- lint, type check, coverage: not configured",
    "- main branch status: not assessed",
    "",
  ];
}

function methodLines(crew) {
  const night = "Scout and Triage are Omega 1.9.0 agents driven by a fixed local policy.";
  if (!crew) return ["## Method", `${night} No language model was called and no code was edited.`, ""];
  return [
    "## Method",
    `${night} They called no language model and edited no code.`,
    "The repair crew is three Omega agents with a fixed local policy. Tirion (a coding tool that uses a language model) wrote the repairs in throwaway clones. No repair was merged by the program.",
    "",
  ];
}

function nextDecision({ stop, current, findings, unresolved, status, quality }) {
  if (!stop) return "The run has not stopped cleanly: check the process, then resume it.";
  if (!current) return "The source tree has changed since this run; start a new run before relying on it.";
  if (findings.length > 0) return `Reproduce signature ${findings[0].signature} and decide whether it is a parser defect or a check defect.`;
  if (unresolved.length > 0) return `Inspect ${unresolved.length} job(s) without proof before accepting the run.`;
  if (status !== "COMPLETE") return "The full-length run is still outstanding; decide whether to launch or resume it.";
  if (quality !== "CLEAN") return "Resolve the local quality problems listed above before accepting the run.";
  return "Review this report; no failures were observed in the sampled inputs (this is not proof of absence).";
}

/** Pull requests that wait for a person are named before anything else. */
function waitingLines(crew) {
  if (!crew?.intact) return [];
  const pulls = shiftSummary({ ledger: crew.ledger }).issuesFixed.map((issue) => clean(issue.pull));
  return pulls.length > 0 ? [`Pull requests waiting for a person: ${pulls.join(", ")}. Review each, then merge or close it.`] : [];
}

/** The header prints these two values from identity.json as they are, so their form is checked. */
function checkPrinted({ runId, tree }, expected) {
  if (typeof runId !== "string" || !isRunId(runId)) throw new Error("HOLD: identity.json has an invalid run ID");
  if (typeof tree !== "string" || tree.length !== expected.length || !/^[0-9a-f]+$/.test(tree)) throw new Error("HOLD: identity.json has an invalid tree digest");
}

export function buildReport(runDir, { sonarFile, revision } = {}) {
  const digest = treeHash();
  checkPrinted(loadIdentity(runDir) ?? {}, digest);
  const assessed = assessRun(runDir);
  const { identity, receipts, jobs, crew, status, quality } = assessed;
  const proven = jobs.filter((j) => j.proof === "PROVEN");
  const unresolved = jobs.filter((j) => j.proof !== "PROVEN");
  const stop = receipts.findLast((r) => r.type === "stop");
  const lastStop = receipts.at(-1) === stop ? stop : undefined;
  const current = digest === identity.tree;
  const all = groupVerdicts(proven);
  const findings = all.filter((g) => !g.control);
  const controls = all.filter((g) => g.control);

  return [
    ...headerLines(assessed, current),
    ...observedLines(assessed, lastStop),
    ...repairLines(crew, identity.runId),
    ...coverageLines(assessed, proven),
    ...findingLines(findings, controls),
    ...inconclusiveLines(proven),
    ...holdLines(unresolved, stop?.holdReason),
    ...qualityLines(lastStop, sonarStatus(sonarFile, revision)),
    ...methodLines(crew),
    "## Next human decision",
    ...waitingLines(crew),
    nextDecision({ stop, current, findings, unresolved, status, quality }),
    "",
  ].join("\n");
}

export function writeReport(runDir, options, text = buildReport(runDir, options)) {
  const file = path.join(runDir, "public/report.md");
  writeAtomic(file, text);
  return file;
}
