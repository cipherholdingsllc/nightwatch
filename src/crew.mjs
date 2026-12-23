// The repair crew: Picker, Fixer and Gatekeeper, three Omega agents in one checkpointed workflow per round.
// NO LANGUAGE MODEL IS USED by these agents. The ledger decides what happens; Omega only orchestrates.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AgentWorkflowRunner, FileWorkflowRunStore, OmegaRuntime, ProviderRegistry, ToolRegistry } from "@future-agi/omega-core";
import { decide } from "./action-gate.mjs";
import { runExam } from "./exam.mjs";
import { createGitHub } from "./github.mjs";
import { traceRepair } from "./graph.mjs";
import { fetchIssues, parseAnnotations, pickSafe } from "./issues.mjs";
import { appendRecord, chainProblems, headOf, readLedger } from "./ledger.mjs";
import { redact, runCommand } from "./process.mjs";
import { apply, nextAction, replay } from "./repair-model.mjs";
import { isReservedRunId } from "./run-files.mjs";
import { acquireLock, root } from "./state.mjs";
import { sha256 } from "./summarize.mjs";

const RUN_ID = /^[A-Za-z0-9][\w-]{0,63}$/;
const ABSOLUTE_PATH = /(^|[\s'"(=:])\/[^\s'"()]+/g;
const HANDOFF = /HANDOFF:([\w-]+):([0-9a-f]{64})/g;
const POLICY_ID = "nightwatch:crew-policy";
const MAX_HELD_IN_A_ROW = 3;
const MIN_PULL_WAIT_MS = 60_000;
const ATTEMPT_SUFFIX = /^-r\d+-a\d+$/;
const DECIDED = new Set(["passed", "failed"]);
const CHECK_RESULTS = new Set(["passed", "failed", "unknown"]);
const EVENTS = new Set(["repair.picked", "fix.started", "fix.finished", "fix.failed", "checks.finished", "branch.pushed", "pull.opened", "gate.observed", "repair.closed"]);
const OWNERS = { pick: "picker", fix: "fixer", check: "fixer", push: "gatekeeper", propose: "gatekeeper", "observe-gate": "gatekeeper", "close-ready": "gatekeeper" };

/** A deliberate stop: it records nothing inside a repair. */
class Stopped extends Error {}

export function crewDirectory(runId, runsRoot = path.join(root, "runs")) {
  if (isReservedRunId(runId)) throw new Error("HOLD: untrusted run ID");
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new Error("HOLD: untrusted run ID");
  return path.join(runsRoot, runId, "repairs");
}

export function ledgerFile(runId, runsRoot) {
  return path.join(crewDirectory(runId, runsRoot), "ledger.jsonl");
}

// ---- ledger views ----

const eventsOf = (records, repairId) => records.filter((r) => r.repairId === repairId && EVENTS.has(r.type));
const repairIds = (records) => records.filter((r) => r.type === "repair.picked").map((r) => r.repairId);
const lastOf = (records, repairId, type, match = () => true) => records.findLast((r) => r.repairId === repairId && r.type === type && match(r));
const stateOf = (ctx, repairId) => replay(eventsOf(readLedger(ctx.ledger), repairId));

/** A recorded push keeps its name. A new one carries the ledger's first hash, so runs do not share branches. */
function branchOf(ctx, repairId) {
  const records = readLedger(ctx.ledger);
  return lastOf(records, repairId, "branch.pushed")?.branch ?? `nightwatch/${repairId}-${headOf(records.slice(0, 1)).slice(0, 6)}`;
}

function summaries(records) {
  return repairIds(records).map((repairId) => {
    const { phase, outcome, reason } = replay(eventsOf(records, repairId));
    return { repairId, phase, outcome, reason };
  });
}

/** Text from outside, made safe to keep: no secrets, home or absolute paths. */
function safe(ctx, text) {
  const redacted = redact(redact(text, { root: ctx.runDir }), { root });
  return redacted.replaceAll(ABSOLUTE_PATH, "$1<path>");
}

async function record(ctx, entry) {
  try {
    ctx.append(ctx.ledger, entry, new Date(ctx.now()));
  } catch (error) {
    error.fatal = true; // without the ledger nothing may go on
    throw error;
  }
  ctx.log([entry.type, entry.repairId, entry.reason].filter(Boolean).join(" "));
  try {
    await ctx.writeNightLog(ctx.runDir);
  } catch {
    // The night log is derived and can be rebuilt; it must never stop the crew.
  }
}

async function addEvent(ctx, repairId, type, fields) {
  const entry = { type, repairId, ...fields };
  apply(stateOf(ctx, repairId), entry); // an illegal step is never written
  await record(ctx, entry);
}

// ---- stopping and failing ----

function ensureNotAborted(ctx) {
  if (ctx.signal?.aborted) throw new Stopped("stopped by signal");
}

function ensureRunning(ctx) {
  ensureNotAborted(ctx);
  if (ctx.untilMs !== undefined && ctx.now() >= ctx.untilMs) throw new Stopped("time is up");
}

function rethrowFatal(error) {
  if (error?.fatal) throw error;
}

// ---- workspaces ----

const workRoot = (ctx) => path.join(ctx.dir, "work");

/**
 * Every attempt has its own folder, so a process left over from an earlier one cannot write into it.
 * The ledger names it, so later steps and a restarted crew find it without further state.
 */
function directoryOf(ctx, repairId) {
  const { round, attempt } = lastOf(readLedger(ctx.ledger), repairId, "fix.started");
  return path.join(workRoot(ctx), `${repairId}-r${round}-a${attempt}`);
}

function workspaceAt(ctx, directory) {
  const { source, remoteUrl, config } = ctx;
  return ctx.createWorkspace({ directory, source, remoteUrl, config, run: runCommand });
}

const workspaceFor = (ctx, repairId) => workspaceAt(ctx, directoryOf(ctx, repairId));

/** The folders of all attempts of one repair, also those of which only a state file is left. */
function foldersOf(ctx, repairId) {
  const own = readdirSync(workRoot(ctx)).filter((entry) => entry.startsWith(`${repairId}-`));
  const names = new Set(own.map((entry) => entry.split(".")[0]));
  return [...names].filter((name) => ATTEMPT_SUFFIX.test(name.slice(repairId.length))).map((name) => path.join(workRoot(ctx), name));
}

async function removeWorkspaces(ctx, repairId) {
  for (const directory of foldersOf(ctx, repairId)) {
    try {
      await workspaceAt(ctx, directory).remove();
    } catch (error) {
      rethrowFatal(error); // a leftover process may still be writing; the next start tries again
    }
  }
}

/** Reads the clone's HEAD from git's own files, so no command is needed. Unreadable means not held. */
function headCommit(directory) {
  const git = path.join(directory, ".git");
  try {
    const head = readFileSync(path.join(git, "HEAD"), "utf8").trim();
    return head.startsWith("ref: ") ? readFileSync(path.join(git, head.slice(5)), "utf8").trim() : head;
  } catch {
    return "";
  }
}

async function closeRepair(ctx, repairId, outcome, reason) {
  await addEvent(ctx, repairId, "repair.closed", { outcome, reason: safe(ctx, reason) });
  await removeWorkspaces(ctx, repairId);
}

// ---- Picker ----

async function pickStep(ctx, flight) {
  const { base, issue, issueDigest } = flight.candidate;
  const { key, rule, type, file, line, message, effortMinutes } = issue;
  const kept = { key, rule, type, file, line, message: safe(ctx, message), effortMinutes };
  await addEvent(ctx, flight.repairId, "repair.picked", { issueDigest, base, issue: kept });
}

/** What SonarQube said about the commit that failed, for the next round. */
async function findingsOf(ctx, repairId) {
  const failed = lastOf(readLedger(ctx.ledger), repairId, "gate.observed", (r) => r.status === "failed");
  if (!failed) return [];
  let found = [];
  try {
    const gate = await ctx.github.gate(failed.commit);
    found = parseAnnotations(gate?.annotations);
  } catch (error) {
    rethrowFatal(error); // the recorded title below still tells the Fixer something
  }
  return found.length > 0 ? found : [{ rule: "sonarqube", message: failed.title ?? "" }];
}

// ---- Fixer ----

const numberOrNull = (value) => (Number.isFinite(value) ? value : null);
const textOrNull = (ctx, value) => (typeof value === "string" ? safe(ctx, value) : null);

function usageOf(ctx, result, { repairId, round, attempt }) {
  const { seconds, inputTokens, outputTokens, costUsd, model, session } = result;
  return {
    type: "fixer.usage", repairId, round, attempt,
    seconds: numberOrNull(seconds), inputTokens: numberOrNull(inputTokens), outputTokens: numberOrNull(outputTokens), costUsd: numberOrNull(costUsd),
    model: textOrNull(ctx, model), session: textOrNull(ctx, session),
  };
}

function commitMessage(ctx, repairId, issue) {
  const title = safe(ctx, `fix: ${issue.rule} in ${issue.file}`);
  const body = [`Repair: ${repairId}`, `Issue: ${safe(ctx, issue.key)}`, "Written by Tirion, checked by NightWatch"];
  return [title, "", ...body].join("\n");
}

async function runTirion(ctx, flight, { issue, round, start }) {
  const { repairId } = flight;
  const directory = directoryOf(ctx, repairId);
  const workspace = workspaceAt(ctx, directory);
  await workspace.prepare({ branch: branchOf(ctx, repairId), start });
  flight.findings ??= await findingsOf(ctx, repairId);
  const prompt = ctx.buildPrompt({ issue, findings: flight.findings, round, editable: ctx.config.editable });
  const sessionFile = path.join(ctx.dir, "sessions", `${path.basename(directory)}.json`);
  mkdirSync(path.dirname(sessionFile), { recursive: true });
  const result = await ctx.runFixer({ config: ctx.config, cwd: directory, prompt, sessionFile, signal: ctx.signal });
  ensureNotAborted(ctx);
  return { workspace, result };
}

/** Turns Tirion's work into a commit, or into the reason why there is none. */
async function commitWork(ctx, repairId, { workspace, result, issue }) {
  if (result.status !== "completed") return { refused: `the fixer failed: ${result.reason ?? "no reason given"}` };
  const inspection = await workspace.inspect();
  ensureNotAborted(ctx);
  if (inspection?.ok !== true) return { refused: `patch refused: ${(inspection?.reasons ?? []).join("; ") || "not inspected"}` };
  const { files, added, removed, digest } = inspection;
  const commit = await workspace.commit({ message: commitMessage(ctx, repairId, issue), files });
  ensureNotAborted(ctx);
  const failed = lastOf(readLedger(ctx.ledger), repairId, "gate.observed", (r) => r.status === "failed" && r.commit === commit);
  if (failed) return { refused: "same change as before" };
  return { done: { commit, patchDigest: digest, files, added, removed } };
}

async function fixStep(ctx, flight, state) {
  const { repairId } = flight;
  const restarted = state.phase === "fixing";
  const round = restarted ? state.round : state.round + 1;
  const attempt = restarted ? state.attempt + 1 : 1;
  const { issue } = lastOf(readLedger(ctx.ledger), repairId, "repair.picked");
  await addEvent(ctx, repairId, "fix.started", { round, attempt });
  const work = await runTirion(ctx, flight, { issue, round, start: state.pushed?.commit ?? state.base });
  // The attempt stays open and is repeated after a restart.
  if (work.result.status === "interrupted") throw new Stopped("the fixer was interrupted");
  await record(ctx, usageOf(ctx, work.result, { repairId, round, attempt }));
  const { refused, done } = await commitWork(ctx, repairId, { ...work, issue });
  if (done) await addEvent(ctx, repairId, "fix.finished", { round, ...done });
  else await addEvent(ctx, repairId, "fix.failed", { round, reason: safe(ctx, refused) });
}

/** Only an explicit null means there is no exam; anything unreadable is unknown. */
async function examine(ctx, candidate) {
  const unknown = { status: "unknown", total: 0, agreed: 0 };
  if (ctx.config.examFile === null) return { status: "passed", total: 0, agreed: 0 };
  try {
    const exam = await ctx.loadExam(ctx.config.examFile);
    const { status, total, agreed } = await ctx.runExam({ exam, candidate, signal: ctx.signal });
    const whole = total > 0 && agreed === total;
    if (!CHECK_RESULTS.has(status) || (status === "passed" && !whole)) return unknown;
    return { status, total, agreed };
  } catch (error) {
    rethrowFatal(error);
    return unknown;
  }
}

async function checkStep(ctx, flight, state) {
  const { repairId } = flight;
  const { commit } = state;
  const directory = directoryOf(ctx, repairId);
  if (headCommit(directory) !== commit) {
    await closeRepair(ctx, repairId, "held", "the fixed commit was lost in a restart");
    return;
  }
  const run = await workspaceFor(ctx, repairId).runChecks({ signal: ctx.signal });
  ensureNotAborted(ctx);
  const exam = await examine(ctx, directory);
  ensureNotAborted(ctx);
  const tests = CHECK_RESULTS.has(run?.status) ? run.status : "unknown";
  const testsMs = (run?.results ?? []).reduce((sum, result) => sum + (result.durationMs ?? 0), 0);
  await record(ctx, { type: "checks.detail", repairId, commit, testsMs, examTotal: exam.total, examAgreed: exam.agreed });
  await addEvent(ctx, repairId, "checks.finished", { commit, tests, exam: exam.status });
}

// ---- Gatekeeper ----

async function pushStep(ctx, flight, state) {
  const { repairId } = flight;
  const { commit } = state;
  const branch = branchOf(ctx, repairId);
  const result = await workspaceFor(ctx, repairId).push({ branch, commit, repairId });
  ensureNotAborted(ctx);
  if (result?.pushed !== true && result?.already !== true) throw new Error("the branch was not pushed");
  await addEvent(ctx, repairId, "branch.pushed", { commit, branch });
}

// Issue text becomes public: no mentions, issue references or code fences.
const publicText = (ctx, value) => safe(ctx, value).replaceAll("@", "(at)").replaceAll("#", "no. ").replaceAll("`", "'");

function pullText(ctx, repairId, commit) {
  const records = readLedger(ctx.ledger);
  const { issue } = lastOf(records, repairId, "repair.picked");
  const fix = lastOf(records, repairId, "fix.finished", (r) => r.commit === commit);
  const detail = lastOf(records, repairId, "checks.detail", (r) => r.commit === commit);
  const exam = detail?.examTotal > 0 ? `${detail.examAgreed} of ${detail.examTotal} exam jobs agreed` : "no exam is configured";
  const title = publicText(ctx, `NightWatch: ${issue.rule} in ${issue.file}`);
  const place = [issue.file, issue.line].filter(Boolean).join(":");
  const files = publicText(ctx, (fix?.files ?? []).join(", "));
  const body = [
    `What was wrong: ${publicText(ctx, issue.rule)} at ${publicText(ctx, place)}: ${publicText(ctx, issue.message)}`,
    `What changed: ${files} (${fix?.added} lines added, ${fix?.removed} removed).`,
    `What was checked: the tests passed; ${exam}.`,
    "SonarQube has not judged this commit yet when this text was written. The crew never merges.",
    "",
    `Repair: ${repairId}`,
    `Commit: ${commit}`,
    `Ledger head: ${headOf(records)}`,
  ].join("\n");
  return { title, body };
}

async function openOrAdopt(ctx, repairId, commit) {
  const branch = branchOf(ctx, repairId);
  // Each turn looks for this repair's own pull request first: adopting one is always allowed, and
  // after a wait it may exist, so that no second one is opened.
  for (;;) {
    ensureRunning(ctx);
    const found = await ctx.github.findPull(branch);
    if (found) return found;
    const blocked = await pullBlock(ctx);
    ensureRunning(ctx);
    if (!blocked) break;
    await noteIdle(ctx, "crew.waiting", { reason: blocked.reason });
    await idle(ctx, blocked.ms);
  }
  const { repository } = ctx.config;
  const action = { kind: "open-pull-request", repository, branch, commit, undo: "close the pull request", evidence: [`ledger head ${headOf(readLedger(ctx.ledger))}`] };
  const { verdict, reasons } = decide(action, ctx.config);
  if (verdict !== "allow") throw new Error(`the pull request is not allowed: ${reasons.join("; ")}`);
  ensureNotAborted(ctx);
  return ctx.github.openPull({ branch, ...pullText(ctx, repairId, commit) });
}

async function proposeStep(ctx, flight, state) {
  const { repairId } = flight;
  const { commit } = state;
  const pull = await openOrAdopt(ctx, repairId, commit);
  if (pull?.commit !== commit) throw new Error("the open pull request has another head commit");
  await addEvent(ctx, repairId, "pull.opened", { commit, number: pull.number, url: pull.url });
}

async function readGate(ctx, commit) {
  try {
    const gate = await ctx.github.gate(commit);
    // A verdict that names another commit says nothing about this one.
    return gate?.commit === undefined || gate.commit === commit ? gate : undefined;
  } catch (error) {
    rethrowFatal(error);
    return undefined; // retried within the same time limit
  }
}

const gateFields = (ctx, commit, gate) => ({ commit, status: gate.status, checkId: gate.checkId ?? null, title: safe(ctx, gate.title ?? "") });

async function noteWaiting(ctx, repairId, commit, gate) {
  const records = readLedger(ctx.ledger);
  if (gate.status === "unknown") {
    const seen = lastOf(records, repairId, "gate.observed", (r) => r.commit === commit);
    if (!seen) await addEvent(ctx, repairId, "gate.observed", gateFields(ctx, commit, gate));
    return;
  }
  const seen = lastOf(records, repairId, "gate.pending", (r) => r.commit === commit);
  if (!seen) await record(ctx, { type: "gate.pending", repairId, commit });
}

async function observeStep(ctx, flight, state) {
  const { repairId } = flight;
  const { commit } = state;
  const { gatePollMs, maxGateWaitMs } = ctx.config.limits;
  // Counted from the later of this commit's recorded push and pull request, so that a wait for a free
  // place does not use up the limit. Only recorded times count, so restarts do not extend the wait.
  const records = readLedger(ctx.ledger);
  const ofCommit = (type) => lastOf(records, repairId, type, (r) => r.commit === commit);
  // A later round updates the open pull request, so its commit has only the push.
  const since = Math.max(...[ofCommit("branch.pushed"), ofCommit("pull.opened")].filter(Boolean).map((r) => Date.parse(r.at)));
  for (;;) {
    ensureRunning(ctx);
    const gate = await readGate(ctx, commit);
    ensureNotAborted(ctx);
    if (DECIDED.has(gate?.status)) {
      await addEvent(ctx, repairId, "gate.observed", gateFields(ctx, commit, gate));
      return;
    }
    if (gate) await noteWaiting(ctx, repairId, commit, gate);
    if (ctx.now() - since >= maxGateWaitMs) {
      await closeRepair(ctx, repairId, "held", "no SonarQube verdict in time");
      return;
    }
    await ctx.sleep(gatePollMs, ctx.signal);
  }
}

async function readyStep(ctx, flight, state) {
  const reason = `tests, exam and SonarQube passed for ${state.commit.slice(0, 12)}; waiting for a person to merge`;
  await closeRepair(ctx, flight.repairId, "ready", reason);
}

function rejectionReason(state) {
  if (state.failure) return state.failure;
  if (state.gate?.status === "failed") return "SonarQube failed the last allowed round";
  if (state.checks) return "tests or exam did not pass in the last allowed round";
  return "no fix within the allowed attempts";
}

async function rejectStep(ctx, flight, state) {
  await closeRepair(ctx, flight.repairId, "rejected", rejectionReason(state));
}

const STEPS = { pick: pickStep, fix: fixStep, check: checkStep, push: pushStep, propose: proposeStep, "observe-gate": observeStep, "close-ready": readyStep, "close-rejected": rejectStep };

// ---- the Omega workflow of one round ----

function ownerOf(state) {
  const action = nextAction(state);
  if (action === "close-rejected") return state.phase === "judged" ? "gatekeeper" : "fixer";
  return OWNERS[action];
}

/** The round a repair is in, or is about to begin. */
function roundOf(state) {
  const begins = state.phase !== "fixing" && nextAction(state) === "fix";
  return Math.max(1, state.round + (begins ? 1 : 0));
}

function handoffVerifies(ctx, repairId, head) {
  return readLedger(ctx.ledger).some((r) => r.repairId === repairId && r.hash === head);
}

/** Performs this agent's actions for as long as the ledger says they are next. */
async function takeTurn(ctx, flight, agent, { repairId, head }) {
  const received = agent === "picker" || (repairId === flight.repairId && handoffVerifies(ctx, repairId, head));
  if (!received) {
    const { phase } = stateOf(ctx, flight.repairId);
    if (phase !== "closed") await closeRepair(ctx, flight.repairId, "held", `the handoff to the ${agent} does not verify`);
    return { held: true };
  }
  if (agent === "picker" && flight.round > 1) flight.findings = await findingsOf(ctx, flight.repairId);
  let state = stateOf(ctx, flight.repairId);
  while (ownerOf(state) === agent && roundOf(state) === flight.round) {
    ensureRunning(ctx);
    await STEPS[nextAction(state)](ctx, flight, state);
    state = stateOf(ctx, flight.repairId);
  }
  const last = readLedger(ctx.ledger).findLast((r) => r.repairId === flight.repairId);
  return { handoff: `HANDOFF:${flight.repairId}:${last?.hash}` };
}

const textOf = (content) => (typeof content === "string" ? content : JSON.stringify(content));

const AGENTS = [
  { id: "picker", name: "Picker", instructions: "Choose one safe issue and hand it to Fixer.", tool: "pick_issue" },
  { id: "fixer", name: "Fixer", instructions: "Have the issue repaired in a throwaway clone and run the checks.", tool: "repair_issue" },
  { id: "gatekeeper", name: "Gatekeeper", instructions: "Push, propose and wait for the verdict on that commit.", tool: "gate_repair" },
];
const TOOL_OF = Object.fromEntries(AGENTS.map(({ id, tool }) => [id, tool]));

const policy = {
  id: POLICY_ID,
  supports: ["text"],
  async generate(request) {
    const agent = request.agent.id;
    const last = request.messages.at(-1);
    if (last.role === "tool") {
      const found = textOf(last.content).match(HANDOFF);
      return { content: found ? found[0] : textOf(last.content).slice(0, 2000) };
    }
    const input = request.messages.filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");
    const received = [...input.matchAll(HANDOFF)].at(-1);
    const args = { repairId: received?.[1] ?? "", head: received?.[2] ?? "" };
    return { content: "", toolCalls: [{ id: `${agent}-call`, name: TOOL_OF[agent], arguments: args }] };
  },
};

const WORKFLOW = {
  id: "nightwatch-repair",
  name: "NightWatch picker to fixer to gatekeeper",
  version: "1",
  entryNodeIds: ["picker"],
  outputNodeId: "gatekeeper",
  nodes: AGENTS.map(({ id }) => ({ id, kind: "agent", config: { agentId: id } })),
  edges: [
    { id: "picker-hands-off-to-fixer", source: "picker", target: "fixer" },
    { id: "fixer-hands-off-to-gatekeeper", source: "fixer", target: "gatekeeper" },
  ],
};

function toolsFor(ctx, flight) {
  const tools = new ToolRegistry();
  for (const { id, tool, instructions } of AGENTS) {
    tools.register({
      name: tool,
      description: instructions,
      mutating: true,
      inputSchema: { type: "object", properties: { repairId: { type: "string" }, head: { type: "string" } }, required: ["repairId", "head"] },
      async execute(args) {
        if (flight.halt) return { halted: true };
        try {
          return await takeTurn(ctx, flight, id, args);
        } catch (error) {
          flight.halt = error; // Omega would turn it into a tool result; it is rethrown after the run
          return { halted: true };
        }
      },
    });
  }
  return tools;
}

async function loadCheckpoint(file, runId) {
  let store = new FileWorkflowRunStore(file);
  let saved = await store.get(runId);
  let checkpoint = saved?.run.checkpoints?.filter((c) => c.phase === "after_superstep").at(-1);
  // A finished workflow cannot do anything more, but the ledger says there is work: start it afresh.
  if (checkpoint?.completedNodeIds.length === AGENTS.length) {
    rmSync(file, { force: true });
    store = new FileWorkflowRunStore(file);
    saved = undefined;
    checkpoint = undefined;
  }
  return { store, checkpoint, first: !saved };
}

async function runRound(ctx, flight) {
  const name = `${flight.repairId}-r${flight.round}`;
  const runId = `nw-${name}`;
  const loaded = await loadCheckpoint(path.join(ctx.dir, "omega", `${name}.json`), runId);
  const { store, checkpoint } = loaded;
  let { first } = loaded;
  const input = { input: `HANDOFF-TO:picker ${flight.repairId}` };
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(policy), tools: toolsFor(ctx, flight), autoTracing: false }),
    agents: AGENTS.map(({ id, name: label, instructions, tool }) => ({ id, name: label, instructions, model: POLICY_ID, tools: [tool] })),
    journal: false,
    durability: "sync",
    onCheckpoint: async (cp, context) => {
      // After a stop or crash no progress may be remembered.
      if (flight.halt) return;
      const now = new Date().toISOString();
      await store.appendCheckpoint({ workflow: WORKFLOW, input, runId, workflowId: context.workflowId, traceId: context.traceId, status: cp.phase === "finished" ? "succeeded" : "running", startedAt: now, endedAt: now, supersteps: cp.superstep, checkpoint: cp, isFirst: first });
      first = false;
    },
  });
  const output = checkpoint ? await runner.resume(WORKFLOW, input, { checkpoint, runId }) : await runner.run(WORKFLOW, input);
  if (flight.halt) throw flight.halt;
  if (output.status !== "succeeded") throw new Error(`the Omega workflow ended ${output.status}`);
}

/** Runs rounds until the repair is closed. Any unexpected failure holds it. */
async function advance(ctx, repairId, candidate) {
  try {
    let state = stateOf(ctx, repairId);
    while (state.phase !== "closed") {
      ensureRunning(ctx);
      const before = eventsOf(readLedger(ctx.ledger), repairId).length;
      await runRound(ctx, { repairId, candidate, round: roundOf(state) });
      if (eventsOf(readLedger(ctx.ledger), repairId).length === before) throw new Error("the round made no progress");
      state = stateOf(ctx, repairId);
    }
  } catch (error) {
    rethrowFatal(error);
    ensureNotAborted(ctx);
    if (error instanceof Stopped || stateOf(ctx, repairId).phase === "new") throw error;
    if (stateOf(ctx, repairId).phase !== "closed") await closeRepair(ctx, repairId, "held", error.message);
  }
  return stateOf(ctx, repairId).outcome;
}

// ---- scanning and the loop ----

async function lookForIssue(ctx) {
  const records = readLedger(ctx.ledger);
  const skip = new Set(records.filter((r) => r.type === "repair.picked").map((r) => r.issue?.key));
  const { editable, limits, sonarProject } = ctx.config;
  let commit = null;
  try {
    commit = await ctx.github.baseCommit();
    const { source, issues, note } = await ctx.fetchIssues({ project: sonarProject, commit, github: ctx.github });
    const { chosen, passedOver } = pickSafe(issues, { editable, skip, maxEffortMinutes: limits.maxEffortMinutes });
    const scan = { source, commit, found: issues.length, safe: issues.length - passedOver.length, note: safe(ctx, note ?? "") };
    return { scan, chosen, base: commit };
  } catch (error) {
    rethrowFatal(error);
    return { scan: { source: "none", commit, found: 0, safe: 0, note: safe(ctx, error.message) } };
  }
}

const IDLE_NOTES = new Set(["scan.finished", "crew.waiting"]);

/** Records why the crew is idle, unless the newest such note already says exactly that. */
async function noteIdle(ctx, type, fields) {
  const last = readLedger(ctx.ledger).findLast((r) => IDLE_NOTES.has(r.type));
  const same = last?.type === type && Object.entries(fields).every(([key, value]) => last[key] === value);
  if (!same) await record(ctx, { type, ...fields });
}

function candidateOf(ctx, { chosen, base }) {
  const number = String(repairIds(readLedger(ctx.ledger)).length + 1).padStart(3, "0");
  const repairId = `r${number}-${sha256(chosen.key).slice(0, 8)}`;
  return { repairId, candidate: { issue: chosen, base, issueDigest: sha256(JSON.stringify(chosen)) } };
}

/** An idle wait, cut to the deadline. An abort ends it early. */
async function idle(ctx, ms) {
  const left = ctx.untilMs === undefined ? ms : Math.max(0, ctx.untilMs - ctx.now());
  await ctx.sleep(Math.min(ms, left), ctx.signal);
}

/** Why no pull request may be added now, and when to look again; nothing when there is room. */
async function pullBlock(ctx) {
  const { maxOpenPulls, gatePollMs, scanEveryMs } = ctx.config.limits;
  try {
    const open = await ctx.github.openPullCount();
    if (!Number.isInteger(open) || open < 0) throw new Error("the open pull requests could not be counted");
    if (open < maxOpenPulls) return undefined;
    return { reason: `waiting: ${open} pull requests are open`, ms: Math.max(gatePollMs, MIN_PULL_WAIT_MS) };
  } catch (error) {
    rethrowFatal(error);
    // Without the count no pull request may be opened.
    return { reason: safe(ctx, `waiting: open pull requests cannot be counted: ${error.message}`), ms: scanEveryMs };
  }
}

/** Records why there is nothing to do, then waits. */
async function waitAfter(ctx, type, fields, ms) {
  await noteIdle(ctx, type, fields);
  await idle(ctx, ms);
  return {};
}

/** The next repair to work on, or why there is none. */
async function nextRepair(ctx) {
  const records = readLedger(ctx.ledger);
  const all = summaries(records);
  const open = all.find((repair) => repair.phase !== "closed");
  if (open) return { repairId: open.repairId };
  const { maxRepairs, scanEveryMs } = ctx.config.limits;
  if (all.length >= maxRepairs) return { done: "the repair limit is reached" };
  const blocked = await pullBlock(ctx);
  ensureNotAborted(ctx);
  if (blocked) return waitAfter(ctx, "crew.waiting", { reason: blocked.reason }, blocked.ms);
  // The count can be slow: the deadline may have passed meanwhile.
  ensureRunning(ctx);
  const found = await lookForIssue(ctx);
  ensureNotAborted(ctx);
  if (found.chosen) return candidateOf(ctx, found);
  return waitAfter(ctx, "scan.finished", found.scan, scanEveryMs);
}

async function work(ctx) {
  let held = 0;
  for (;;) {
    ensureRunning(ctx);
    const { repairId, candidate, done } = await nextRepair(ctx);
    if (done) return done;
    if (!repairId) continue;
    const outcome = await advance(ctx, repairId, candidate);
    held = outcome === "held" ? held + 1 : 0;
    if (held >= MAX_HELD_IN_A_ROW) return "three held repairs in a row";
  }
}

async function pause(ms, signal) {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (error.name !== "AbortError") throw error; // an abort only ends the wait early
  }
}

const readExam = (file) => JSON.parse(readFileSync(path.resolve(root, file), "utf8"));

/** Parts that are written elsewhere are loaded only when no replacement was given. */
async function dependencies(deps, config) {
  const load = async (name, file) => deps[name] ?? (await import(file))[name];
  const github = (deps.createGitHub ?? createGitHub)({ repository: config.repository, baseBranch: config.baseBranch });
  return {
    createWorkspace: await load("createWorkspace", "./workspace.mjs"),
    runFixer: await load("runFixer", "./fixer.mjs"),
    buildPrompt: await load("buildPrompt", "./fixer.mjs"),
    writeNightLog: await load("writeNightLog", "./nightlog.mjs"),
    github,
    fetchIssues: deps.fetchIssues ?? fetchIssues,
    runExam: deps.runExam ?? runExam,
    loadExam: deps.loadExam ?? readExam,
    sleep: deps.sleep ?? pause,
    now: deps.now ?? Date.now,
    append: deps.append ?? appendRecord,
    source: deps.source ?? root,
    remoteUrl: deps.remoteUrl ?? `https://github.com/${config.repository}.git`,
  };
}

async function startSegment(ctx) {
  const records = readLedger(ctx.ledger, { repair: true });
  const problems = chainProblems(records);
  if (problems.length > 0) throw new Error(`HOLD: the ledger is broken: ${problems.join("; ")}`);
  let base = null;
  try {
    base = await ctx.github.baseCommit();
  } catch (error) {
    rethrowFatal(error); // the scan reads it again and records why it cannot
  }
  await record(ctx, { type: "crew.started", segment: records.filter((r) => r.type === "crew.started").length + 1, base });
  // A crash, or a process that was still writing, leaves folders of closed repairs behind.
  const closed = summaries(records).filter((r) => r.phase === "closed");
  for (const { repairId } of closed) await removeWorkspaces(ctx, repairId);
}

async function workUntilStopped(ctx) {
  try {
    return await work(ctx);
  } catch (error) {
    rethrowFatal(error);
    return ctx.signal?.aborted ? "stopped by signal" : safe(ctx, error.message);
  }
}

export async function runCrew({ runId, config, deps = {}, signal, log = () => {}, untilMs }) {
  const dir = crewDirectory(runId, deps.runsRoot);
  const lock = path.join(dir, "crew.lock");
  mkdirSync(lock, { recursive: true });
  mkdirSync(path.join(dir, "work"), { recursive: true });
  const release = acquireLock(lock);
  try {
    const loaded = await dependencies(deps, config);
    const ctx = { ...loaded, config, signal, log, untilMs, dir, runDir: path.dirname(dir), ledger: path.join(dir, "ledger.jsonl") };
    await startSegment(ctx);
    const status = await workUntilStopped(ctx);
    await record(ctx, { type: "crew.stopped", reason: status });
    const repairs = summaries(readLedger(ctx.ledger)).map(({ repairId, outcome, reason }) => ({ repairId, outcome, reason }));
    return { repairs, status };
  } finally {
    release();
  }
}

// ---- command line ----

function statusCommand(runId) {
  for (const { repairId, phase, outcome, reason } of summaries(readLedger(ledgerFile(runId)))) {
    console.log([repairId, outcome ?? phase, reason].filter(Boolean).join(" "));
  }
  return 0;
}

function traceLine(step) {
  const parts = [step.type, step.commit?.slice(0, 12) ?? step.base?.slice(0, 12), step.issue?.key, step.status ?? step.outcome, `#${step.hash?.slice(0, 12)}`];
  return parts.filter(Boolean).join(" ");
}

function traceCommand(runId, repairId) {
  const records = readLedger(ledgerFile(runId));
  const intact = records.length > 0 && chainProblems(records).length === 0;
  const { complete, path: steps, missing } = traceRepair(records, repairId);
  for (const step of steps) console.log(traceLine(step));
  console.log(complete ? "chain: complete" : `chain: incomplete (${missing.join("; ")})`);
  console.log(intact ? "ledger: intact" : "ledger: NOT intact");
  return complete && intact ? 0 : 1;
}

function minutesFrom([flag, value]) {
  if (flag === undefined) return undefined;
  const minutes = Number(value);
  // Stated as what is accepted, so that NaN is refused too.
  const usable = Number.isFinite(minutes) && minutes > 0;
  if (flag !== "--minutes" || !usable) throw new Error("usage: --minutes needs a positive number");
  return Date.now() + minutes * 60_000;
}

async function runCommandLine(runId, rest) {
  const untilMs = minutesFrom(rest);
  const { loadConfig } = await import("./crew-config.mjs");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop).on("SIGTERM", stop);
  if (process.channel) {
    process.on("disconnect", stop);
    process.channel.unref();
  }
  const { repairs, status } = await runCrew({ runId, config: loadConfig(), signal: controller.signal, untilMs, log: (line) => console.log(line) });
  console.log(`crew stopped: ${status}; ${repairs.length} repairs`);
  return 0;
}

async function main([command, runId, ...rest]) {
  if (command === "run" && runId) return runCommandLine(runId, rest);
  if (command === "status" && runId) return statusCommand(runId);
  if (command === "trace" && runId && rest[0]) return traceCommand(runId, rest[0]);
  console.error("usage: crew.mjs run <run-id> [--minutes N] | status <run-id> | trace <run-id> <repairId>");
  return 2;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`crew error: ${redact(error.message)}`);
    process.exitCode = 1;
  }
}
