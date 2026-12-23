#!/usr/bin/env node
// Stands in for Tirion in tests. What it does is read from .fake-tirion.json beside the workspace.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const beside = path.dirname(process.cwd());
const plan = JSON.parse(readFileSync(path.join(beside, ".fake-tirion.json"), "utf8"));
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const seen = { args: process.argv.slice(2), prompt: Buffer.concat(chunks).toString("utf8"), envNames: Object.keys(process.env) };
writeFileSync(path.join(beside, ".fake-tirion.seen.json"), JSON.stringify(seen));

for (const [file, contents] of Object.entries(plan.write ?? {})) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

const report = {
  outcome: { status: plan.outcome ?? "completed" },
  approval_bypass: plan.bypass === true,
  sandbox_degraded: plan.degraded === true,
  usage: { turn: { input_tokens: 100, output_tokens: 20, estimated_usd_micros: plan.noCost ? null : 1500 } },
  effective_model: "fake-model",
  session_id: "fake-session",
};

if (plan.hang) {
  // Bounded, so a broken abort cannot leave a process behind for long.
  setTimeout(() => process.exit(1), 15_000);
} else if (plan.fail) {
  process.exitCode = 1;
} else {
  process.stdout.write(plan.broken ? "{not json" : JSON.stringify(report));
}
