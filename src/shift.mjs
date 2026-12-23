#!/usr/bin/env node
// Starts the whole night shift with one command and keeps its two children alive.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { storyPrinter, writeNightLog } from "./nightlog.mjs";
import { redact } from "./process.mjs";
import { assessRun, writeReport } from "./report.mjs";
import { createRun, loadIdentity, observedMs, receiptsFile, runDirectory } from "./runner.mjs";
import { acquireLock, appendLine, isAlive, readLines, root } from "./state.mjs";

const HOUR_MS = 3_600_000;
const RESTART_DELAYS_MS = [2000, 10_000, 30_000];
const GRACES = { disconnectMs: 20_000, killMs: 10_000, oldChildMs: 30_000 };
const POLL_MS = 2000;
// cli.mjs does not watch its channel, so this makes the test night stop when the shift goes away.
// The channel is unreferenced, or listening would keep a finished child alive.
const PARENT_WATCH = 'process.on("disconnect", () => process.kill(process.pid, "SIGTERM")); process.channel?.unref();';
const STOP_WITH_PARENT = `data:text/javascript,${encodeURIComponent(PARENT_WATCH)}`;

/** `history` holds the times (ms) at which one child ended unexpectedly, oldest first. */
export function restartDecision(history, now) {
  const recent = history.filter((at) => now - at < HOUR_MS);
  if (recent.length === 0) return { action: "restart", waitMs: 0 };
  if (recent.length > RESTART_DELAYS_MS.length) return { action: "give-up", waitMs: 0 };
  const waitMs = Math.max(0, recent.at(-1) + RESTART_DELAYS_MS[recent.length - 1] - now);
  return { action: waitMs > 0 ? "wait" : "restart", waitMs };
}

const realClock = {
  now: () => Date.now(),
  async sleep(ms, signal) {
    try {
      await delay(ms, undefined, { signal });
    } catch (error) {
      // An abort only ends the wait early; the caller looks at the signal.
      if (error.name !== "AbortError") throw error;
    }
  },
};

const shiftFile = (runDir) => path.join(runDir, "state/shift.jsonl");
const ledgerOf = (runDir) => path.join(runDir, "repairs/ledger.jsonl");
const isComplete = (runDir) => readLines(receiptsFile(runDir)).some((r) => r.type === "stop" && r.status === "COMPLETE");

/** Where a child writes how it ended. */
const recordsOf = (runDir, name) => readLines(name === "crew" ? ledgerOf(runDir) : receiptsFile(runDir));

/** Exit code 1 is also what a crash gives, so it counts as an end only when the child recorded one. */
function endedNormally(runDir, name, { code, signal, before }) {
  if (name === "night" && isComplete(runDir)) return true;
  if (signal !== null || (code !== 0 && code !== 1)) return false;
  // Only a record this child wrote says anything about how it ended.
  const last = recordsOf(runDir, name).slice(before).at(-1);
  if (name === "crew") {
    const recorded = last?.type === "crew.stopped";
    // A crew that stopped on a signal nobody here sent is started again.
    if (recorded && last.reason === "stopped by signal") return false;
    return code === 0 || recorded;
  }
  if (code === 0) return true;
  // A night that stopped on a signal nobody here sent is started again.
  return last?.type === "stop" && !last.stoppedBySignal;
}

function hasOpenRepair(runDir) {
  const records = readLines(ledgerOf(runDir));
  const closed = new Set(records.filter((r) => r.type === "repair.closed").map((r) => r.repairId));
  return records.some((r) => r.type === "repair.picked" && !closed.has(r.repairId));
}

/** A complete night is never started again; only a crew with an open repair is. */
function childrenToRun(runDir, commands) {
  if (!isComplete(runDir)) return Object.keys(commands);
  if (commands.crew && hasOpenRepair(runDir)) return ["crew"];
  throw new Error("this run is already complete; start a new one without --resume");
}

/** The night's exit code says it; a night that was not seen to end is judged from its records. */
function nightWasClean(runDir, end) {
  if (end?.code === 0 || end?.code === 1) return end.code === 0;
  try {
    return assessRun(runDir).quality === "CLEAN";
  } catch {
    return false; // what cannot be read is not shown to be clean
  }
}

/** Closes the channel first and only then uses signals. */
function stopChild(child, { disconnectMs, killMs }) {
  if (child.connected) child.disconnect();
  let hardStop;
  const softStop = setTimeout(() => {
    child.kill("SIGTERM");
    hardStop = setTimeout(() => child.kill("SIGKILL"), killMs);
  }, disconnectMs);
  child.once("exit", () => {
    clearTimeout(softStop);
    clearTimeout(hardStop);
  });
}

function waitForEnd(child, { signal, graces }) {
  return new Promise((resolve) => {
    const stop = () => stopChild(child, graces);
    const done = (code, killedBy) => {
      signal.removeEventListener("abort", stop);
      resolve({ code, signal: killedBy });
    };
    child.once("exit", done);
    child.on("error", () => {
      // Without a pid nothing was started, so no exit will follow.
      if (!child.pid) done(-1, null);
    });
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

async function runOnce(shift, name) {
  shift.segments[name] = (shift.segments[name] ?? 0) + 1;
  const segment = shift.segments[name];
  const before = recordsOf(shift.runDir, name).length;
  // Detached, so a terminal's Ctrl-C reaches only the shift, which then stops the children in order.
  const child = spawn(process.execPath, shift.commands[name](), { cwd: root, stdio: ["ignore", "ignore", "inherit", "ipc"], detached: true });
  const ended = waitForEnd(child, shift);
  appendLine(shiftFile(shift.runDir), { type: "child.started", child: name, segment, code: null, signal: null, pid: child.pid ?? null });
  const end = await ended;
  appendLine(shiftFile(shift.runDir), { type: "child.ended", child: name, segment, ...end });
  return { segment, before, ...end };
}

/** Resolves false when this child must not be started again. */
async function waitToRestart(shift, history) {
  let decision = restartDecision(history, shift.clock.now());
  while (decision.action === "wait" && !shift.signal.aborted) {
    await shift.clock.sleep(decision.waitMs, shift.signal);
    decision = restartDecision(history, shift.clock.now());
  }
  return decision.action !== "give-up";
}

function giveUp(shift, name, { segment, code, signal }) {
  appendLine(shiftFile(shift.runDir), { type: "gave.up", child: name, segment, code, signal });
  shift.print(`the ${name} process kept stopping; giving up and stopping the whole shift`);
  shift.gaveUp = true;
  shift.controller.abort();
}

/** Resolves with the end of a child that finished by itself. */
async function superviseChild(shift, name) {
  const history = [];
  while (!shift.signal.aborted) {
    const end = await runOnce(shift, name);
    if (shift.signal.aborted) return;
    if (endedNormally(shift.runDir, name, end)) return end;
    history.push(shift.clock.now());
    shift.print(`the ${name} process ended unexpectedly`);
    const again = await waitToRestart(shift, history);
    if (!again) giveUp(shift, name, end);
  }
}

/** Children of an earlier shift stop by themselves; they are only watched, never signalled. */
async function waitForOldChildren(records, timeoutMs) {
  const key = (r) => `${r.child}:${r.segment}`;
  const ended = new Set(records.filter((r) => r.type === "child.ended").map(key));
  const open = records.filter((r) => r.type === "child.started" && Number.isInteger(r.pid) && r.pid > 0 && !ended.has(key(r)));
  const deadline = Date.now() + timeoutMs;
  let alive = open.some((r) => isAlive(r.pid));
  while (alive) {
    if (Date.now() >= deadline) throw new Error("HOLD: a child of the earlier shift is still running; try again when it has ended");
    await delay(Math.min(250, timeoutMs));
    alive = open.some((r) => isAlive(r.pid));
  }
}

function lastSegments(records) {
  const segments = {};
  for (const r of records) {
    if (r.type === "child.started") segments[r.child] = Math.max(segments[r.child] ?? 0, r.segment);
  }
  return segments;
}

/** A log that cannot be read must not stop the shift, but it is said once. */
function quietly(print, action) {
  let told = false;
  return (options) => {
    try {
      action(options);
    } catch (error) {
      if (!told) print(`night log unavailable: ${redact(error.message, { root })}`);
      told = true;
    }
  };
}

/** The night wrote its report before the crew was done, so it is written once more. */
function refreshReport(runDir, print) {
  if (!existsSync(path.join(runDir, "public/report.md")) || !existsSync(ledgerOf(runDir))) return;
  try {
    writeReport(runDir);
  } catch (error) {
    print(`report not updated: ${redact(error.message, { root })}`);
  }
}

function printPaths(runDir, print) {
  const log = writeNightLog(runDir);
  const report = path.join(runDir, "public/report.md");
  print(`log: ${path.relative(root, log)}`);
  print(`report: ${existsSync(report) ? path.relative(root, report) : "not written"}`);
}

/** `commands` maps a child name ("night", "crew") to a function giving its Node arguments. */
export async function runShift({ runDir, commands, clock = realClock, signal, print = console.log, colour = false, graces = {}, pollMs = POLL_MS }) {
  const lockDirectory = path.join(runDir, "shift-lock");
  mkdirSync(lockDirectory, { recursive: true });
  mkdirSync(path.join(runDir, "state"), { recursive: true });
  const release = acquireLock(lockDirectory);
  try {
    const limits = { ...GRACES, ...graces };
    const past = readLines(shiftFile(runDir), { repair: true });
    await waitForOldChildren(past, limits.oldChildMs);
    // Decided only now: an old night may have completed while it was waited for.
    const names = childrenToRun(runDir, commands);
    let night;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const shift = { runDir, commands, clock, print, graces: limits, controller, signal: controller.signal, segments: lastSegments(past), gaveUp: false };
    const tell = quietly(print, storyPrinter(runDir, { write: print, colour }));
    const timer = setInterval(tell, pollMs);
    try {
      const ends = await Promise.all(names.map((name) => superviseChild(shift, name)));
      night = ends[names.indexOf("night")];
    } finally {
      clearInterval(timer);
      // Stops a surviving child when the other supervisor failed.
      abort();
      signal?.removeEventListener("abort", abort);
    }
    tell({ final: true });
    refreshReport(runDir, print);
    quietly(print, () => printPaths(runDir, print))();
    if (shift.gaveUp) return { status: "gave-up" };
    if (signal?.aborted) return { status: "stopped" };
    return { status: nightWasClean(runDir, night) ? "done" : "not-clean" };
  } finally {
    release();
  }
}

function openRun(values) {
  if (values.resume) {
    if (values["run-id"] || values.minutes || values["interval-seconds"]) throw new Error("--resume takes the run's original settings; only --no-repairs may be added");
    if (!existsSync(runDirectory(values.resume))) throw new Error("no such run");
    return values.resume;
  }
  const overrides = {};
  if (values.minutes) overrides.durationMs = Number(values.minutes) * 60_000;
  if (values["interval-seconds"]) overrides.intervalMs = Number(values["interval-seconds"]) * 1000;
  return createRun(values["run-id"], overrides);
}

/** The crew gets what is left of the night, also when it is started again. */
function crewMinutes(runDir) {
  const left = loadIdentity(runDir).config.durationMs - observedMs(readLines(receiptsFile(runDir)));
  return String(Math.max(1, Math.ceil(left / 60_000)));
}

function shiftCommands(runId, repairs) {
  const script = (name) => path.join(root, "src", name);
  const night = () => ["--import", STOP_WITH_PARENT, script("cli.mjs"), "night", "--resume", runId];
  if (!repairs) return { night };
  return { night, crew: () => [script("crew.mjs"), "run", runId, "--minutes", crewMinutes(runDirectory(runId))] };
}

/** Done and stopped leave the exit code at 0. */
export function exitCodeFor({ status }) {
  if (status === "not-clean") return 1;
  if (status === "gave-up") return 2;
  return 0;
}

async function main() {
  const names = ["run-id", "resume", "minutes", "interval-seconds"];
  const options = { ...Object.fromEntries(names.map((n) => [n, { type: "string" }])), "no-repairs": { type: "boolean" } };
  const { values } = parseArgs({ options });
  const runId = openRun(values);
  console.log(`run ${runId}; Ctrl-C stops the shift, --resume ${runId} continues it`);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop).on("SIGTERM", stop).on("SIGHUP", stop);
  const result = await runShift({
    runDir: runDirectory(runId),
    commands: shiftCommands(runId, !values["no-repairs"]),
    signal: controller.signal,
    colour: process.stdout.isTTY === true,
  });
  process.exitCode = exitCodeFor(result);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(redact(error.message, { root }));
    process.exitCode = 2;
  });
}
