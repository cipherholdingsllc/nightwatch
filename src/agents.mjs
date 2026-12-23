// Two Omega agents, Scout and Triage, in one checkpointed Omega workflow.
// NO LANGUAGE MODEL IS USED: each agent's "model" is a fixed local policy that calls its one tool
// and reports the result. Omega runs the agent loop, tool dispatch, handoff edge and checkpoints.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AgentWorkflowRunner, FileWorkflowRunStore, OmegaRuntime, ProviderRegistry, ToolRegistry } from "@future-agi/omega-core";
import { childLimitMs } from "./limits.mjs";
import { appendLine, readSealed, root, treeHash, writeAtomic, writeSealed } from "./state.mjs";

export const POLICY_ID = "nightwatch:deterministic-policy";
export const MAX_SCOUT_ATTEMPTS = 3;
const HANDOFF = /HANDOFF:([\w-]+):([0-9a-f]{64})/;
const textOf = (content) => (typeof content === "string" ? content : JSON.stringify(content));

const policy = {
  id: POLICY_ID,
  supports: ["text"],
  async generate(request) {
    const agent = request.agent.id;
    const last = request.messages.at(-1);
    if (last.role === "tool") {
      const found = textOf(last.content).match(HANDOFF);
      return { content: agent === "scout" && found ? found[0] : textOf(last.content).slice(0, 2000) };
    }
    const input = request.messages.filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");
    const args = agent === "scout" ? { jobId: input.match(/JOB:([\w-]+)/)?.[1] ?? "" } : { jobId: input.match(HANDOFF)?.[1] ?? "", digest: input.match(HANDOFF)?.[2] ?? "" };
    return { content: "", toolCalls: [{ id: `${agent}-call`, name: agent === "scout" ? "run_task" : "triage_results", arguments: args }] };
  },
};

/** Runs one task in a fresh bounded child and returns its single JSON result. */
export function runChild(task, { onSpawn, timeoutMs = childLimitMs(task), signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ status: "inconclusive", measured: {}, failures: [], reason: "stopped" });
    // Detached so that Ctrl-C reaches only the scheduler: a worker killed first would look like a crashed task.
    const child = spawn(process.execPath, ["--max-old-space-size=512", path.join(root, "src/worker.mjs")], { cwd: root, stdio: ["pipe", "pipe", "ignore"], detached: true });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (output.length < 4 * 1024 * 1024) output += chunk;
    });
    let hardStop;
    const stop = () => {
      child.stdin.end(); // lets the worker stop its own process group
      hardStop = setTimeout(() => child.kill("SIGKILL"), 5000); // a worker stuck in a loop cannot see the pipe close
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(hardStop);
      signal?.removeEventListener("abort", stop);
      try {
        if (code !== 0) throw new Error("worker failed");
        resolve(JSON.parse(output));
      } catch {
        resolve({ status: "inconclusive", measured: {}, failures: [], reason: code === 3 ? "timeout or stop" : "worker crashed" });
      }
    });
    onSpawn?.(child.pid);
    child.stdin.on("error", () => {});
    child.stdin.write(`${JSON.stringify(task)}\n`);
  });
}

/** Rebuilds a suspect's unit from known fields only, so it can never carry a path. */
export function replayUnit(unit = {}) {
  if (unit.kind === "cases") {
    const cases = (Array.isArray(unit.cases) ? unit.cases : []).map((s) => ({ seed: Number(s.seed) >>> 0, size: Number(s.size), format: String(s.format), mutation: String(s.mutation), tz: String(s.tz) }));
    return { kind: "cases", cases, concurrency: 1 };
  }
  if (unit.kind === "control") return { kind: "control", mode: unit.mode };
  if (unit.kind === "suite") return { kind: "suite", seed: unit.seed, tz: unit.tz, concurrency: unit.concurrency };
  return {};
}

/** The child task for a replay: trusted run-local scratch is added here and nowhere else. */
export function dispatchTask(unit, scratch) {
  const task = { ...replayUnit(unit), ...(unit.attempt === undefined ? {} : { attempt: unit.attempt }) };
  return task.kind === "cases" ? { ...task, scratch } : task;
}

/** Independent reruns in fresh processes, then a four-way verdict per signature. */
export async function classify(result, rerun, attempts = 3) {
  const verdicts = [];
  for (const suspect of result.failures) {
    const reruns = [];
    for (let attempt = 1; attempt <= attempts; attempt += 1) reruns.push(await rerun({ ...replayUnit(suspect.unit), attempt }));
    for (const failure of suspect.failures) {
      const outcomes = reruns.map((r) => {
        if (r.status !== "ok") return "unknown";
        const seen = r.failures.flatMap((u) => u.failures.map((f) => f.signature));
        return seen.includes(failure.signature) ? "fail" : seen.length === 0 ? "pass" : "other";
      });
      const all = ["fail", ...outcomes]; // the original observation counts as the first attempt
      const verdict = all.some((o) => o === "unknown" || o === "other") ? "inconclusive" : all.includes("pass") ? "intermittent" : "reproducible";
      verdicts.push({ ...failure, verdict, attempts: all, control: suspect.control === true, unit: replayUnit(suspect.unit), inputSha256: suspect.inputSha256 });
    }
  }
  if (result.status !== "ok") return { outcome: "inconclusive", verdicts };
  return { outcome: verdicts.length === 0 ? "clean-sample" : "failures", verdicts };
}

const WORKFLOW = {
  id: "nightwatch-triage",
  name: "NightWatch scout to triage",
  version: "1",
  entryNodeIds: ["scout"],
  outputNodeId: "triage",
  nodes: ["scout", "triage"].map((id) => ({ id, kind: "agent", config: { agentId: id } })),
  edges: [{ id: "scout-hands-off-to-triage", source: "scout", target: "triage" }],
};

const AGENTS = [
  { id: "scout", name: "Scout", instructions: "Run the assigned test task once and hand its evidence to Triage.", model: POLICY_ID, tools: ["run_task"] },
  { id: "triage", name: "Triage", instructions: "Verify suspects independently and classify them.", model: POLICY_ID, tools: ["triage_results"] },
];

export const JOB_ID = /^job-\d{5,9}$/;

export function paths(runDir, jobId) {
  if (!JOB_ID.test(jobId)) throw new Error("HOLD: untrusted job ID");
  return {
    job: path.join(runDir, "state/jobs", `${jobId}.job.json`),
    result: path.join(runDir, "state/jobs", `${jobId}.scout.json`),
    triage: path.join(runDir, "state/jobs", `${jobId}.triage.json`),
    checkpoints: path.join(runDir, "state/omega", `${jobId}.json`),
  };
}

const checkpointKey = (phase, completed) => `${phase}:${completed}`;

/** One job's working state. After a stop nothing more is written, so disk looks exactly as after a crash. */
function jobContext({ runDir, job, journal, record, signal }) {
  const prior = journal.filter((entry) => entry.jobId === job.jobId);
  const context = {
    job,
    signal,
    prior,
    files: paths(runDir, job.jobId),
    scratch: path.join(runDir, "state/scratch"),
    scoutDigest: prior.find((e) => e.type === "scout.done")?.digest,
    triageDigest: prior.find((e) => e.type === "triage.done")?.digest,
    checkpoints: new Set(prior.filter((e) => e.type === "checkpoint").map((e) => checkpointKey(e.phase, e.completed))),
    hold: undefined,
    stopped: false,
  };
  context.record = (entry) => {
    if (!context.stopped) record(entry);
  };
  context.event = (entry) => {
    if (!context.stopped) appendLine(path.join(runDir, "state/events.jsonl"), { jobId: job.jobId, ...entry });
  };
  return context;
}

const countPrior = (context, type) => context.prior.filter((e) => e.type === type).length;

function held(context, reason) {
  context.hold = reason;
  return { held: reason };
}

function stopJob(context) {
  context.stopped = true;
  return { held: "stopped" };
}

/** Runs a task; a stop that arrives before or during it silences the job from that moment. */
async function interruptible(context, work) {
  if (context.signal?.aborted) return stopJob(context);
  const onAbort = () => stopJob(context);
  context.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await work();
  } finally {
    context.signal?.removeEventListener("abort", onAbort);
  }
}

const spawnRecorder = (context) => (pid) => context.record({ type: "child", jobId: context.job.jobId, pid });

/** True when a sealed file holds this job's result for this tree and exactly this task. */
const sealedForJob = ({ job }, sealed) => sealed.state === "valid" && sealed.body.jobId === job.jobId && sealed.body.tree === job.tree && isDeepStrictEqual(sealed.body.task, job.task);

const handoff = (context, digest) => ({ handoff: `HANDOFF:${context.job.jobId}:${digest}` });

function acknowledgeScout(context, digest) {
  context.record({ type: "scout.done", jobId: context.job.jobId, digest });
  context.scoutDigest = digest;
  return handoff(context, digest);
}

function adoptCompleted(context, digest) {
  const existing = readSealed(context.files.result);
  if (!sealedForJob(context, existing) || existing.digest !== digest) return held(context, `completed scout result is ${existing.state === "missing" ? "missing" : "stale"}`);
  const intents = countPrior(context, "scout.intent");
  if (intents === 0) return held(context, "completed scout result has no intent");
  if (intents > MAX_SCOUT_ATTEMPTS) return held(context, "completed scout result has too many attempts");
  context.event({ type: "adopted", agent: "scout" });
  return handoff(context, digest);
}

/** Runs the Scout task; `earlier` counts the attempts that were interrupted. */
function runScout(context, earlier) {
  const { job, signal } = context;
  return interruptible(context, async () => {
    // A crash may already have left the retry record without its intent.
    if (countPrior(context, "scout.retry") < earlier) context.record({ type: "scout.retry", jobId: job.jobId, attempt: earlier + 1, reason: "interrupted" });
    context.record({ type: "scout.intent", jobId: job.jobId });
    const result = await runChild(job.task, { signal, onSpawn: spawnRecorder(context) });
    if (context.stopped) return { held: "stopped" };
    return acknowledgeScout(context, writeSealed(context.files.result, { jobId: job.jobId, tree: job.tree, task: job.task, result }));
  });
}

function resumeScout(context, earlier) {
  const existing = readSealed(context.files.result);
  if (sealedForJob(context, existing)) {
    // The work was finished and only its acknowledgement was lost.
    const next = acknowledgeScout(context, existing.digest);
    context.event({ type: "adopted", agent: "scout" });
    return next;
  }
  if (earlier >= MAX_SCOUT_ATTEMPTS) return held(context, `scout task was interrupted ${earlier} times; not run again`);
  // Safe to repeat: a pure function of its saved seed, sealed only by us, no recorded child alive, scratch wiped.
  return runScout(context, earlier);
}

function scoutTask(context, jobId) {
  if (jobId !== context.job.jobId) return held(context, "scout received a different job");
  if (treeHash() !== context.job.tree) return held(context, "source tree changed before the scout task");
  if (countPrior(context, "scout.done") > 1) return held(context, "duplicate scout records");
  const done = context.prior.find((e) => e.type === "scout.done");
  if (done) return adoptCompleted(context, done.digest);
  const earlier = countPrior(context, "scout.intent");
  return earlier > 0 ? resumeScout(context, earlier) : runScout(context, 0);
}

function verifySuspects(context, evidence, digest) {
  const { job, signal, scratch } = context;
  return interruptible(context, async () => {
    context.event({ type: "handoff", from: "scout", to: "triage", digest });
    // Verification is read-only, so it may safely be repeated after a crash.
    context.record({ type: "triage.intent", jobId: job.jobId });
    if (job.triagePauseMs) await new Promise((resolve) => setTimeout(resolve, job.triagePauseMs)); // recovery demonstration only
    const triage = await classify(evidence.body.result, (unit) => runChild(dispatchTask(unit, scratch), { signal, onSpawn: spawnRecorder(context) }));
    if (context.stopped) return { held: "stopped" };
    const sealed = writeSealed(context.files.triage, { jobId: job.jobId, tree: job.tree, scoutDigest: digest, ...triage });
    context.record({ type: "triage.done", jobId: job.jobId, digest: sealed, outcome: triage.outcome });
    context.triageDigest = sealed;
    return { outcome: triage.outcome };
  });
}

/** Adopts a triage that was already sealed; undefined means it still has to be done. */
function finishedTriage(context, scoutDigest) {
  const { jobId, tree } = context.job;
  const sealed = readSealed(context.files.triage);
  const bound = sealed.state === "valid" && sealed.body.jobId === jobId && sealed.body.tree === tree && sealed.body.scoutDigest === scoutDigest;
  const done = context.prior.find((e) => e.type === "triage.done");
  if (done && !(bound && done.digest === sealed.digest)) return held(context, `completed triage result is ${sealed.state === "missing" ? "missing" : "stale"}`);
  if (!bound) return undefined;
  const { outcome } = sealed.body;
  if (!done) {
    // Only the acknowledgement was lost.
    context.record({ type: "triage.done", jobId, digest: sealed.digest, outcome, recovered: true });
    context.triageDigest = sealed.digest;
  }
  context.event({ type: "adopted", agent: "triage" });
  return { outcome };
}

function triageTask(context, jobId, digest) {
  if (context.stopped) return { held: "stopped" };
  if (context.hold) return { held: context.hold };
  const evidence = readSealed(context.files.result);
  const trusted = jobId === context.job.jobId && sealedForJob(context, evidence) && evidence.digest === digest && digest === context.scoutDigest;
  if (!trusted || treeHash() !== context.job.tree) return held(context, "handoff evidence is missing or stale");
  return finishedTriage(context, digest) ?? verifySuspects(context, evidence, digest);
}

function jobTools(context) {
  const tools = new ToolRegistry();
  tools.register({
    name: "run_task",
    description: "Run one bounded test task.",
    mutating: true,
    inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
    async execute({ jobId }) {
      return scoutTask(context, jobId);
    },
  });
  tools.register({
    name: "triage_results",
    description: "Verify suspects in fresh processes and classify them.",
    mutating: true,
    inputSchema: { type: "object", properties: { jobId: { type: "string" }, digest: { type: "string" } }, required: ["jobId", "digest"] },
    async execute({ jobId, digest }) {
      return triageTask(context, jobId, digest);
    },
  });
  return tools;
}

/** Journals a checkpoint once: a resumed complete workflow writes its finished checkpoint again. */
function recordCheckpoint(context, { phase, completedNodeIds }, extra = {}) {
  const key = checkpointKey(phase, completedNodeIds);
  if (context.checkpoints.has(key)) return;
  context.checkpoints.add(key);
  context.record({ type: "checkpoint", jobId: context.job.jobId, phase, completed: completedNodeIds, ...extra });
}

/** Runs the Omega workflow, resuming from its latest superstep checkpoint if there is one. */
async function runWorkflow(context) {
  const { job } = context;
  const store = new FileWorkflowRunStore(context.files.checkpoints);
  const runId = `nw-${job.jobId}`;
  const input = { input: `JOB:${job.jobId}` };
  const saved = await store.get(runId);
  const stored = saved?.run.checkpoints ?? [];
  // A kill between the Omega store and the journal loses only the record, which the store still has.
  for (const cp of stored) recordCheckpoint(context, cp, { recovered: true });
  const checkpoint = stored.filter((c) => c.phase === "after_superstep").at(-1);
  let first = !saved;
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(policy), tools: jobTools(context) }),
    agents: AGENTS,
    journal: false,
    durability: "sync",
    onEvent: (e) => context.event({ type: "omega", kind: e.kind, nodeId: e.nodeId }),
    onCheckpoint: async (cp, run) => {
      if (context.stopped) return;
      const now = new Date().toISOString();
      await store.appendCheckpoint({ workflow: WORKFLOW, input, runId, workflowId: run.workflowId, traceId: run.traceId, status: cp.phase === "finished" ? "succeeded" : "running", startedAt: now, endedAt: now, supersteps: cp.superstep, checkpoint: cp, isFirst: first });
      first = false;
      recordCheckpoint(context, cp);
    },
  });
  if (checkpoint) context.event({ type: "resume-from-checkpoint", completed: checkpoint.completedNodeIds });
  return checkpoint ? runner.resume(WORKFLOW, input, { checkpoint, runId }) : runner.run(WORKFLOW, input);
}

/** Records how the job ended: done only with a sealed triage, otherwise held. */
function closeJob(context, output) {
  const { jobId } = context.job;
  const finished = readSealed(context.files.triage);
  let reason = context.hold;
  if (!reason && (output.status !== "succeeded" || finished.state !== "valid")) reason = `Omega workflow ended ${output.status} without sealed triage`;
  // A workflow resumed after triage never calls the tool, so the digest is compared here too.
  if (!reason && finished.digest !== context.triageDigest) reason = "completed triage result is stale";
  if (reason) {
    context.record({ type: "job.held", jobId, reason });
    return { status: "held", reason };
  }
  context.record({ type: "job.done", jobId, outcome: finished.body.outcome });
  return { status: "done", outcome: finished.body.outcome };
}

/**
 * Executes or resumes one job. `journal` holds this run's prior records. Finished work is adopted, never
 * repeated; an interrupted Scout task is run again up to MAX_SCOUT_ATTEMPTS, and each repeat is recorded.
 */
export async function runJob({ runDir, job, journal, record, signal }) {
  const context = jobContext({ runDir, job, journal, record, signal });
  if (context.prior.some((e) => e.type === "job.done" || e.type === "job.held")) throw new Error("HOLD: job is already closed");
  mkdirSync(context.scratch, { recursive: true });
  writeAtomic(context.files.job, JSON.stringify(job));
  const output = await runWorkflow(context);
  return context.stopped ? { status: "stopped" } : closeJob(context, output);
}
