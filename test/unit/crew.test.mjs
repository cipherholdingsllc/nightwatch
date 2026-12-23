import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { crewDirectory, ledgerFile, runCrew } from "../../src/crew.mjs";
import { traceRepair } from "../../src/graph.mjs";
import { appendRecord, chainProblems, readLedger } from "../../src/ledger.mjs";
import { invariantProblems, replay } from "../../src/repair-model.mjs";
import { runDirectory } from "../../src/run-files.mjs";
import { sha256 } from "../../src/summarize.mjs";

const RUN = "test-run";
const BASE = "a".repeat(40);
const OTHER = "f".repeat(40);
const EVENT = /^(?:repair|fix|checks|branch|pull|gate)\.(?!usage|detail|pending)/;
const ISSUE = { key: "K1", rule: "javascript:S1", type: "CODE_SMELL", file: "src/a.mjs", line: 3, message: "simplify this", effortMinutes: 5 };

const CONFIG = {
  repository: "owner/name",
  baseBranch: "main",
  sonarProject: "owner_name",
  editable: ["src/"],
  examFile: null,
  limits: { maxRepairs: 1, maxOpenPulls: 2, scanEveryMs: 10, gatePollMs: 100, maxGateWaitMs: 1000, maxEffortMinutes: 30 },
};

class CrashError extends Error {
  fatal = true;
}

function makeWorld(t, options = {}) {
  const runsRoot = mkdtempSync(path.join(os.tmpdir(), "crew-test-"));
  t.after(() => rmSync(runsRoot, { recursive: true, force: true }));
  return {
    runsRoot,
    file: ledgerFile(RUN, runsRoot),
    clock: Date.parse("2026-01-01T00:00:00Z"),
    verdicts: ["passed"],
    issues: [ISSUE],
    rounds: new Map(),
    checked: new Set(),
    remote: new Map(),
    pulls: new Map(),
    openPulls: 0,
    effects: [],
    violations: [],
    points: 0,
    crash: null,
    ...options,
  };
}

/** Every ledger append and outside effect is a point where the process may die, before or after it. */
function point(world, action) {
  world.points += 1;
  const armed = world.crash?.k === world.points ? world.crash.when : "";
  if (armed === "before") throw new CrashError("before");
  const result = action();
  if (armed === "after") throw new CrashError("after");
  return result;
}

function effect(world, name, action) {
  return point(world, () => {
    world.effects.push(name);
    return action();
  });
}

// An effect the ledger already acknowledges must never be made again.
function forbid(world, name, match) {
  if (readLedger(world.file).some((record) => match(record))) world.violations.push(`repeated ${name}`);
}

const headFile = (directory) => path.join(directory, ".git", "HEAD");
const headOfClone = (directory) => readFileSync(headFile(directory), "utf8");

function fakeWorkspace(world) {
  return ({ directory }) => ({
    async prepare({ start }) {
      effect(world, "prepare", () => {
        mkdirSync(path.join(directory, ".git"), { recursive: true });
        writeFileSync(headFile(directory), start);
      });
    },
    async inspect() {
      return world.refuse ? { ok: false, reasons: ["too many files"] } : { ok: true, reasons: [], files: ["src/a.mjs"], added: 1, removed: 1, digest: "d1" };
    },
    async commit() {
      return effect(world, "commit", () => {
        const round = Number(readFileSync(path.join(directory, "round"), "utf8"));
        const commit = sha256(`${headOfClone(directory)}:${round}`).slice(0, 40);
        world.rounds.set(commit, round);
        writeFileSync(headFile(directory), commit);
        return commit;
      });
    },
    async runChecks() {
      const commit = headOfClone(directory);
      forbid(world, "check", (r) => r.type === "checks.finished" && r.commit === commit);
      return effect(world, "checks", () => {
        world.checked.add(commit);
        return { status: "passed", results: [{ command: ["npm", "test"], code: 0, timedOut: false, durationMs: 5 }] };
      });
    },
    async push({ branch, commit }) {
      forbid(world, "push", (r) => r.type === "branch.pushed" && r.commit === commit);
      if (!world.checked.has(commit)) world.violations.push("pushed an unchecked commit");
      return effect(world, "push", () => {
        const already = world.remote.get(branch) === commit;
        world.remote.set(branch, commit);
        return { pushed: !already, already };
      });
    },
    async remove() {
      if (world.stubborn && directory.endsWith(world.stubborn)) throw new Error("ENOTEMPTY");
      effect(world, "remove", () => rmSync(directory, { recursive: true, force: true }));
    },
  });
}

function fakeGitHub(world) {
  const shape = (branch) => ({ ...world.pulls.get(branch), commit: world.remote.get(branch) });
  return () => ({
    async baseCommit() {
      return BASE;
    },
    async gate(commit) {
      const status = world.verdicts[(world.rounds.get(commit) ?? 1) - 1];
      const annotations = [{ path: "src/a.mjs", start_line: 3, message: "still wrong", title: "S2" }];
      return { status, checkId: 1, title: "Quality Gate", annotations, ...(world.verdictFor ? { commit: world.verdictFor } : {}) };
    },
    async findPull(branch) {
      return world.pulls.has(branch) ? shape(branch) : undefined;
    },
    // What GitHub counts: a number, or a function for counts that change or fail.
    async openPullCount() {
      return typeof world.openPulls === "function" ? world.openPulls() : world.openPulls;
    },
    async openPull({ branch, title, body }) {
      forbid(world, "pull request", (r) => r.type === "pull.opened");
      if (world.pulls.has(branch)) world.violations.push("second pull request");
      return effect(world, "openPull", () => {
        world.pulls.set(branch, { number: 7, url: "https://github.com/owner/name/pull/7", title, body });
        return shape(branch);
      });
    },
  });
}

function depsFor(world) {
  return {
    runsRoot: world.runsRoot,
    source: world.runsRoot,
    remoteUrl: "unused",
    createWorkspace: fakeWorkspace(world),
    createGitHub: fakeGitHub(world),
    async fetchIssues() {
      return { source: "sonarqube-api", issues: world.issues, note: "" };
    },
    buildPrompt: ({ round, findings }) => JSON.stringify({ round, findings }),
    async runFixer({ cwd, prompt }) {
      const { round } = JSON.parse(prompt);
      forbid(world, "fix", (r) => r.type === "fix.finished" && r.round === round);
      return effect(world, "fixer", () => {
        writeFileSync(path.join(cwd, "round"), String(round));
        world.onFix?.();
        const status = world.interrupt ? "interrupted" : "completed";
        return { status, reason: "", seconds: 1, inputTokens: 2, outputTokens: 3, costUsd: 0, model: "fake", session: "s1" };
      });
    },
    writeNightLog() {
      throw new Error("a broken night log must not matter");
    },
    now: () => world.clock,
    async sleep(ms) {
      world.clock += ms;
    },
    append: (file, entry, at) => point(world, () => appendRecord(file, entry, at)),
  };
}

const run = (world, extra = {}) => runCrew({ runId: RUN, config: CONFIG, deps: depsFor(world), ...extra });
const ofType = (world, type) => readLedger(world.file).filter((r) => r.type === type);
const count = (world, name) => world.effects.filter((n) => n === name).length;

function assertSound(world, outcome) {
  const records = readLedger(world.file);
  assert.deepEqual(chainProblems(records), []);
  assert.deepEqual(world.violations, []);
  const picked = records.filter((r) => r.type === "repair.picked");
  assert.equal(picked.length, 1);
  const [{ repairId }] = picked;
  const state = replay(records.filter((r) => r.repairId === repairId && EVENT.test(r.type)));
  assert.equal(state.outcome, outcome);
  assert.deepEqual(invariantProblems(state), []);
  assert.ok(world.pulls.size <= 1);
}

test("happy path ends ready with one pull request", async (t) => {
  const world = makeWorld(t);
  const { repairs, status } = await run(world);
  assert.equal(repairs[0].outcome, "ready", repairs[0].reason);
  assert.equal(status, "the repair limit is reached");
  assertSound(world, "ready");
  assert.equal(traceRepair(readLedger(world.file), repairs[0].repairId).complete, true);
  assert.equal(count(world, "openPull"), 1);
  const [pull] = world.pulls.values();
  assert.equal(pull.title, "NightWatch: javascript:S1 in src/a.mjs");
  assert.match(pull.body, /The crew never merges\./);
  assert.ok(!JSON.stringify([pull, readLedger(world.file)]).includes(world.runsRoot));
});

test("a failed gate gets a second round on the same pull request", async (t) => {
  const world = makeWorld(t, { verdicts: ["failed", "passed"] });
  const { repairs } = await run(world);
  assert.equal(repairs[0].outcome, "ready", repairs[0].reason);
  assertSound(world, "ready");
  assert.equal(traceRepair(readLedger(world.file), repairs[0].repairId).complete, true);
  assert.equal(count(world, "openPull"), 1);
  assert.equal(count(world, "push"), 2);
});

test("a gate that fails twice rejects the repair", async (t) => {
  const world = makeWorld(t, { verdicts: ["failed", "failed"] });
  const { repairs } = await run(world);
  assert.equal(repairs[0].outcome, "rejected", repairs[0].reason);
  assertSound(world, "rejected");
});

test("a verdict pending forever holds the repair", async (t) => {
  const world = makeWorld(t, { verdicts: ["pending"] });
  const { repairs } = await run(world);
  assert.equal(repairs[0].reason, "no SonarQube verdict in time");
  assertSound(world, "held");
  assert.equal(ofType(world, "gate.pending").length, 1);
});

test("a verdict for another commit is never used", async (t) => {
  const world = makeWorld(t, { verdictFor: OTHER });
  const { repairs } = await run(world);
  assert.equal(repairs[0].outcome, "held", repairs[0].reason);
  assert.equal(ofType(world, "gate.observed").length, 0);
});

test("a refused patch is never committed or pushed", async (t) => {
  const world = makeWorld(t, { refuse: true });
  const { repairs } = await run(world);
  assert.equal(repairs[0].outcome, "rejected", repairs[0].reason);
  assert.match(repairs[0].reason, /too many files/);
  assert.equal(count(world, "commit") + count(world, "push"), 0);
});

test("with nothing safe the scan is recorded once", async (t) => {
  const world = makeWorld(t, { issues: [{ ...ISSUE, type: "VULNERABILITY" }] });
  const { repairs, status } = await run(world, { untilMs: world.clock + 100 });
  assert.deepEqual(repairs, []);
  assert.equal(status, "time is up");
  assert.equal(ofType(world, "scan.finished").length, 1);
  assert.equal(ofType(world, "crew.stopped").length, 1);
});

const branches = (world) => ofType(world, "branch.pushed").map((r) => r.branch);

test("two runs that pick the same issue use different branches", async (t) => {
  const worlds = [makeWorld(t), makeWorld(t)];
  worlds[1].clock += 1000;
  for (const world of worlds) await run(world);
  const [first, second] = worlds.map((world) => branches(world)[0]);
  assert.match(first, /^nightwatch\/r001-[0-9a-f]{8}-[0-9a-f]{6}$/);
  assert.notEqual(first, second);
});

test("a resumed run keeps the branch that its ledger records", async (t) => {
  const world = makeWorld(t, { verdicts: ["failed", "passed"] });
  const deps = depsFor(world);
  const { append } = deps;
  let old;
  // An earlier version pushed this branch, and the crew died right after recording it.
  deps.append = (file, entry, at) => {
    if (entry.type !== "branch.pushed" || old) return append(file, entry, at);
    old = `nightwatch/${entry.repairId}`;
    world.remote.set(old, entry.commit);
    world.remote.delete(entry.branch);
    append(file, { ...entry, branch: old }, at);
    throw new CrashError("after the push");
  };
  await assert.rejects(run(world, { deps }), CrashError);
  const { repairs } = await run(world);
  assert.equal(repairs[0].outcome, "ready", repairs[0].reason);
  assert.deepEqual(branches(world), [old, old]);
  assert.deepEqual([...world.pulls.keys()], [old]);
});

const withLimits = (limits) => ({ ...CONFIG, limits: { ...CONFIG.limits, ...limits } });

/** Dependencies whose every wait is noted, with the number of picks made before it. */
function timed(world, waits) {
  const deps = depsFor(world);
  const { sleep } = deps;
  deps.sleep = (ms) => {
    waits.push({ ms, picked: ofType(world, "repair.picked").length });
    return sleep(ms);
  };
  return deps;
}

/** A count that gives each answer in turn and then repeats the last; an Error is thrown. */
function counts(...answers) {
  return () => {
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return answer;
  };
}

test("ready repairs whose pull requests are closed do not stop the crew", async (t) => {
  const world = makeWorld(t);
  const config = withLimits({ maxRepairs: 3, maxOpenPulls: 1 });
  world.issues = [ISSUE, { ...ISSUE, key: "K2" }, { ...ISSUE, key: "K3" }];
  // Every repair is ready, and its pull request is closed again before the next look.
  const deps = depsFor(world);
  deps.createGitHub = () => ({ ...fakeGitHub(world)(), findPull: async () => undefined, openPull: async ({ branch }) => ({ number: 7, url: "https://github.com/owner/name/pull/7", commit: world.remote.get(branch) }) });
  const { repairs, status } = await run(world, { config, deps });
  assert.deepEqual(repairs.map((r) => r.outcome), ["ready", "ready", "ready"]);
  assert.equal(status, "the repair limit is reached");
});

test("at the limit the crew waits, records it once and goes on when the count drops", async (t) => {
  const world = makeWorld(t, { openPulls: counts(2, 2, 2, 1) });
  const waits = [];
  const { repairs } = await run(world, { deps: timed(world, waits) });
  assert.equal(repairs[0].outcome, "ready", repairs[0].reason);
  assert.deepEqual(waits.slice(0, 3), Array(3).fill({ ms: 60_000, picked: 0 }));
  assert.deepEqual(ofType(world, "crew.waiting").map((r) => r.reason), ["waiting: 2 pull requests are open"]);
  assert.deepEqual(chainProblems(readLedger(world.file)), []);
});

test("a poll longer than a minute sets the wait at the limit", async (t) => {
  const world = makeWorld(t, { openPulls: counts(2, 0) });
  const waits = [];
  await run(world, { config: withLimits({ gatePollMs: 90_000 }), deps: timed(world, waits) });
  assert.equal(waits[0].ms, 90_000);
});

test("a rejected repair whose pull request is open counts", async (t) => {
  const world = makeWorld(t, { verdicts: ["failed", "failed"], issues: [ISSUE, { ...ISSUE, key: "K2" }] });
  world.openPulls = () => world.pulls.size;
  const { repairs, status } = await run(world, { config: withLimits({ maxRepairs: 2, maxOpenPulls: 1 }), untilMs: world.clock + 200_000 });
  assert.deepEqual(repairs.map((r) => r.outcome), ["rejected"]);
  assert.equal(status, "time is up");
});

test("without a count nothing is picked until it can be read again", async (t) => {
  const world = makeWorld(t, { openPulls: counts(new Error("GitHub: down"), new Error("GitHub: down"), undefined, 0) });
  const waits = [];
  const { repairs } = await run(world, { deps: timed(world, waits) });
  assert.equal(repairs[0].outcome, "ready", repairs[0].reason);
  assert.deepEqual(waits.slice(0, 3), Array(3).fill({ ms: CONFIG.limits.scanEveryMs, picked: 0 }));
  const reasons = ofType(world, "crew.waiting").map((r) => r.reason);
  assert.equal(reasons.length, 2);
  assert.match(reasons[0], /cannot be counted: GitHub: down/);
});

test("a fatal error from the count is not swallowed", async (t) => {
  const world = makeWorld(t, { openPulls: counts(new CrashError("fatal count")) });
  await assert.rejects(run(world), CrashError);
});

test("idle waits end at the deadline", async (t) => {
  for (const openPulls of [0, 2]) {
    const world = makeWorld(t, { openPulls, issues: [] });
    const waits = [];
    const config = withLimits({ scanEveryMs: 3_600_000 });
    const { status } = await run(world, { config, deps: timed(world, waits), untilMs: world.clock + 50 });
    assert.equal(status, "time is up");
    assert.deepEqual(waits.map((w) => w.ms), [50]);
  }
});

test("an abort ends the wait at the limit", async (t) => {
  const controller = new AbortController();
  const world = makeWorld(t, { openPulls: 2 });
  const deps = depsFor(world);
  deps.sleep = async () => controller.abort();
  const { status, repairs } = await run(world, { deps, signal: controller.signal });
  assert.equal(status, "stopped by signal");
  assert.deepEqual(repairs, []);
});

test("no scan starts when the pull requests are counted only after the deadline", async (t) => {
  const world = makeWorld(t);
  world.openPulls = () => {
    world.clock += 100;
    return 0;
  };
  const deps = depsFor(world);
  let scans = 0;
  deps.fetchIssues = async () => {
    scans += 1;
    return { source: "sonarqube-api", issues: world.issues, note: "" };
  };
  const { status, repairs } = await run(world, { deps, untilMs: world.clock + 50 });
  assert.equal(status, "time is up");
  assert.equal(scans, 0);
  assert.deepEqual(repairs, []);
});

test("a limit reached or unreadable during a repair delays its pull request", async (t) => {
  const cases = [
    { openPulls: counts(0, 2, 2, 1), ms: [60_000, 60_000], reason: /2 pull requests are open/ },
    { openPulls: counts(0, new Error("GitHub: down"), 0), ms: [CONFIG.limits.scanEveryMs], reason: /cannot be counted: GitHub: down/ },
  ];
  for (const { openPulls, ms, reason } of cases) {
    const world = makeWorld(t, { openPulls });
    const waits = [];
    const { repairs } = await run(world, { deps: timed(world, waits) });
    assert.equal(repairs[0].outcome, "ready", repairs[0].reason);
    assert.deepEqual(waits, ms.map((each) => ({ ms: each, picked: 1 })));
    assert.equal(ofType(world, "crew.waiting").length, 1);
    assert.match(ofType(world, "crew.waiting")[0].reason, reason);
    assert.equal(count(world, "openPull"), 1);
    assertSound(world, "ready");
  }
});

test("a stop while waiting to open a pull request leaves the repair for a resumed crew", async (t) => {
  for (const stop of ["time is up", "stopped by signal"]) {
    const world = makeWorld(t, { openPulls: counts(0, 2) });
    const controller = new AbortController();
    const deps = depsFor(world);
    if (stop === "stopped by signal") deps.sleep = async () => controller.abort();
    const first = await run(world, { deps, signal: controller.signal, untilMs: world.clock + 30_000 });
    assert.equal(first.status, stop);
    assert.equal(ofType(world, "repair.closed").length, 0, stop);
    assert.equal(count(world, "openPull"), 0, stop);
    world.openPulls = 0;
    const second = await run(world);
    assert.equal(second.repairs[0].outcome, "ready", second.repairs[0].reason);
    assert.equal(count(world, "openPull"), 1, stop);
    assertSound(world, "ready");
  }
});

test("a pull request that appears during the wait is adopted at the limit", async (t) => {
  const world = makeWorld(t, { openPulls: counts(0, 2) });
  const deps = depsFor(world);
  deps.sleep = async () => {
    world.pulls.set(branches(world)[0], { number: 7, url: "https://github.com/owner/name/pull/7" });
  };
  const { repairs } = await run(world, { deps });
  assert.equal(repairs[0].outcome, "ready", repairs[0].reason);
  assert.equal(count(world, "openPull"), 0);
  assertSound(world, "ready");
});

/** Dependencies whose verdicts come in turn, the last one repeating. */
function judged(world, ...statuses) {
  const deps = depsFor(world);
  const next = counts(...statuses);
  deps.createGitHub = () => ({ ...fakeGitHub(world)(), gate: async () => ({ status: next(), checkId: 1, title: "Quality Gate" }) });
  return deps;
}

/** How long after the recorded pull request the repair was closed. */
const heldAfter = (world) => Date.parse(ofType(world, "repair.closed")[0].at) - Date.parse(ofType(world, "pull.opened")[0].at);

test("a wait for a free place does not use up the time for the verdict", async (t) => {
  const world = makeWorld(t, { openPulls: counts(0, 2, 0) });
  const { repairs } = await run(world, { deps: judged(world, "pending", "passed") });
  assert.equal(repairs[0].outcome, "ready", repairs[0].reason);
  const waited = Date.parse(ofType(world, "pull.opened")[0].at) - Date.parse(ofType(world, "branch.pushed")[0].at);
  assert.ok(waited > CONFIG.limits.maxGateWaitMs);
  assert.equal(ofType(world, "gate.pending").length, 1);
  assertSound(world, "ready");
});

test("without a wait for a place the verdict has the whole limit and no more", async (t) => {
  const world = makeWorld(t, { verdicts: ["pending"] });
  const { repairs } = await run(world);
  assert.equal(repairs[0].reason, "no SonarQube verdict in time");
  assert.equal(heldAfter(world), CONFIG.limits.maxGateWaitMs);
  assertSound(world, "held");
});

test("a restart during the wait for the verdict does not extend the limit", async (t) => {
  const controller = new AbortController();
  const world = makeWorld(t, { verdicts: ["pending"], openPulls: counts(0, 2, 0) });
  const deps = depsFor(world);
  let polls = 0;
  deps.sleep = async (ms) => {
    world.clock += ms;
    if (ms === CONFIG.limits.gatePollMs && ++polls === 4) controller.abort();
  };
  const first = await run(world, { deps, signal: controller.signal });
  assert.equal(first.status, "stopped by signal");
  assert.equal(ofType(world, "repair.closed").length, 0);
  world.clock += 300;
  const { repairs } = await run(world);
  assert.equal(repairs[0].reason, "no SonarQube verdict in time");
  assert.equal(heldAfter(world), CONFIG.limits.maxGateWaitMs);
  assert.equal(ofType(world, "pull.opened").length, 1);
  assertSound(world, "held");
});

test("an abort leaves the attempt open and a restart repeats it", async (t) => {
  const controller = new AbortController();
  const world = makeWorld(t, { interrupt: true, onFix: () => controller.abort() });
  const first = await run(world, { signal: controller.signal });
  assert.equal(first.status, "stopped by signal");
  assert.equal(ofType(world, "fix.finished").length + ofType(world, "fix.failed").length, 0);
  Object.assign(world, { interrupt: false, onFix: undefined });
  const second = await run(world);
  assert.equal(second.repairs[0].outcome, "ready", second.repairs[0].reason);
  assertSound(world, "ready");
});

test("the folder of published logs is not a run ID, in any letter case", () => {
  for (const runId of ["published", "Published", "PUBLISHED"]) {
    assert.throws(() => runDirectory(runId), /reserved for published logs/, runId);
    assert.throws(() => crewDirectory(runId), /HOLD: untrusted run ID/, runId);
    assert.throws(() => ledgerFile(runId), /HOLD: untrusted run ID/, runId);
  }
  for (const runId of ["published-1", "night-published"]) {
    for (const accept of [runDirectory, crewDirectory, ledgerFile]) assert.doesNotThrow(() => accept(runId), runId);
  }
});

const workFolders = (world) => readdirSync(path.join(world.runsRoot, RUN, "repairs/work"));

/** Dependencies that note the folder of every fix, check and push. */
function watched(world, used) {
  const deps = depsFor(world);
  const { createWorkspace, runFixer } = deps;
  deps.runFixer = (request) => {
    used.push({ step: "fix", directory: request.cwd });
    return runFixer(request);
  };
  deps.createWorkspace = (options) => {
    const workspace = createWorkspace(options);
    const noting = (step) => (request) => {
      used.push({ step, directory: options.directory });
      return workspace[step](request);
    };
    return { ...workspace, runChecks: noting("runChecks"), push: noting("push") };
  };
  return deps;
}

/** The first attempt is cut off while Tirion works. */
async function interruptFirstAttempt(world, deps) {
  const controller = new AbortController();
  Object.assign(world, { interrupt: true, onFix: () => controller.abort() });
  await run(world, { deps, signal: controller.signal });
  Object.assign(world, { interrupt: false, onFix: undefined });
}

test("a late write into an abandoned folder changes neither the commit nor the checks", async (t) => {
  const world = makeWorld(t);
  const used = [];
  const deps = watched(world, used);
  await interruptFirstAttempt(world, deps);
  const abandoned = used[0].directory;
  world.onFix = () => {
    writeFileSync(headFile(abandoned), OTHER);
    writeFileSync(path.join(abandoned, "round"), "9");
  };
  const { repairs } = await run(world, { deps });
  assert.equal(repairs[0].outcome, "ready", repairs[0].reason);
  assert.deepEqual(used.map(({ step, directory }) => `${step} ${directory.slice(-6)}`), ["fix -r1-a1", "fix -r1-a2", "runChecks -r1-a2", "push -r1-a2"]);
  assert.equal(ofType(world, "fix.finished")[0].commit, sha256(`${BASE}:1`).slice(0, 40));
  assert.equal(ofType(world, "checks.finished")[0].tests, "passed");
  assert.deepEqual(workFolders(world), []);
});

test("a restart at every later step finds the folder of the attempt that finished", async (t) => {
  const clean = makeWorld(t);
  await interruptFirstAttempt(clean, depsFor(clean));
  const before = clean.points;
  await run(clean);
  for (let k = 1; k <= clean.points - before; k += 1) {
    for (const when of ["before", "after"]) {
      const label = `crash ${when} point ${k}`;
      const world = makeWorld(t);
      const used = [];
      const deps = watched(world, used);
      await interruptFirstAttempt(world, deps);
      world.crash = { k: world.points + k, when };
      await assert.rejects(run(world, { deps }), CrashError, label);
      world.crash = null;
      await run(world, { deps });
      assertSound(world, "ready");
      const [{ repairId }] = ofType(world, "repair.picked");
      const folder = `${repairId}-r1-a${ofType(world, "fix.started").at(-1).attempt}`;
      const later = used.filter(({ step }) => step !== "fix").map(({ directory }) => path.basename(directory));
      assert.ok(later.every((name) => name === folder), `${label}: ${later.join()}`);
      assert.deepEqual(workFolders(world), [], label);
    }
  }
});

test("a folder that cannot be removed does not stop the crew and is swept at the next start", async (t) => {
  const world = makeWorld(t);
  await interruptFirstAttempt(world, depsFor(world));
  world.stubborn = "-a1";
  const { repairs } = await run(world);
  assert.equal(repairs[0].outcome, "ready", repairs[0].reason);
  assert.equal(workFolders(world).length, 1);
  world.stubborn = undefined;
  await run(world);
  assert.deepEqual(workFolders(world), []);
});

async function crashEverywhere(t, verdicts) {
  const clean = makeWorld(t, { verdicts });
  await run(clean);
  for (let k = 1; k <= clean.points; k += 1) {
    for (const when of ["before", "after"]) {
      const label = `crash ${when} point ${k}`;
      const world = makeWorld(t, { verdicts, crash: { k, when } });
      await assert.rejects(run(world), CrashError, label);
      world.crash = null;
      const { repairs } = await run(world);
      assert.equal(repairs[0]?.outcome, "ready", `${label}: ${repairs[0]?.reason}`);
      assertSound(world, "ready");
      assert.equal(traceRepair(readLedger(world.file), repairs[0].repairId).complete, true, label);
    }
  }
}

test("a crash at any point of the happy path recovers", (t) => crashEverywhere(t, ["passed"]));

test("a crash at any point of the two-round path recovers", (t) => crashEverywhere(t, ["failed", "passed"]));
