// Short real run of the whole path, including labelled controls. It is not an overnight run.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRun, executeRun, verifyRun } from "./runner.mjs";
import { readLines, root } from "./state.mjs";

const runId = createRun(`smoke-${Date.now()}`, { durationMs: 12_000, intervalMs: 2000, casesPerBatch: 25, maxSize: 200, suiteEvery: 4, controls: true });
const result = await executeRun(runId, { log: console.log });
const jobs = verifyRun(result.runDir);
const verdicts = jobs.flatMap((j) => j.triage?.verdicts ?? []);
assert.equal(result.status, "COMPLETE");
assert.equal(result.quality, "CLEAN", result.problems.join("; "));
assert.ok(jobs.every((j) => j.proof === "PROVEN"), "every job has proof");
assert.ok(verdicts.some((v) => v.control && v.verdict === "intermittent"), "intermittent control detected");
assert.ok(verdicts.some((v) => v.control && v.verdict === "reproducible"), "reproducible control detected");
assert.ok(readLines(path.join(result.runDir, "state/events.jsonl")).some((e) => e.type === "handoff" && e.from === "scout" && e.to === "triage"), "handoff recorded");
assert.match(readFileSync(result.report, "utf8"), /status \*\*COMPLETE\*\*/);
const findings = verdicts.filter((v) => !v.control).length;
console.log(`smoke ok: ${jobs.length} jobs, ${findings} non-control finding(s), final check ${result.finalCheck} (12-second target, not a night run)`);
console.log(`report: ${path.relative(root, result.report)}`);
