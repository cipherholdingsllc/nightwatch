// Synthetic run state in a temporary directory. Nothing here launches a campaign, suite or worker.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { classify, dispatchTask, paths, POLICY_ID } from "../../src/agents.mjs";
import { seedFrom } from "../../src/campaign.mjs";
import { assessRun, buildReport } from "../../src/report.mjs";
import { appendRecord, chainProblems } from "../../src/ledger.mjs";
import { openRecords } from "../../src/run-chain.mjs";
import { createRun, executeRun, identityDigest, journalFile, loadIdentity, matchesPlan, planJob, receiptsFile, runDirectory, verifyRun } from "../../src/runner.mjs";
import { appendLine, readLines, root, treeHash, writeSealed } from "../../src/state.mjs";
import { sha256 } from "../../src/summarize.mjs";

const temporary = mkdtempSync(path.join(os.tmpdir(), "nightwatch-proof-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
const omega = JSON.parse(readFileSync(path.join(root, "node_modules/@future-agi/omega-core/package.json"), "utf8")).version;
let counter = 0;

/** Writes a healthy one-job run (its only job is the final suite), with hooks to damage it. */
function synthetic({ edit = () => {}, suiteStatus = "ok", finalCheck = "passed", chained = false, reason } = {}) {
  const runId = `synthetic-${(counter += 1)}`;
  const runDir = path.join(temporary, runId);
  mkdirSync(path.join(runDir, "state/jobs"), { recursive: true });
  const config = { durationMs: 1000, intervalMs: 1000, casesPerBatch: 1, maxSize: 10, suiteEvery: 1, controls: false, maxJobs: 0 };
  const identity = { runId, tree: treeHash(), campaignSeed: seedFrom(runId), config, configDigest: sha256(JSON.stringify(config)), node: process.version, omega, policy: POLICY_ID, model: "none", ...(chained ? { chained } : {}) };
  const job = { ...planJob(identity, 0, path.join(runDirectory(runId), "state/scratch")), final: true };
  const jobId = job.jobId;
  const files = paths(runDir, jobId);
  const outcome = suiteStatus === "ok" ? "clean-sample" : "inconclusive";
  writeFileSync(path.join(runDir, "identity.json"), JSON.stringify(identity));
  writeFileSync(files.job, JSON.stringify(job));
  const scout = writeSealed(files.result, { jobId, tree: identity.tree, task: job.task, result: { status: suiteStatus, measured: { suiteTests: 3, suitePass: 3, suiteFail: 0 }, failures: [], ...(reason ? { reason } : {}) } });
  const triage = writeSealed(files.triage, { jobId, tree: identity.tree, scoutDigest: scout, outcome, verdicts: [] });
  const omegaEvent = (kind, nodeId) => ({ jobId, type: "omega", kind: `workflow.${kind}`, ...(nodeId ? { nodeId } : {}) });
  const state = {
    journal: [
      { type: "job.start", jobId },
      { type: "scout.intent", jobId },
      { type: "child", jobId, pid: 1 },
      { type: "scout.done", jobId, digest: scout },
      { type: "checkpoint", jobId, phase: "after_superstep", completed: ["scout"] },
      { type: "triage.intent", jobId },
      { type: "triage.done", jobId, digest: triage, outcome },
      { type: "checkpoint", jobId, phase: "after_superstep", completed: ["scout", "triage"] },
      { type: "checkpoint", jobId, phase: "finished", completed: ["scout", "triage"] },
      { type: "job.done", jobId, outcome },
    ],
    events: [
      omegaEvent("started"),
      omegaEvent("superstep.started"),
      omegaEvent("step.started", "scout"),
      omegaEvent("step.finished", "scout"),
      omegaEvent("checkpointed"),
      omegaEvent("superstep.started"),
      omegaEvent("step.started", "triage"),
      { jobId, type: "handoff", from: "scout", to: "triage", digest: scout },
      omegaEvent("step.finished", "triage"),
      omegaEvent("checkpointed"),
      omegaEvent("checkpointed"),
      omegaEvent("finished"),
    ],
    receipts: [
      { type: "start", segment: 1, elapsedMs: 0, identity: identityDigest(identity) },
      { type: "heartbeat", segment: 1, elapsedMs: 900, jobId },
      { type: "stop", segment: 1, elapsedMs: 1100, status: "COMPLETE", totalObservedMs: 1100, finalCheck, stoppedBySignal: false },
    ],
  };
  edit(state, { files, job, identity });
  if (chained) writeChained(runDir, identity, state);
  else for (const [name, records] of Object.entries(state)) for (const record of records) appendLine(path.join(runDir, `state/${name}.jsonl`), record);
  return { runDir, job, identity };
}

/** As a night writes them: the start receipt before the journal, the later receipts after it. */
function writeChained(runDir, identity, { journal, events, receipts }) {
  const records = openRecords(runDir, identity);
  const [start, ...rest] = receipts;
  records.receipt(start);
  journal.forEach(records.record);
  rest.forEach(records.receipt);
  for (const event of events) appendLine(path.join(runDir, "state/events.jsonl"), event);
}

describe("proof and local quality", () => {
  it("accepts a consistent run and reports it clean", () => {
    const { runDir } = synthetic();
    assert.deepEqual(assessRun(runDir).problems, []);
    const report = buildReport(runDir);
    assert.match(report, /status \*\*COMPLETE\*\*/);
    assert.match(report, /Local quality: \*\*CLEAN\*\*/);
    assert.match(report, /longest single segment/);
  });

  it("accepts a triage-only resume from the checkpoint after scout", () => {
    const { runDir } = synthetic({
      edit(state) {
        const intent = state.journal.findIndex((e) => e.type === "triage.intent");
        state.journal.splice(intent, 0, { ...state.journal[intent] });
        const at = state.events.findIndex((e) => e.type === "handoff");
        const again = ["workflow.started", "workflow.superstep.started", "workflow.step.started"].map((kind) => ({ jobId: "job-00000", type: "omega", kind, ...(kind.endsWith("step.started") && !kind.includes("superstep") ? { nodeId: "triage" } : {}) }));
        state.events.splice(at + 1, 0, { jobId: "job-00000", type: "resume-from-checkpoint", completed: ["scout"] }, ...again, { ...state.events[at] });
      },
    });
    assert.equal(verifyRun(runDir)[0].proof, "PROVEN");
  });

  const drop = (list, type) => (state) => (state[list] = state[list].filter((r) => (r.kind ?? r.phase ?? r.type) !== type));
  const twice = (list, type) => (state) => state[list].push({ ...state[list].find((r) => r.type === type) });
  const negatives = {
    "duplicate scout intent": twice("journal", "scout.intent"),
    "duplicate completion": twice("journal", "job.done"),
    "missing handoff": drop("events", "handoff"),
    "wrong handoff digest": (state) => (state.events.find((e) => e.type === "handoff").digest = "0".repeat(64)),
    "second triage without a resume": twice("journal", "triage.intent"),
    "missing finished checkpoint": drop("journal", "finished"),
    "missing workflow.finished": drop("events", "workflow.finished"),
    "contradictory outcome": (state) => (state.journal.at(-1).outcome = "failures"),
    "wrong scout digest in triage": (state, { files }) => {
      const sealed = JSON.parse(readFileSync(files.triage, "utf8")).body;
      state.journal.find((e) => e.type === "triage.done").digest = writeSealed(files.triage, { ...sealed, scoutDigest: "0".repeat(64) });
    },
    "altered job plan": (state, { files, job }) => writeFileSync(files.job, JSON.stringify({ ...job, seed: job.seed + 1 })),
    "a consistently resealed suite failure": (state, { files }) => {
      const read = (file) => JSON.parse(readFileSync(file, "utf8")).body;
      const scout = read(files.result);
      scout.result.measured.suiteFail = 1;
      const digest = writeSealed(files.result, scout);
      const sealed = writeSealed(files.triage, { ...read(files.triage), scoutDigest: digest });
      for (const record of [...state.journal, ...state.events]) {
        if (record.type === "scout.done" || record.type === "handoff") record.digest = digest;
        if (record.type === "triage.done") record.digest = sealed;
      }
    },
    "missing first checkpoint": (state) => state.journal.splice(state.journal.findIndex((e) => e.phase === "after_superstep"), 1),
    "duplicate handoff": twice("events", "handoff"),
    "duplicate workflow.finished": (state) => state.events.push({ ...state.events.at(-1) }),
    "duplicate triage.done": twice("journal", "triage.done"),
    "missing scout step finish": (state) => state.events.splice(state.events.findIndex((e) => e.kind === "workflow.step.finished"), 1),
    "missing scout child": drop("journal", "child"),
  };
  for (const [name, edit] of Object.entries(negatives)) {
    it(`rejects ${name}`, () => {
      const { runDir } = synthetic({ edit });
      assert.notEqual(verifyRun(runDir)[0].proof, "PROVEN");
      assert.equal(assessRun(runDir).quality, "NOT CLEAN");
    });
  }

  const jobId = "job-00000";
  const workflow = (kind, nodeId) => ({ jobId, type: "omega", kind: `workflow.${kind}`, ...(nodeId ? { nodeId } : {}) });
  const cutPass = () => [workflow("started"), workflow("superstep.started"), workflow("step.started", "scout")];
  const retry = (attempt) => ({ type: "scout.retry", jobId, attempt, reason: "interrupted" });
  /** The crashed first segment never wrote a stop; the second one finished the run. */
  const restart = (state) => {
    const [start, ...rest] = state.receipts;
    state.receipts = [start, { ...start, segment: 2 }, ...rest.map((r) => ({ ...r, segment: 2 }))];
  };
  /** One interrupted attempt, without a child record, per retry number. */
  const interrupted = (...attempts) => (state) => {
    state.journal.splice(1, 0, ...attempts.flatMap((attempt) => [{ type: "scout.intent", jobId }, retry(attempt)]));
    state.events.unshift(...attempts.flatMap(cutPass));
  };
  const lostAcknowledgement = (state) => {
    const at = state.events.findIndex((e) => e.kind === "workflow.step.started");
    state.events.splice(at + 1, 0, { jobId, type: "adopted", agent: "scout" });
    state.events.unshift(...cutPass());
  };

  for (const [name, edit, retries] of [
    ["an interrupted-then-retried scout", interrupted(2), 1],
    ["a lost acknowledgement that was adopted", lostAcknowledgement, 0],
    ["an interruption before the first scout.intent", (state) => state.events.unshift(workflow("started")), 0],
  ]) {
    it(`accepts ${name}`, () => {
      const { runDir } = synthetic({
        edit(state) {
          edit(state);
          restart(state);
        },
      });
      assert.deepEqual(assessRun(runDir).problems, []);
      assert.equal(verifyRun(runDir)[0].scoutRetries, retries);
    });
  }

  const afterDone = (state) => {
    const at = state.journal.findIndex((e) => e.type === "scout.done");
    state.journal.splice(at + 1, 0, retry(2), { type: "scout.intent", jobId });
    state.events.unshift(...cutPass());
  };
  for (const [name, edit] of [
    [
      "a second intent without a retry",
      (state) => {
        state.journal.splice(1, 0, { type: "scout.intent", jobId });
        state.events.unshift(...cutPass());
      },
    ],
    [
      "a retry without a second intent",
      (state) => {
        state.journal.splice(3, 0, retry(2));
        state.events.unshift(...cutPass());
      },
    ],
    ["a retry after scout.done", afterDone],
    ["more than two retries", interrupted(2, 3, 4)],
    ["a wrong attempt number", interrupted(3)],
  ]) {
    it(`rejects ${name}`, () => {
      const { runDir } = synthetic({ edit });
      assert.equal(verifyRun(runDir)[0].proof, "STALE");
    });
  }

  const markRecovered = (state, match) => (state.journal.find(match).recovered = true);
  const secondCheckpoint = (e) => e.phase === "after_superstep" && e.completed.length === 2;
  const resumed = (...completed) => ({ jobId, type: "resume-from-checkpoint", completed });
  const recoveredCheckpoint = (state) => {
    markRecovered(state, secondCheckpoint);
    state.events.push(resumed("scout", "triage"), workflow("started"), workflow("checkpointed"), workflow("finished"));
  };
  const adoptedTriage = (state) => {
    markRecovered(state, (e) => e.type === "triage.done");
    state.events.splice(state.events.findIndex((e) => e.nodeId === "triage" && e.kind === "workflow.step.finished") + 1);
    state.events.push(
      resumed("scout"),
      workflow("started"),
      workflow("superstep.started"),
      workflow("step.started", "triage"),
      { jobId, type: "adopted", agent: "triage" },
      workflow("step.finished", "triage"),
      workflow("checkpointed"),
      workflow("checkpointed"),
      workflow("finished"),
    );
  };
  const recoveredHeartbeat = (state) => (state.receipts.find((r) => r.type === "heartbeat").recovered = true);

  for (const [name, edit] of [
    ["a recovered heartbeat", recoveredHeartbeat],
    ["a recovered checkpoint", recoveredCheckpoint],
    ["an adopted triage", adoptedTriage],
  ]) {
    it(`accepts ${name}`, () => {
      const { runDir } = synthetic({
        edit(state) {
          restart(state);
          edit(state);
        },
      });
      assert.deepEqual(assessRun(runDir).problems, []);
      assert.equal(verifyRun(runDir)[0].proof, "PROVEN");
    });
  }

  it("reports a recovered record without a restart", () => {
    const marked = (state) => markRecovered(state, (e) => e.type === "scout.done");
    const unmarkable = (state) => {
      restart(state);
      marked(state);
    };
    for (const edit of [recoveredHeartbeat, (state) => markRecovered(state, secondCheckpoint), unmarkable]) {
      assert.deepEqual(assessRun(synthetic({ edit }).runDir).problems, ["a recovered record without a restart"]);
    }
  });

  it("reports a job that restarted more often than the run did", () => {
    const { runDir } = synthetic({ edit: interrupted(2) });
    assert.deepEqual(assessRun(runDir).problems, ["a job restarted more often than the run did"]);
  });

  it("keeps time status apart from a failed or inconclusive final suite", () => {
    const assessed = assessRun(synthetic({ suiteStatus: "inconclusive", finalCheck: "inconclusive" }).runDir);
    assert.equal(assessed.status, "COMPLETE");
    assert.equal(assessed.quality, "NOT CLEAN");
  });

  it("shows why a job was inconclusive, as cleaned text", () => {
    const reason = `hit its limit\n## injected | ${root}/secret`;
    const { runDir } = synthetic({ suiteStatus: "inconclusive", finalCheck: "inconclusive", reason });
    assert.match(buildReport(runDir), /## Inconclusive jobs\n- job-00000: hit its limit ## injected {3}<project>\/secret\n/);
    assert.doesNotMatch(buildReport(synthetic().runDir), /## Inconclusive jobs/);
  });

  it("rejects duplicate or missing telemetry and an inconsistent final receipt", () => {
    for (const edit of [twice("receipts", "heartbeat"), drop("receipts", "heartbeat"), (state) => (state.receipts.at(-1).finalCheck = "not run")]) {
      assert.equal(assessRun(synthetic({ edit }).runDir).quality, "NOT CLEAN");
    }
  });

  it("rejects orphan events, a missing observed total and heartbeats out of order", () => {
    const held = (state) => {
      state.journal.push({ type: "job.start", jobId: "job-00001" }, { type: "job.held", jobId: "job-00001", reason: "test" });
      state.receipts.splice(1, 0, { type: "heartbeat", segment: 1, elapsedMs: 0, jobId: "job-00001" });
    };
    for (const [edit, problem] of [
      [(state) => state.events.push({ jobId: "job-99999", type: "omega", kind: "workflow.finished" }), "orphan event record"],
      [(state) => delete state.receipts.at(-1).totalObservedMs, "a receipt is incomplete or malformed"],
      [held, "heartbeat order disagrees with the journal"],
    ]) {
      assert.ok(assessRun(synthetic({ edit }).runDir).problems.includes(problem), problem);
    }
  });

  it("allows pauses only in a bounded demo and rejects untrusted job IDs", () => {
    const { job, identity, runDir } = synthetic();
    assert.ok(matchesPlan(identity, job, 0));
    assert.ok(!matchesPlan(identity, { ...job, triagePauseMs: 5 }, 0));
    assert.ok(!matchesPlan(identity, { ...job, task: { ...job.task, scratch: "/elsewhere" } }, 0));
    assert.throws(() => paths(runDir, "../job-00000"), /HOLD/);
  });
});

describe("the scratch path of a saved job", () => {
  const config = { durationMs: 1000, intervalMs: 100, casesPerBatch: 1, maxSize: 10, suiteEvery: 100, controls: false, maxJobs: 1 };
  const identity = { runId: "scratch-plan", tree: "t", campaignSeed: 1, config };
  const elsewhere = (runId) => path.join(path.sep, "another", "checkout", "runs", runId, "state", "scratch");
  const saved = (scratch) => planJob(identity, 0, scratch);

  it("may lie in another checkout, inside a run of this ID", () => {
    assert.ok(matchesPlan(identity, saved(elsewhere(identity.runId)), 0));
  });

  it("is refused for another run, with '..', relative or missing", () => {
    const dotted = `/another/../checkout/runs/${identity.runId}/state/scratch`;
    for (const scratch of [elsewhere("other-run"), dotted, `runs/${identity.runId}/state/scratch`, undefined]) {
      assert.equal(matchesPlan(identity, saved(scratch), 0), false, String(scratch));
    }
  });

  it("makes a resuming night hold a job whose scratch is not its own", async (t) => {
    const runId = createRun(`scratch-${process.pid}-${Date.now()}`, config);
    const runDir = runDirectory(runId);
    t.after(() => rmSync(runDir, { recursive: true, force: true }));
    const job = planJob(loadIdentity(runDir), 0, elsewhere(runId));
    mkdirSync(path.join(runDir, "state/jobs"), { recursive: true });
    writeFileSync(paths(runDir, job.jobId).job, JSON.stringify(job));
    openRecords(runDir, loadIdentity(runDir)).record({ type: "job.start", jobId: job.jobId });
    await executeRun(runId);
    const journal = readLines(journalFile(runDir));
    assert.equal(journal.find((e) => e.type === "job.held")?.reason, "saved job names another scratch directory");
    assert.ok(!journal.some((e) => e.type === "scout.intent"));
  });
});

describe("the report and the repair ledger", () => {
  const A = "a".repeat(40);
  const issue = { rule: "javascript:S1", message: "Prefer replaceAll", file: "src/x.mjs", line: 12 };
  const picked = (repairId) => ["repair.picked", repairId, { issue }];
  const ready = [
    picked("r001"),
    ["fix.started", "r001", { round: 1, attempt: 1 }],
    ["fixer.usage", "r001", { round: 1, attempt: 1, seconds: 41, costUsd: 0.5 }],
    ["fix.finished", "r001", { round: 1, commit: A }],
    ["checks.finished", "r001", { commit: A, tests: "passed", exam: "passed" }],
    ["branch.pushed", "r001", { commit: A }],
    ["pull.opened", "r001", { commit: A, number: 7 }],
    ["gate.observed", "r001", { commit: A, status: "passed" }],
    ["repair.closed", "r001", { outcome: "ready" }],
  ];
  const others = [
    picked("r002"),
    ["fix.started", "r002", { round: 1, attempt: 1 }],
    ["repair.closed", "r002", { outcome: "rejected", reason: "patch refused" }],
    picked("r003"),
    ["repair.closed", "r003", { outcome: "held", reason: `bad\n## injected \`code\` | ${root}/secret` }],
    picked("r004"),
  ];

  function withLedger(entries) {
    const { runDir } = synthetic();
    const file = path.join(runDir, "repairs/ledger.jsonl");
    mkdirSync(path.dirname(file));
    for (const [type, repairId, fields] of entries) appendRecord(file, { type, repairId, ...fields });
    return { runDir, file };
  }

  it("lists ready, rejected, held and open repairs with cleaned text", () => {
    const report = buildReport(withLedger([...ready, ...others]).runDir);
    assert.match(report, /- ready: 1; rejected: 1; held: 1\n- still open: 1\n/);
    assert.match(report, /- ready: Prefer replaceAll — src\/x\.mjs — pull request 7, commit a{12}\n/);
    assert.match(report, /- rejected r002: patch refused\n/);
    assert.match(report, /- held r003: bad ## injected/);
    assert.match(report, /Tirion ran 2 times, 41 seconds, cost not fully reported/);
    assert.match(report, /Pull requests waiting for a person: 7\./);
    assert.ok(!report.includes("\n## injected") && !report.includes("`code`") && !report.includes(root));
  });

  it("says 1 time for one run", () => {
    assert.match(buildReport(withLedger(ready).runDir), /Tirion ran 1 time, 41 seconds, cost \$0\.50/);
  });

  it("is HELD and NOT CLEAN when the chain is broken", () => {
    const { runDir, file } = withLedger(ready);
    writeFileSync(file, readFileSync(file, "utf8").replace("Prefer replaceAll", "Something else"));
    const report = buildReport(runDir);
    assert.match(report, /HELD: the repair ledger is not intact/);
    assert.match(report, /Local quality: \*\*NOT CLEAN\*\*/);
    assert.ok(!report.includes("Pull requests waiting") && !report.includes("- ready:"));
  });

  it("still says that no language model was called without a ledger", () => {
    assert.match(buildReport(synthetic().runDir), /No language model was called/);
  });
});

const linesOf = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean);
const rewrite = (file, change) => writeFileSync(file, change(linesOf(file)).map((line) => `${line}\n`).join(""));

describe("the chained journal and receipts", () => {
  const missed = (slot) => ({ type: "slot.missed", slot, segment: 1 });
  const chainedRun = () => synthetic({ chained: true, edit: (state) => state.journal.splice(-1, 0, missed(1), missed(2)) });
  const change = (type, fields) => (lines) =>
    lines.map((line) => {
      const record = JSON.parse(line);
      return record.type === type ? JSON.stringify({ ...record, ...fields }) : line;
    });
  const firstMissed = (lines) => lines.findIndex((line) => line.includes("slot.missed"));

  it("is clean when untouched and reports both heads", () => {
    const { runDir } = chainedRun();
    assert.deepEqual(assessRun(runDir).problems, []);
    const head = (file) => JSON.parse(linesOf(file).at(-1)).hash.slice(0, 16);
    assert.ok(buildReport(runDir).includes(`- chain heads: journal ${head(journalFile(runDir))}, receipts ${head(receiptsFile(runDir))}`));
  });

  const edits = [
    ["a changed heartbeat time", receiptsFile, change("heartbeat", { at: "2020-01-01T00:00:00.000Z" })],
    ["a changed heartbeat elapsedMs", receiptsFile, change("heartbeat", { elapsedMs: 901 })],
    ["a changed observed total", receiptsFile, change("stop", { totalObservedMs: 1101 })],
    ["a changed final check", receiptsFile, change("stop", { finalCheck: "failed" })],
    ["a removed missed slot", journalFile, (lines) => lines.toSpliced(firstMissed(lines), 1)],
    ["a repeated missed slot", journalFile, (lines) => lines.toSpliced(firstMissed(lines), 0, lines[firstMissed(lines)])],
    ["swapped missed slots", journalFile, (lines) => lines.with(firstMissed(lines), lines[firstMissed(lines) + 1]).with(firstMissed(lines) + 1, lines[firstMissed(lines)])],
    ["a cut journal tail", journalFile, (lines) => lines.slice(0, -1)],
    ["an unchained record", journalFile, (lines) => [...lines, JSON.stringify(missed(3))]],
  ];
  for (const [name, fileOf, edit] of edits) {
    it(`is NOT CLEAN after ${name}`, () => {
      const { runDir } = chainedRun();
      rewrite(fileOf(runDir), edit);
      const { quality, problems } = assessRun(runDir);
      assert.equal(quality, "NOT CLEAN");
      assert.ok(problems.some((p) => / chain: .+ \(\d+ in all\)$/.test(p)), problems.join("; "));
    });
  }

  it("is NOT CLEAN after the chained mark is removed", () => {
    const { runDir, identity } = chainedRun();
    writeFileSync(path.join(runDir, "identity.json"), JSON.stringify({ ...identity, chained: undefined }));
    const { quality, problems } = assessRun(runDir);
    assert.equal(quality, "NOT CLEAN");
    assert.ok(problems.some((p) => p.startsWith("journal chain:")) && problems.some((p) => p.startsWith("receipts chain:")));
  });

  it("still accepts an older unchained run and says so", () => {
    const { runDir } = synthetic();
    assert.deepEqual(assessRun(runDir).problems, []);
    assert.match(buildReport(runDir), /- segments: .*\n- the records of this run are not chained\n/);
  });
});

describe("resuming a chained run", () => {
  const config = { durationMs: 1000, intervalMs: 100, casesPerBatch: 1, maxSize: 10, suiteEvery: 100, maxJobs: 1 };
  let resumes = 0;

  /** One started job that the resume holds (its scratch is elsewhere), so that no worker is launched. */
  function started(t, { older = false } = {}) {
    resumes += 1;
    const runId = createRun(`chain-${process.pid}-${Date.now()}-${resumes}`, config);
    const runDir = runDirectory(runId);
    t.after(() => rmSync(runDir, { recursive: true, force: true }));
    if (older) {
      const file = path.join(runDir, "identity.json");
      const identity = { ...loadIdentity(runDir), chained: undefined };
      rmSync(file);
      writeFileSync(file, JSON.stringify(identity));
    }
    const identity = loadIdentity(runDir);
    const job = planJob(identity, 0, path.join(path.sep, "another", "runs", runId, "state", "scratch"));
    mkdirSync(path.join(runDir, "state/jobs"), { recursive: true });
    writeFileSync(paths(runDir, job.jobId).job, JSON.stringify(job));
    const records = openRecords(runDir, identity);
    records.receipt({ type: "start", segment: 1, elapsedMs: 0, identity: identityDigest(identity) });
    records.record({ type: "job.start", jobId: job.jobId });
    records.record({ type: "slot.missed", slot: 1, segment: 1 });
    records.receipt({ type: "heartbeat", segment: 1, elapsedMs: 1, jobId: "job-unused" });
    return { runId, runDir, files: [journalFile(runDir), receiptsFile(runDir)] };
  }

  const tear = (file) => writeFileSync(file, '{"seq":9,"at"', { flag: "a" });

  it("continues a valid chain after a torn last line in either file", async (t) => {
    const { runId, runDir, files } = started(t);
    files.forEach(tear);
    await executeRun(runId);
    for (const file of files) assert.deepEqual(chainProblems(readLines(file)), []);
    assert.ok(!assessRun(runDir).problems.some((p) => p.includes(" chain: ")));
    assert.ok(readLines(files[0]).some((e) => e.type === "job.held"));
  });

  for (const [name, index, from, to] of [
    ["journal", 0, '"job.start"', '"job.begin"'],
    ["receipts", 1, '"elapsedMs":0', '"elapsedMs":5'],
  ]) {
    it(`refuses an edited record in the ${name} and writes nothing`, async (t) => {
      const { runId, files } = started(t);
      rewrite(files[index], (lines) => lines.with(0, lines[0].replace(from, to)));
      files.forEach(tear);
      const before = files.map((file) => readFileSync(file, "utf8"));
      await assert.rejects(executeRun(runId), /HOLD: \w+ chain:/);
      assert.deepEqual(
        files.map((file) => readFileSync(file, "utf8")),
        before,
      );
    });
  }

  it("keeps an older run unchained", async (t) => {
    const { runId, files } = started(t, { older: true });
    await executeRun(runId);
    assert.ok(files.flatMap((file) => readLines(file)).every((r) => r.hash === undefined && r.journalSeq === undefined));
  });
});

describe("replay dispatch", () => {
  const spec = { seed: 1, size: 2, format: "tap", mutation: "none", tz: "UTC" };
  const unit = { kind: "cases", cases: [{ ...spec, path: "/untrusted" }], concurrency: 9, scratch: "/untrusted" };

  it("adds only the trusted scratch", () => {
    assert.deepEqual(dispatchTask({ ...unit, attempt: 2 }, "trusted"), { kind: "cases", cases: [spec], concurrency: 1, attempt: 2, scratch: "trusted" });
  });

  it("never carries a suspect's paths into reruns or verdicts", async () => {
    const seen = [];
    const failures = [{ signature: "s", testId: "t" }];
    const { verdicts } = await classify({ status: "ok", failures: [{ unit, failures }] }, async (rerun) => {
      seen.push(rerun);
      return { status: "ok", failures: [{ failures }] };
    });
    assert.doesNotMatch(JSON.stringify([seen, verdicts]), /untrusted|scratch/);
    assert.equal(verdicts[0].verdict, "reproducible");
  });
});
