#!/usr/bin/env node
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { dispatchTask, runChild } from "./agents.mjs";
import { insideFolder, requireParentInside } from "./paths.mjs";
import { redact } from "./process.mjs";
import { assessRun, buildReport, writeReport } from "./report.mjs";
import { createRun, DEFAULTS, executeRun, listRuns, runDirectory } from "./runner.mjs";
import { root } from "./state.mjs";
import { MAX_INPUT_BYTES, summarize } from "./summarize.mjs";

const USAGE = `usage:
  nightwatch summarize <tap-or-junit-file>
  nightwatch night [--run-id ID] [--minutes 390] [--interval-seconds 60]
  nightwatch night --resume ID
  nightwatch report [--run ID] [--sonar export.json --revision SHA]
  nightwatch repro '<json spec from a report>'`;

/** Checks and reads through one descriptor, so the file cannot change in between. */
function readInput(file) {
  // Without O_NONBLOCK, opening a named pipe would wait for a writer.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error("input is not a regular file");
    if (stats.size > MAX_INPUT_BYTES) throw new Error("input exceeds size limit");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** The checked path of the export, or null if there is no file to read: nothing of that name, or a link that leads nowhere. */
function sonarExport(name) {
  try {
    return insideFolder(process.cwd(), name);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    requireParentInside(process.cwd(), name);
    return null;
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: Object.fromEntries(["run-id", "resume", "minutes", "interval-seconds", "run", "sonar", "revision"].map((n) => [n, { type: "string" }])),
  });
  if (command === "summarize" && positionals[0]) {
    const summary = summarize(readInput(insideFolder(process.cwd(), positionals[0])));
    console.log(JSON.stringify(summary, null, 2));
    process.exitCode = summary.status !== "ok" ? 2 : summary.counts.fail > 0 ? 1 : 0;
  } else if (command === "night") {
    if (values.resume && (values["run-id"] || values.minutes || values["interval-seconds"])) throw new Error("--resume takes the run's original settings; give no other options");
    const overrides = {};
    if (values.minutes) overrides.durationMs = Number(values.minutes) * 60_000;
    if (values["interval-seconds"]) overrides.intervalMs = Number(values["interval-seconds"]) * 1000;
    const runId = values.resume ?? createRun(values["run-id"], overrides);
    console.log(`run ${runId} (target ${(overrides.durationMs ?? DEFAULTS.durationMs) / 60_000} min for a new run); Ctrl-C stops and records PARTIAL`);
    const result = await executeRun(runId, { log: console.log });
    console.log(`${result.status}; local quality ${result.quality}; report: ${path.relative(root, result.report)}`);
    if (result.status !== "COMPLETE" || result.quality !== "CLEAN") process.exitCode = 1;
  } else if (command === "report") {
    const sonarFile = values.sonar ? sonarExport(values.sonar) : undefined;
    const runId = values.run ?? listRuns().sort((a, b) => statSync(runDirectory(a)).birthtimeMs - statSync(runDirectory(b)).birthtimeMs).at(-1);
    if (!runId) throw new Error("no runs found");
    const options = { sonarFile, revision: values.revision };
    const text = buildReport(runDirectory(runId), options);
    writeReport(runDirectory(runId), options, text);
    // The command's output, not a log message, so redact's usual length limit is lifted. The process
    // ends by itself, so a pipe gets all of it.
    // A reader that stops early, as `head` does, is no failure; the exit status stays the report's.
    process.stdout.on("error", (error) => {
      if (error.code !== "EPIPE") throw error;
    });
    process.stdout.write(`${redact(text, { limit: Infinity })}\n`);
    if (assessRun(runDirectory(runId)).quality !== "CLEAN") process.exitCode = 1;
  } else if (command === "repro" && positionals[0]) {
    const spec = JSON.parse(positionals[0]);
    if (spec.kind !== "cases" && spec.kind !== "control") throw new Error("repro accepts only 'cases' or 'control' specs");
    const scratch = path.join(root, "runs");
    mkdirSync(scratch, { recursive: true });
    const result = await runChild(dispatchTask(spec, scratch));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status !== "ok" ? 2 : result.failures.length > 0 ? 1 : 0;
  } else {
    console.error(USAGE);
    process.exitCode = 64;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 2;
});
