// The state machine alone: named paths, then every state reachable from a finite event alphabet.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { apply, initialState, invariantProblems, MAX_FIX_ATTEMPTS, MAX_ROUNDS, nextAction, replay } from "../../src/repair-model.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const ACTIONS = new Set(["pick", "fix", "check", "push", "propose", "observe-gate", "close-ready", "close-rejected", "none"]);
const BRANCH = "nightwatch/issue-1";

const event = (type, fields) => ({ type, ...fields });
const pick = event("repair.picked", { repairId: "r1", issueDigest: "issue", base: "base" });
const start = (round, attempt = 1) => event("fix.started", { round, attempt });
const finish = (round, commit) => event("fix.finished", { round, commit, patchDigest: "patch" });
const fail = (round) => event("fix.failed", { round, reason: "refused" });
const check = (commit, tests = "passed", exam = "passed") => event("checks.finished", { commit, tests, exam });
const push = (commit) => event("branch.pushed", { commit, branch: BRANCH });
const open = (commit) => event("pull.opened", { commit, number: 7 });
const gate = (commit, status) => event("gate.observed", { commit, status });
const close = (outcome, reason = "because") => event("repair.closed", { outcome, reason });

const toProposed = [pick, start(1), finish(1, A), check(A), push(A), open(A)];

function alphabet() {
  const commits = [A, B];
  const rounds = [1, 2, 3];
  const results = ["passed", "failed", "unknown"];
  const statuses = ["passed", "failed", "pending", "unknown"];
  const starts = rounds.flatMap((round) => [1, 2, 3, 4].map((attempt) => start(round, attempt)));
  const finishes = rounds.flatMap((round) => [fail(round), ...commits.map((commit) => finish(round, commit))]);
  const checks = commits.flatMap((commit) => results.flatMap((tests) => results.map((exam) => check(commit, tests, exam))));
  const outside = commits.flatMap((commit) => [push(commit), open(commit), ...statuses.map((status) => gate(commit, status))]);
  const closes = ["ready", "rejected", "held"].flatMap((outcome) => [close(outcome), close(outcome, "")]);
  return [pick, ...starts, ...finishes, ...checks, ...outside, ...closes];
}

function attempt(state, next) {
  try {
    return apply(state, next);
  } catch (error) {
    assert.match(error.message, /^ILLEGAL:/);
    return null;
  }
}

function reachable(events) {
  const seen = new Map([[JSON.stringify(initialState()), initialState()]]);
  // A Map visits entries added during iteration, which makes this breadth first.
  for (const state of seen.values()) {
    for (const next of events) {
      const after = attempt(state, next);
      if (after) seen.set(JSON.stringify(after), after);
    }
  }
  return [...seen.values()];
}

/** What a world where everything succeeds would report for each action. */
const WORLD = {
  pick: () => [pick],
  fix: (state) => {
    const round = state.phase === "fixing" ? state.round : state.round + 1;
    const tries = state.phase === "fixing" ? state.attempt + 1 : 1;
    return [start(round, tries), finish(round, round === 1 ? A : B)];
  },
  check: (state) => [check(state.commit)],
  push: (state) => [push(state.commit)],
  propose: (state) => [open(state.commit)],
  "observe-gate": (state) => [gate(state.commit, "passed")],
  "close-ready": () => [close("ready")],
  "close-rejected": () => [close("rejected")],
};

function drive(from) {
  let state = from;
  for (let step = 0; step < 10 && state.phase !== "closed"; step += 1) {
    state = WORLD[nextAction(state)](state).reduce((current, next) => apply(current, next), state);
  }
  return state;
}

describe("repair model", () => {
  it("follows the happy path to ready", () => {
    const state = replay([...toProposed, gate(A, "passed"), close("ready")]);
    assert.equal(state.phase, "closed");
    assert.equal(state.outcome, "ready");
    assert.equal(nextAction(state), "none");
    assert.ok(Object.isFrozen(state) && Object.isFrozen(state.gate));
  });

  it("retries after a failed gate and reaches ready with one pull request", () => {
    const failed = replay([...toProposed, gate(A, "failed")]);
    assert.equal(nextAction(failed), "fix");
    const pushed = [start(2), finish(2, B), check(B), push(B)].reduce((state, next) => apply(state, next), failed);
    assert.equal(pushed.phase, "proposed");
    assert.throws(() => apply(pushed, open(B)), /^Error: ILLEGAL:/);
    assert.throws(() => apply(pushed, gate(A, "passed")), /^Error: ILLEGAL:/);
    const done = apply(apply(pushed, gate(B, "passed")), close("ready"));
    assert.equal(done.outcome, "ready");
    assert.equal(done.pull.number, 7);
  });

  it("never treats a pending or unknown gate as a pass", () => {
    for (const status of ["pending", "unknown"]) {
      const state = replay([...toProposed, gate(A, status)]);
      assert.equal(state.phase, "proposed");
      assert.equal(nextAction(state), "observe-gate");
      assert.throws(() => apply(state, close("ready")), /ILLEGAL/);
    }
  });

  it("limits attempts and rounds, and does not mutate its input", () => {
    const interrupted = replay([pick, start(1), start(1, 2), start(1, MAX_FIX_ATTEMPTS)]);
    const copy = JSON.stringify(interrupted);
    assert.equal(nextAction(interrupted), "close-rejected");
    assert.throws(() => apply(interrupted, start(1, MAX_FIX_ATTEMPTS + 1)), /ILLEGAL/);
    assert.equal(JSON.stringify(interrupted), copy);
    const spent = replay([pick, start(1), fail(1), start(MAX_ROUNDS), fail(MAX_ROUNDS)]);
    assert.equal(nextAction(spent), "close-rejected");
    assert.throws(() => apply(spent, start(MAX_ROUNDS + 1)), /ILLEGAL/);
    assert.throws(() => apply(initialState(), { type: "toString" }), /ILLEGAL/);
  });

  it("reports invariants broken by a hand-made state", () => {
    const good = replay([...toProposed, gate(A, "passed"), close("ready")]);
    for (const change of [{ gate: { commit: B, status: "passed" } }, { pushed: null }, { round: MAX_ROUNDS + 1 }, { attempt: MAX_FIX_ATTEMPTS + 1 }]) {
      assert.notDeepEqual(invariantProblems({ ...good, ...change }), []);
    }
  });

  it("holds its invariants in every reachable state", (t) => {
    const events = alphabet();
    const states = reachable(events);
    for (const state of states) {
      assert.deepEqual(invariantProblems(state), [], JSON.stringify(state));
      assert.ok(ACTIONS.has(nextAction(state)));
      if (state.outcome === "ready") {
        assert.deepEqual([state.checks.commit, state.gate.commit, state.pushed.commit], [state.commit, state.commit, state.commit]);
        assert.deepEqual([state.checks.tests, state.checks.exam, state.gate.status], ["passed", "passed", "passed"]);
      }
      if (state.phase === "closed") assert.ok(events.every((next) => attempt(state, next) === null));
      assert.equal(drive(state).phase, "closed", JSON.stringify(state));
    }
    assert.ok(states.some((state) => state.outcome === "ready" && state.round === MAX_ROUNDS));
    assert.ok(states.length > 50);
    t.diagnostic(`visited ${states.length} states`);
  });
});
