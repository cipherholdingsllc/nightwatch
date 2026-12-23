// Two Omega agents, Scout and Triage, in one checkpointed Omega workflow.
// NO LANGUAGE MODEL IS USED: each agent's "model" is a fixed local policy that calls its one tool
// and reports the result. Omega runs the agent loop, tool dispatch, handoff edge and checkpoints.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AgentWorkflowRunner, FileWorkflowRunStore, OmegaRuntime, ProviderRegistry, ToolRegistry } from "@future-agi/omega-core";
import { appendLine, readSealed, root, treeHash, writeAtomic, writeSealed } from "./state.mjs";

export const POLICY_ID = "nightwatch:deterministic-policy";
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
export function runChild(task, { onSpawn, timeoutMs = 120_000, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ status: "inconclusive", measured: {}, failures: [], reason: "stopped" });
    const child = spawn(process.execPath, ["--max-old-space-size=512", path.join(root, "src/worker.mjs")], { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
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

/**
 * Executes or resumes one job. `journal` holds this run's prior records. An effect with an intent but
 * no recorded completion is held and never reissued.
 */
export async function runJob({ runDir, job, journal, record, signal }) {
  const files = paths(runDir, job.jobId);
  const prior = journal.filter((entry) => entry.jobId === job.jobId);
  if (prior.some((e) => e.type === "job.done" || e.type === "job.held")) throw new Error("HOLD: job is already closed");
  const scratch = path.join(runDir, "state/scratch");
  let scoutDigest = prior.find((e) => e.type === "scout.done")?.digest;
  const matches = (body) => body.jobId === job.jobId && body.tree === job.tree;
  const event = (entry) => appendLine(path.join(runDir, "state/events.jsonl"), { jobId: job.jobId, ...entry });
  let hold;
  const held = (reason) => {
    hold = reason;
    return { held: reason };
  };

  const tools = new ToolRegistry();
  tools.register({
    name: "run_task",
    description: "Run one bounded test task.",
    mutating: true,
    inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
    async execute({ jobId }) {
      if (jobId !== job.jobId) return held("scout received a different job");
      if (treeHash() !== job.tree) return held("source tree changed before the scout task");
      const count = (type) => prior.filter((e) => e.type === type).length;
      if (count("scout.intent") > 1 || count("scout.done") > 1) return held("duplicate scout records");
      const done = prior.find((e) => e.type === "scout.done");
      const existing = readSealed(files.result);
      if (done) {
        if (existing.state !== "valid" || existing.digest !== done.digest || !matches(existing.body) || !isDeepStrictEqual(existing.body.task, job.task)) return held(`completed scout result is ${existing.state === "missing" ? "missing" : "stale"}`);
        if (count("scout.intent") !== 1) return held("completed scout result has no intent");
        event({ type: "adopted", agent: "scout" });
        return { handoff: `HANDOFF:${jobId}:${existing.digest}` };
      }
      if (prior.some((e) => e.type === "scout.intent")) return held("scout task was in flight with unknown outcome; not reissued");
      record({ type: "scout.intent", jobId });
      const result = await runChild(job.task, { signal, onSpawn: (pid) => record({ type: "child", jobId, pid }) });
      if (signal?.aborted) return held("stopped while the task was running");
      const digest = writeSealed(files.result, { jobId, tree: job.tree, task: job.task, result });
      record({ type: "scout.done", jobId, digest });
      scoutDigest = digest;
      return { handoff: `HANDOFF:${jobId}:${digest}` };
    },
  });
  tools.register({
    name: "triage_results",
    description: "Verify suspects in fresh processes and classify them.",
    mutating: true,
    inputSchema: { type: "object", properties: { jobId: { type: "string" }, digest: { type: "string" } }, required: ["jobId", "digest"] },
    async execute({ jobId, digest }) {
      if (hold) return { held: hold };
      const evidence = readSealed(files.result);
      if (jobId !== job.jobId || evidence.state !== "valid" || evidence.digest !== digest || digest !== scoutDigest || !matches(evidence.body) || !isDeepStrictEqual(evidence.body.task, job.task) || treeHash() !== job.tree) return held("handoff evidence is missing or stale");
      event({ type: "handoff", from: "scout", to: "triage", digest });
      // Verification is read-only, so it may safely be repeated after a crash.
      record({ type: "triage.intent", jobId });
      if (job.triagePauseMs) await new Promise((resolve) => setTimeout(resolve, job.triagePauseMs)); // recovery demonstration only
      const triage = await classify(evidence.body.result, (unit) => runChild(dispatchTask(unit, scratch), { signal, onSpawn: (pid) => record({ type: "child", jobId, pid }) }));
      if (signal?.aborted) return held("stopped during verification");
      const sealed = writeSealed(files.triage, { jobId, tree: job.tree, scoutDigest: digest, ...triage });
      record({ type: "triage.done", jobId, digest: sealed, outcome: triage.outcome });
      return { outcome: triage.outcome };
    },
  });

  mkdirSync(scratch, { recursive: true });
  writeAtomic(files.job, JSON.stringify(job));
  const store = new FileWorkflowRunStore(files.checkpoints);
  const runId = `nw-${job.jobId}`;
  const input = { input: `JOB:${job.jobId}` };
  const saved = await store.get(runId);
  const checkpoint = saved?.run.checkpoints?.filter((c) => c.phase === "after_superstep").at(-1);
  let first = !saved;
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(policy), tools }),
    agents: AGENTS,
    journal: false,
    durability: "sync",
    onEvent: (e) => event({ type: "omega", kind: e.kind, nodeId: e.nodeId }),
    onCheckpoint: async (cp, context) => {
      const now = new Date().toISOString();
      await store.appendCheckpoint({ workflow: WORKFLOW, input, runId, workflowId: context.workflowId, traceId: context.traceId, status: cp.phase === "finished" ? "succeeded" : "running", startedAt: now, endedAt: now, supersteps: cp.superstep, checkpoint: cp, isFirst: first });
      first = false;
      record({ type: "checkpoint", jobId: job.jobId, phase: cp.phase, completed: cp.completedNodeIds });
    },
  });
  if (checkpoint) event({ type: "resume-from-checkpoint", completed: checkpoint.completedNodeIds });
  const output = checkpoint ? await runner.resume(WORKFLOW, input, { checkpoint, runId }) : await runner.run(WORKFLOW, input);
  const finished = readSealed(files.triage);
  if (!hold && (output.status !== "succeeded" || finished.state !== "valid")) hold = `Omega workflow ended ${output.status} without sealed triage`;
  if (hold) record({ type: "job.held", jobId: job.jobId, reason: hold });
  else record({ type: "job.done", jobId: job.jobId, outcome: finished.body.outcome });
  return hold ? { status: "held", reason: hold } : { status: "done", outcome: finished.body.outcome };
}
