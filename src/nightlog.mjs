// The log a person reads in the morning: a pure projection of records on disk. No record, no line.
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { JOB_ID, paths } from "./agents.mjs";
import { chainProblems, readLedger } from "./ledger.mjs";
import { redact } from "./process.mjs";
import { MAX_ROUNDS } from "./repair-model.mjs";
import { journalFile, ledgerPath, loadIdentity, observedMs, receiptsFile, runDirectory } from "./run-files.mjs";
import { readLines, readSealed, root, writeAtomic } from "./state.mjs";

const MAX_TEXT = 110;
const MAX_MESSAGE = 70;
const PICKED = "chose a small one";
const HOUR_MS = 3_600_000;
const FOLLOW_MS = 2000;
const STEPS = 8;
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;
const ABSOLUTE_PATH = /(^|[\s"'(=:])\/(?:[\w.@~+-]+\/)+[\w.@~+-]*/g;
const ANSI = { info: "", stopped: "\u001b[38;5;208m", passed: "\u001b[32m", failed: "\u001b[31m", agent: "\u001b[36m", reset: "\u001b[0m" };

/** One harmless line: untrusted text loses control characters, secrets and local paths. */
function cleanText(value, max = MAX_TEXT) {
  const flat = String(value).replaceAll(UNPRINTABLE, " ");
  const safe = redact(flat, { root }).replaceAll(ABSOLUTE_PATH, "$1<path>");
  return safe.replaceAll(/\s+/g, " ").trim().slice(0, max);
}

const line = (at, agent, text, tone = "info", max = MAX_TEXT) => ({ at, agent, text: cleanText(text, max), tone });
const two = (value) => String(value).padStart(2, "0");
const clockTime = (at) => `${two(new Date(at).getHours())}:${two(new Date(at).getMinutes())}`;
const dateOf = (at) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};
const hourKey = (at) => `${dateOf(at)} ${two(new Date(at).getHours())}`;
const count = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
const grouped = (value) => value.toLocaleString("en-US");
const plural = (n, word) => `${grouped(n)} ${word}${n === 1 ? "" : "s"}`;

// ---- the test night ----

function plannedText(config) {
  if (config.maxJobs) return `night shift started, bounded demo of ${plural(config.maxJobs, "job")}`;
  const minutes = Math.round(config.durationMs / 60_000);
  return `night shift started, planned for ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function startLines(receipts, identity) {
  // Segment 1 only: a later start must not pose as the beginning of the night.
  const first = receipts.find((r) => r.type === "start" && r.segment === 1);
  return first && identity?.config ? [line(first.at, "system", plannedText(identity.config))] : [];
}

const firstDone = (journal) => {
  const done = new Map();
  for (const entry of journal) {
    if (entry.type === "job.done" && !done.has(entry.jobId)) done.set(entry.jobId, entry);
  }
  return done;
};

function repeatedJobIds(journal) {
  const seen = new Set();
  const repeated = new Set();
  for (const { type, jobId } of journal) {
    if (type !== "job.done") continue;
    if (seen.has(jobId)) repeated.add(jobId);
    seen.add(jobId);
  }
  return repeated;
}

function resumedText(journal, at) {
  const before = journal.filter((e) => e.at <= at);
  const kept = `picked up again; ${plural(firstDone(before).size, "finished job")} kept`;
  const repeated = repeatedJobIds(journal).size;
  return repeated === 0 ? `${kept}, none repeated` : `${kept}, ${plural(repeated, "job")} done twice`;
}

/** The newest time anything was saved by one segment of the night. */
function lastSign(receipts, journal, start, next) {
  const own = receipts.filter((r) => r.segment === start.segment);
  const worked = journal.filter((e) => e.at >= start.at && e.at < next.at);
  return [...own, ...worked].map((r) => r.at).reduce((latest, at) => (at > latest ? at : latest), start.at);
}

function segmentLines(receipts, journal) {
  const starts = receipts.filter((r) => r.type === "start");
  return starts.slice(1).flatMap((next, index) => {
    const previous = starts[index];
    const resumed = line(next.at, "system", resumedText(journal, next.at));
    if (receipts.some((r) => r.type === "stop" && r.segment === previous.segment)) return [resumed];
    return [line(lastSign(receipts, journal, previous, next), "system", "process stopped (last sign of life)", "stopped"), resumed];
  });
}

/** The stop receipt of the newest segment, if that segment has one. */
function finalStop(receipts) {
  const index = receipts.findLastIndex((r) => r.type === "stop");
  const restarted = receipts.slice(index + 1).some((r) => r.type === "start");
  return index < 0 || restarted ? undefined : receipts[index];
}

function finishLines(receipts) {
  const stop = finalStop(receipts);
  if (!stop) return [];
  return [line(stop.at, "system", `shift finished: ${stop.status}`, stop.status === "COMPLETE" ? "passed" : "stopped")];
}

/** Report totals are only mentioned when a sealed record covers every job of the hour. */
function hourText(entries, byId) {
  const done = `${plural(entries.length, "test job")} done`;
  const cases = entries.map((e) => count(byId.get(e.jobId)?.cases));
  if (cases.includes(null)) return done;
  const total = cases.reduce((a, b) => a + b, 0);
  return total > 0 ? `${done}, ${plural(total, "random report")} checked` : done;
}

function scoutLines(journal, byId) {
  const hours = new Map();
  for (const entry of firstDone(journal).values()) {
    const key = hourKey(entry.at);
    hours.set(key, [...(hours.get(key) ?? []), entry]);
  }
  return [...hours.values()].map((entries) => line(entries.at(-1).at, "scout", hourText(entries, byId)));
}

function failureText(verdicts = []) {
  const real = verdicts.filter((v) => !v.control);
  const shown = real.length > 0 ? real : verdicts;
  const label = real.length === 0 && verdicts.length > 0 ? "planted control failure" : "failure";
  if (shown.some((v) => v.verdict === "reproducible")) {
    const reruns = shown.find((v) => v.verdict === "reproducible").attempts?.length - 1;
    return reruns > 0 ? `${label} found and confirmed ${reruns} of ${reruns} times` : `${label} found and confirmed`;
  }
  if (shown.some((v) => v.verdict === "intermittent")) return `${label} found, but it comes and goes`;
  return `${label} found`;
}

const unjudged = (entry) => entry.type === "job.held" || (entry.type === "job.done" && entry.outcome === "inconclusive");

// A held job says why in the journal; a finished one only in its sealed result.
function unjudgedLine(entry, byId) {
  const reason = entry.type === "job.held" ? entry.reason : byId.get(entry.jobId)?.reason;
  const text = "1 job could not be judged";
  return line(entry.at, "triage", reason ? `${text}: ${reason}` : text, "stopped");
}

function triageLine(entry, byId) {
  if (unjudged(entry)) return [unjudgedLine(entry, byId)];
  if (entry.type !== "job.done" || entry.outcome !== "failures") return [];
  return [line(entry.at, "triage", failureText(byId.get(entry.jobId)?.verdicts), "failed")];
}

function retryLine(entry) {
  if (entry.type !== "scout.retry") return [];
  const number = Number.parseInt(String(entry.jobId).replace("job-", ""), 10);
  return [line(entry.at, "system", `job ${number} was cut off, so it ran again`, "stopped")];
}

function nightLines(journal, receipts, identity, jobs) {
  const byId = new Map((jobs ?? []).map((job) => [job.jobId, job]));
  return [
    ...startLines(receipts, identity),
    ...scoutLines(journal, byId),
    ...journal.flatMap((entry) => [...triageLine(entry, byId), ...retryLine(entry)]),
    ...segmentLines(receipts, journal),
    ...finishLines(receipts),
  ];
}

// ---- the repair crew ----

// What is known about one repair after each record; `step` counts the eight steps a person sees.
const UPDATES = {
  "repair.picked": (repair, e) => ({ step: 1, issue: e.issue }),
  "fix.started": (repair, e) => ({ step: 2, round: e.round }),
  "fix.finished": () => ({ step: 3 }),
  "fix.failed": () => ({ step: 1 }),
  "checks.finished": (repair, e) => ({ step: 4, checks: { commit: e.commit, passed: e.tests === "passed" && e.exam === "passed" } }),
  "branch.pushed": (repair, e) => ({ step: repair.pull ? 6 : 5, pushed: e.commit }),
  "pull.opened": (repair, e) => ({ step: 6, pull: e.number }),
  "gate.observed": (repair, e) => ({ step: gateStep(repair, e.status), gate: { commit: e.commit, status: e.status } }),
  "repair.closed": (repair, e) => ({ step: STEPS, outcome: e.outcome }),
};

function gateStep(repair, status) {
  if (status === "passed") return 7;
  if (status !== "failed") return 6;
  return repair.round < MAX_ROUNDS ? 1 : 7;
}

function advance(repairs, record) {
  const before = repairs.get(record.repairId) ?? { repairId: record.repairId, step: 0, round: 0 };
  if (!record.repairId || !Object.hasOwn(UPDATES, record.type)) return before;
  const after = { ...before, ...UPDATES[record.type](before, record) };
  repairs.set(record.repairId, after);
  return after;
}

/** Ready only with passed checks and a passed gate for the very commit in the pull request. */
function isReady({ pushed, pull, checks, gate }) {
  return Boolean(pushed && pull) && checks?.passed === true && checks.commit === pushed && gate?.status === "passed" && gate.commit === pushed;
}

// The place is never cut, so the message gives up the room.
function pickedText({ issue }) {
  if (!issue) return PICKED;
  const where = issue.line ? `${issue.file} line ${issue.line}` : issue.file;
  const place = `(${cleanText(where, Infinity)})`;
  const room = MAX_TEXT - `${PICKED}:  ${place}`.length;
  const message = cleanText(issue.message, Math.max(0, Math.min(MAX_MESSAGE, room))).trimEnd();
  return [`${PICKED}:`, message, place].filter(Boolean).join(" ");
}

function finishedText(record, ledger) {
  const usage = ledger.findLast((r) => r.type === "fixer.usage" && r.repairId === record.repairId && r.round === record.round);
  const files = Array.isArray(record.files) ? record.files.length : count(record.files);
  const parts = [];
  if (files !== null) parts.push(plural(files, "file"));
  if (count(record.added) !== null && count(record.removed) !== null) parts.push(`+${record.added} -${record.removed} lines`);
  if (Number.isFinite(usage?.seconds)) parts.push(plural(Math.round(usage.seconds), "second"));
  return parts.length > 0 ? `Tirion finished: ${parts.join(", ")}` : "Tirion finished";
}

function checksText(record, ledger) {
  const detail = ledger.findLast((r) => r.type === "checks.detail" && r.repairId === record.repairId && r.commit === record.commit);
  const total = count(detail?.examTotal);
  const agreed = count(detail?.examAgreed);
  if (!total || agreed === null) return "all tests passed";
  return `all tests passed, ${grouped(agreed)} of ${grouped(total)} old jobs gave the same answers`;
}

function checksLine(record, repair, ledger) {
  if (repair.checks.passed) return line(record.at, "checks", checksText(record, ledger), "passed");
  return line(record.at, "checks", "checks did not pass, so nothing was sent out", "failed");
}

// A verdict for any other commit than the one pushed says nothing, so it prints nothing.
function gateLine(record, repair) {
  if (!record.commit || record.commit !== repair.pushed) return null;
  if (record.status === "passed") return line(record.at, "sonarqube", "quality gate: PASSED", "passed");
  if (record.status !== "failed") return null;
  const more = repair.round < MAX_ROUNDS ? ", trying once more" : "";
  return line(record.at, "sonarqube", `quality gate: FAILED${more}`, "failed");
}

function closedLine(record, repair) {
  if (record.outcome === "ready") return isReady(repair) ? line(record.at, "system", "ready for a person to merge", "passed") : null;
  return line(record.at, "system", `put aside: ${record.reason}`, record.outcome === "held" ? "stopped" : "failed");
}

function scanLine(record) {
  const found = count(record.found);
  const safe = count(record.safe);
  if (found === null || safe === null) return null;
  return line(record.at, "picker", `${plural(found, "SonarQube issue")} read, ${grouped(safe)} safe to fix`);
}

const LEDGER_LINES = {
  "scan.finished": scanLine,
  "repair.picked": (r, repair) => line(r.at, "picker", pickedText(repair), "info", Infinity),
  "fix.started": (r) => line(r.at, "fixer", r.attempt > 1 ? "Tirion was cut off, starting that fix again" : "Tirion is fixing it", r.attempt > 1 ? "stopped" : "info"),
  "fix.finished": (r, repair, ledger) => line(r.at, "fixer", finishedText(r, ledger)),
  "fix.failed": (r) => line(r.at, "fixer", `fix refused: ${r.reason}`, "failed"),
  "checks.finished": checksLine,
  "pull.opened": (r) => line(r.at, "github", `pull request ${count(r.number)} opened`),
  "branch.pushed": (r, repair) => (repair.round > 1 && repair.pull ? line(r.at, "github", `new try sent to pull request ${repair.pull}`) : null),
  "gate.pending": (r) => line(r.at, "sonarqube", "waiting for the quality gate"),
  "gate.observed": gateLine,
  "repair.closed": closedLine,
};

function crewRestartLines(record, previous, stopped, repairs) {
  const lines = stopped ? [] : [line(previous.at, "system", "repair crew process stopped (last sign of life)", "stopped")];
  const open = [...repairs.values()].filter((repair) => repair.outcome === undefined);
  const texts = open.map((r) => `repair crew picked up again at step ${r.step + 1} of ${STEPS} of repair ${r.repairId}`);
  if (texts.length === 0) texts.push("repair crew picked up again");
  return [...lines, ...texts.map((text) => line(record.at, "system", text))];
}

function crewLines(ledger) {
  const repairs = new Map();
  const waited = new Set();
  const crew = { seen: false, stopped: false };
  return ledger.flatMap((record, index) => {
    if (record.type === "crew.stopped") crew.stopped = true;
    if (record.type === "crew.started") {
      const lines = crew.seen ? crewRestartLines(record, ledger[index - 1] ?? record, crew.stopped, repairs) : [];
      Object.assign(crew, { seen: true, stopped: false });
      return lines;
    }
    const repair = advance(repairs, record);
    if (record.type === "gate.pending") {
      const key = `${record.repairId}:${record.commit}`;
      if (waited.has(key)) return [];
      waited.add(key);
    }
    const made = Object.hasOwn(LEDGER_LINES, record.type) ? LEDGER_LINES[record.type](record, repair, ledger) : null;
    return made ? [made] : [];
  });
}

/** Pure. `jobs` carries numbers from sealed records: { jobId, at, kind, outcome, cases, verdicts?, reason? }. */
export function storyLines({ journal = [], receipts = [], ledger = [], identity = null, jobs } = {}) {
  const lines = [...nightLines(journal, receipts, identity, jobs), ...crewLines(ledger)]
    .filter((entry) => !Number.isNaN(Date.parse(entry.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  // Hidden from comparisons; only the header of the rendered log needs it.
  return Object.defineProperty(lines, "runId", { value: identity?.runId });
}

// ---- the morning summary ----

const hoursOf = (ms) => Math.round((ms / HOUR_MS) * 100) / 100;

function reportsChecked(done, jobs) {
  const byId = new Map((jobs ?? []).map((job) => [job.jobId, job]));
  const cases = [...done.keys()].map((id) => count(byId.get(id)?.cases));
  return cases.includes(null) ? null : cases.reduce((a, b) => a + b, 0);
}

function interruptions(receipts) {
  const starts = receipts.filter((r) => r.type === "start");
  const unstopped = starts.slice(0, -1).filter((s) => !receipts.some((r) => r.type === "stop" && r.segment === s.segment));
  return { stops: unstopped.length, resumes: Math.max(0, starts.length - 1) };
}

function replayLedger(ledger) {
  const repairs = new Map();
  for (const record of ledger) advance(repairs, record);
  return [...repairs.values()];
}

function fixedIssue(repair) {
  const { repairId, issue, pull, pushed } = repair;
  return { repairId, rule: cleanText(issue?.rule ?? ""), file: cleanText(issue?.file ?? ""), message: cleanText(issue?.message ?? ""), pull, commit: pushed };
}

function repairSummary(ledger) {
  const closed = replayLedger(ledger).filter((r) => r.outcome !== undefined);
  const ready = closed.filter((r) => r.outcome === "ready" && isReady(r));
  const rejected = closed.filter((r) => r.outcome === "rejected").length;
  // A "ready" without its evidence counts as held, never as ready.
  const repairs = { ready: ready.length, rejected, held: closed.length - ready.length - rejected };
  return { repairs, issuesFixed: ready.map(fixedIssue) };
}

/** Closed repairs that are not ready, with why; a "ready" without its evidence counts as held. */
export function setAsideRepairs(ledger) {
  const closed = replayLedger(ledger).filter((r) => r.outcome !== undefined && !(r.outcome === "ready" && isReady(r)));
  return closed.map(({ repairId, outcome }) => {
    const record = ledger.findLast((r) => r.type === "repair.closed" && r.repairId === repairId);
    if (outcome === "ready") return { repairId, outcome: "held", reason: "called ready without complete evidence" };
    return { repairId, outcome, reason: record?.reason ?? "no reason recorded" };
  });
}

/** Repairs that were picked and have not been closed. */
export const openRepairs = (ledger) => replayLedger(ledger).filter((r) => r.outcome === undefined).length;

function tirionSummary(ledger) {
  const runs = new Map();
  for (const r of ledger) {
    if (r.type !== "fix.started" && r.type !== "fixer.usage") continue;
    const key = `${r.repairId}:${r.round}:${r.attempt}`;
    runs.set(key, r.type === "fixer.usage" ? r : (runs.get(key) ?? {}));
  }
  const all = [...runs.values()];
  const seconds = all.reduce((total, run) => total + (Number.isFinite(run.seconds) ? run.seconds : 0), 0);
  const known = all.every((run) => Number.isFinite(run.costUsd));
  return { runs: all.length, seconds, costUsd: known ? all.reduce((total, run) => total + run.costUsd, 0) : null };
}

export function shiftSummary({ journal = [], receipts = [], ledger = [], jobs } = {}) {
  const done = firstDone(journal);
  return {
    status: finalStop(receipts)?.status ?? "UNSTOPPED",
    hours: hoursOf(observedMs(receipts)),
    longestStretchHours: hoursOf(Math.max(0, ...receipts.map((r) => r.elapsedMs ?? 0))),
    jobsDone: done.size,
    reportsChecked: reportsChecked(done, jobs),
    ...interruptions(receipts),
    repeatedJobs: repeatedJobIds(journal).size,
    ...repairSummary(ledger),
    tirion: tirionSummary(ledger),
  };
}

// ---- rendering and files ----

const paint = (text, colour, on) => (on && colour ? `${colour}${text}${ANSI.reset}` : text);
const header = (runId) => [`NIGHTWATCH  ${cleanText(runId ?? "unknown")}`, "every line below is computed from saved records; see journal and ledger"];
const formatLine = ({ at, agent, text, tone }, colour = false) => `  ${clockTime(at)}  ${paint(agent.padEnd(9), ANSI.agent, colour)}  ${paint(text, ANSI[tone], colour)}`;

/** Lines as text, with a date line wherever the local date changes. */
function body(lines, colour, previous = "") {
  let date = previous;
  const out = [];
  for (const entry of lines) {
    if (dateOf(entry.at) !== date) {
      date = dateOf(entry.at);
      out.push(date);
    }
    out.push(formatLine(entry, colour));
  }
  return { out, date };
}

export function renderLog(lines, runId = lines.runId) {
  return `${[...header(runId), ...body(lines, false).out].join("\n")}\n`;
}

/** The sealed numbers of one finished job; a result that does not match the journal is left out. */
function sealedJob(runDir, journal, done) {
  if (!JOB_ID.test(done.jobId)) return [];
  const files = paths(runDir, done.jobId);
  const sealed = [["scout.done", files.result], ["triage.done", files.triage]].map(([type, file]) => {
    const found = readSealed(file);
    const recorded = journal.findLast((e) => e.type === type && e.jobId === done.jobId);
    return found.state === "valid" && found.digest === recorded?.digest ? found.body : null;
  });
  const [result, triage] = sealed;
  if (!result || !triage) return [];
  const cases = result.result?.status === "ok" ? (result.result.measured?.cases ?? 0) : 0;
  return [{ jobId: done.jobId, at: done.at, kind: result.task?.kind, outcome: triage.outcome, cases, verdicts: triage.verdicts, reason: result.result?.reason }];
}

/** `known` keeps the numbers of jobs already read: a finished job never changes. */
function jobNumbers(runDir, journal, done, known) {
  const cached = known.get(done.jobId);
  if (cached) return cached;
  const read = sealedJob(runDir, journal, done);
  if (read.length > 0) known.set(done.jobId, read);
  return read;
}

/** Reads only: a torn last line is ignored and nothing is repaired. */
function readRecords(runDir, known) {
  const journal = readLines(journalFile(runDir));
  const ledger = readLedger(ledgerPath(runDir));
  if (chainProblems(ledger).length > 0) throw new Error("HOLD: ledger chain is broken");
  const identity = existsSync(path.join(runDir, "identity.json")) ? loadIdentity(runDir) : { runId: path.basename(runDir) };
  const jobs = [...firstDone(journal).values()].flatMap((done) => jobNumbers(runDir, journal, done, known));
  return { journal, receipts: readLines(receiptsFile(runDir)), ledger, identity, jobs };
}

const sizeOf = (file) => statSync(file, { throwIfNoEntry: false })?.size ?? -1;

// The records are append-only, so an unchanged size means nothing new.
const recordSizes = (runDir) => [journalFile(runDir), receiptsFile(runDir), ledgerPath(runDir)].map(sizeOf).join(":");

function refresh(runDir, known = new Map()) {
  const lines = storyLines(readRecords(runDir, known));
  const file = path.join(runDir, "night.log");
  writeAtomic(file, renderLog(lines));
  return { lines, file };
}

export function writeNightLog(runDir) {
  return refresh(runDir).file;
}

/**
 * Each call rewrites the log and prints the lines not printed before. The summary of the running
 * hour still changes, so it waits until the hour is over or the caller says this is the last call.
 */
export function storyPrinter(runDir, { write = console.log, colour = false, now = () => new Date() } = {}) {
  const printed = new Set();
  let date = "";
  let headed = false;
  const known = new Map();
  let seen = "";
  return ({ final = false } = {}) => {
    const open = final ? "" : hourKey(now());
    // The hour belongs to the stamp: a finished hour is printed although no record was added.
    const stamp = `${recordSizes(runDir)}|${open}`;
    if (stamp === seen) return;
    const { lines } = refresh(runDir, known);
    seen = stamp;
    if (!headed) header(lines.runId).forEach((text) => write(text));
    headed = true;
    const key = (entry) => `${entry.at} ${entry.agent} ${entry.text}`;
    const fresh = lines.filter((entry) => !printed.has(key(entry)) && !(entry.agent === "scout" && hourKey(entry.at) === open));
    fresh.forEach((entry) => printed.add(key(entry)));
    const next = body(fresh, colour, date);
    date = next.date;
    next.out.forEach((text) => write(text));
  };
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { follow: { type: "boolean" } } });
  if (positionals.length !== 1) throw new Error("usage: node src/nightlog.mjs <run-id> [--follow]");
  const runDir = runDirectory(positionals[0]);
  if (!existsSync(runDir)) throw new Error("no such run");
  const print = storyPrinter(runDir, { colour: process.stdout.isTTY === true });
  print({ final: !values.follow });
  if (values.follow) {
    const timer = setInterval(() => {
      try {
        print();
      } catch (error) {
        clearInterval(timer);
        report(error);
      }
    }, FOLLOW_MS);
  }
}

// A stack trace would show local paths, so only the cleaned message is printed.
function report(error) {
  console.error(cleanText(error.message));
  process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    report(error);
  }
}
