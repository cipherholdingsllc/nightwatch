// The only code that can merge, and only a person at a terminal can use it. Nothing imports this file.
import { existsSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { ledgerFile } from "./crew.mjs";
import { createGitHub } from "./github.mjs";
import { traceRepair } from "./graph.mjs";
import { chainProblems, readLedger } from "./ledger.mjs";
import { cleanEnv, redact, runCommand } from "./process.mjs";
import { invariantProblems, replay } from "./repair-model.mjs";

const EVENTS = new Set(["repair.picked", "fix.started", "fix.finished", "fix.failed", "checks.finished", "branch.pushed", "pull.opened", "gate.observed", "repair.closed"]);

function demand(condition, reason) {
  if (!condition) throw new Error(`REFUSED: ${reason}`);
}

/** The one repair that the intact ledger says is ready under this pull request number. */
function readyRepair(records, number) {
  demand(records.length > 0 && chainProblems(records).length === 0, "the ledger is missing or not intact");
  const ids = records.filter((r) => r.type === "repair.picked").map((r) => r.repairId);
  const found = ids
    .map((repairId) => ({ repairId, state: replay(records.filter((r) => r.repairId === repairId && EVENTS.has(r.type))) }))
    .filter(({ state }) => state.outcome === "ready" && state.pull?.number === number);
  demand(found.length === 1, "not exactly one ready repair has this pull request number");
  const [{ repairId, state }] = found;
  demand(invariantProblems(state).length === 0 && traceRepair(records, repairId).complete, "the trace of the repair is incomplete");
  return { repairId, commit: state.commit };
}

async function readPull({ run, gh }, repository, number) {
  const result = await run(gh, ["api", `repos/${repository}/pulls/${number}`], { env: cleanEnv(), timeoutMs: 60_000 });
  demand(result?.code === 0 && !result.timedOut && !result.truncated, "the pull request could not be read");
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error("REFUSED: the pull request answer is not JSON");
  }
}

function checkPull(pull, { number, commit, config }) {
  demand(pull?.number === number && pull.state === "open", "the pull request is not open");
  demand(pull.base?.ref === config.baseBranch, "the pull request does not target the base branch");
  demand(pull.head?.sha === commit, "the pull request head is not the recorded commit");
}

async function askPerson(question, { input, output }) {
  const reader = createInterface({ input, output });
  try {
    return await reader.question(question);
  } finally {
    reader.close();
  }
}

function summary({ repairId, commit, number, config }) {
  return [
    `Repair ${repairId}, pull request ${number} of ${config.repository}`,
    `Commit ${commit} into ${config.baseBranch}`,
    "Tests, exam and SonarQube passed for this commit.",
    "",
  ].join("\n");
}

export async function mergePull({ runId, number, config, deps = {} }) {
  const { input = process.stdin, output = process.stdout, run = runCommand, gh = "gh", ask = askPerson } = deps;
  demand(input.isTTY === true && output.isTTY === true, "a person at a terminal is required");
  demand(Number.isInteger(number) && number > 0, "the pull request number is malformed");
  const { repairId, commit } = readyRepair(readLedger(deps.ledger ?? ledgerFile(runId)), number);
  const { repository, baseBranch } = config;
  const github = deps.github ?? createGitHub({ repository, baseBranch, gh, run });
  checkPull(await readPull({ run, gh }, repository, number), { number, commit, config });
  const gate = await github.gate(commit);
  demand(gate?.status === "passed" && (gate.commit === undefined || gate.commit === commit), "SonarQube does not say passed for this commit now");
  output.write(summary({ repairId, commit, number, config }));
  const answer = await ask(`Type ${number} to merge: `, { input, output });
  demand(answer.trim() === String(number), "not confirmed");
  const args = ["pr", "merge", String(number), "--repo", repository, "--squash", "--match-head-commit", commit];
  const result = await run(gh, args, { env: cleanEnv(), timeoutMs: 120_000 });
  demand(result?.code === 0 && !result.timedOut, `the merge failed: ${redact(result?.stderr ?? "")}`);
  return { repairId, commit, number };
}

async function main([runId, text]) {
  if (!runId || !/^\d{1,9}$/.test(text ?? "")) {
    console.error("usage: merge.mjs <run-id> <pull request number>");
    return 2;
  }
  const { loadConfig } = await import("./crew-config.mjs");
  const merged = await mergePull({ runId, number: Number.parseInt(text, 10), config: loadConfig() });
  console.log(`merged pull request ${merged.number}`);
  return 0;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(redact(error.message));
    process.exitCode = 1;
  }
}
