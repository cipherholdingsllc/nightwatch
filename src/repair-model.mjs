// The life of one repair as a pure state machine. Unknown, pending, missing or for another commit is never a pass.

/** One fix plus one retry after a failed gate. */
export const MAX_ROUNDS = 2;
/** Starts of the coding tool in one round, counting interrupted ones. */
export const MAX_FIX_ATTEMPTS = 3;

const COMMIT = /^[0-9a-f]{40}$/;
const PHASES = new Set(["new", "picked", "fixing", "fixed", "checked", "pushed", "proposed", "judged", "closed"]);
const OPEN = ["picked", "fixing", "fixed", "checked", "pushed", "proposed", "judged"];
const CHECK_RESULTS = new Set(["passed", "failed", "unknown"]);
const GATE_RESULTS = new Set(["passed", "failed", "pending", "unknown"]);
const OUTCOMES = new Set(["ready", "rejected", "held"]);

const isText = (value) => typeof value === "string" && value.trim() !== "";
const isCommit = (value) => typeof value === "string" && COMMIT.test(value);

function demand(condition, reason) {
  if (!condition) throw new Error(`ILLEGAL: ${reason}`);
}

/** Copies before freezing, so nothing the caller holds is touched. */
function frozen(state) {
  const entries = Object.entries(state).map(([key, value]) => [key, value && typeof value === "object" ? Object.freeze({ ...value }) : value]);
  return Object.freeze(Object.fromEntries(entries));
}

export function initialState() {
  return frozen({ phase: "new", repairId: null, issueDigest: null, base: null, round: 0, attempt: 0, commit: null, patchDigest: null, failure: null, checks: null, pushed: null, pull: null, gate: null, outcome: null, reason: null });
}

function checksPassed({ checks, commit }) {
  return checks?.tests === "passed" && checks.exam === "passed" && checks.commit === commit;
}

function readyEvidence(state) {
  const { commit, gate, pushed, pull } = state;
  return isCommit(commit) && checksPassed(state) && gate?.status === "passed" && gate.commit === commit && pushed?.commit === commit && pull !== null;
}

/** True when the current round has ended without success, or none has begun. */
function roundOver(state) {
  if (state.phase === "picked") return true;
  if (state.phase === "checked") return !checksPassed(state);
  return state.phase === "judged" && state.gate?.status === "failed";
}

function currentCommit(state, event) {
  demand(isCommit(event.commit) && event.commit === state.commit, `${event.type} does not name the current commit`);
}

function picked(state, { repairId, issueDigest, base }) {
  demand([repairId, issueDigest, base].every(isText), "repair.picked needs repairId, issueDigest and base");
  return { phase: "picked", repairId, issueDigest, base };
}

function restartedFix(state, { round, attempt }) {
  demand(round === state.round && attempt === state.attempt + 1 && attempt <= MAX_FIX_ATTEMPTS, "not the next allowed attempt of this round");
  return { attempt };
}

// The push and the pull request survive a new round: it updates the same pull request.
function newRound(state, { round, attempt }) {
  demand(roundOver(state), "the current round has not failed");
  demand(round === state.round + 1 && round <= MAX_ROUNDS && attempt === 1, "not the first attempt of an allowed next round");
  return { phase: "fixing", round, attempt, commit: null, patchDigest: null, failure: null, checks: null, gate: null };
}

function fixStarted(state, event) {
  return state.phase === "fixing" ? restartedFix(state, event) : newRound(state, event);
}

function fixFinished(state, { round, commit, patchDigest }) {
  demand(round === state.round, "fix.finished is for another round");
  demand(isCommit(commit) && isText(patchDigest), "fix.finished needs a commit and a patchDigest");
  return { phase: "fixed", commit, patchDigest };
}

// Back to "picked": only a new round or closing can follow.
function fixFailed(state, { round, reason }) {
  demand(round === state.round, "fix.failed is for another round");
  demand(isText(reason), "fix.failed needs a reason");
  return { phase: "picked", failure: reason };
}

function checksFinished(state, event) {
  const { commit, tests, exam } = event;
  currentCommit(state, event);
  demand(CHECK_RESULTS.has(tests) && CHECK_RESULTS.has(exam), "unrecognised check result");
  return { phase: "checked", checks: { commit, tests, exam } };
}

function branchPushed(state, event) {
  const { commit, branch } = event;
  currentCommit(state, event);
  demand(checksPassed(state), "tests and exam must both have passed");
  demand(isText(branch), "branch.pushed needs a branch");
  demand(state.pull === null || state.pushed?.branch === branch, "an open pull request is only updated from its own branch");
  return { phase: state.pull === null ? "pushed" : "proposed", pushed: { commit, branch } };
}

function pullOpened(state, event) {
  const { commit, number } = event;
  currentCommit(state, event);
  demand(state.pull === null, "a pull request is already open");
  demand(Number.isInteger(number) && number > 0, "pull.opened needs a pull request number");
  return { phase: "proposed", pull: { commit, number } };
}

function gateObserved(state, event) {
  const { commit, status } = event;
  currentCommit(state, event);
  demand(GATE_RESULTS.has(status), "unrecognised gate status");
  const decided = status === "passed" || status === "failed";
  return { phase: decided ? "judged" : "proposed", gate: { commit, status } };
}

function closed(state, { outcome, reason }) {
  demand(OUTCOMES.has(outcome), "unrecognised outcome");
  if (outcome === "ready") demand(state.phase === "judged" && readyEvidence(state), "ready needs passed checks and a passed gate for the current commit");
  else demand(isText(reason), `${outcome} needs a reason`);
  return { phase: "closed", outcome, reason: reason ?? null };
}

const TRANSITIONS = {
  "repair.picked": { from: ["new"], change: picked },
  "fix.started": { from: ["picked", "fixing", "checked", "judged"], change: fixStarted },
  "fix.finished": { from: ["fixing"], change: fixFinished },
  "fix.failed": { from: ["fixing"], change: fixFailed },
  "checks.finished": { from: ["fixed"], change: checksFinished },
  "branch.pushed": { from: ["checked"], change: branchPushed },
  "pull.opened": { from: ["pushed"], change: pullOpened },
  "gate.observed": { from: ["proposed"], change: gateObserved },
  "repair.closed": { from: OPEN, change: closed },
};

export function apply(state, event) {
  const type = event?.type;
  demand(typeof type === "string" && Object.hasOwn(TRANSITIONS, type), "unknown event type");
  const { from, change } = TRANSITIONS[type];
  demand(from.includes(state?.phase), `${type} is not allowed in phase ${state?.phase}`);
  return frozen({ ...state, ...change(state, event) });
}

function fixOrReject(state) {
  return state.round < MAX_ROUNDS ? "fix" : "close-rejected";
}

const NEXT = {
  new: () => "pick",
  picked: fixOrReject,
  fixing: (state) => (state.attempt < MAX_FIX_ATTEMPTS ? "fix" : "close-rejected"),
  fixed: () => "check",
  checked: (state) => (checksPassed(state) ? "push" : fixOrReject(state)),
  pushed: () => "propose",
  proposed: () => "observe-gate",
  judged: (state) => {
    if (readyEvidence(state)) return "close-ready";
    return state.gate?.status === "failed" ? fixOrReject(state) : "close-rejected";
  },
  closed: () => "none",
};

export function nextAction(state) {
  return Object.hasOwn(NEXT, state.phase) ? NEXT[state.phase](state) : "none";
}

export function replay(events) {
  return events.reduce((state, event) => apply(state, event), initialState());
}

// Everything below recomputes from the raw fields on purpose: it checks apply, so it must not lean on it.

const withinLimit = (value, limit) => Number.isInteger(value) && value >= 0 && value <= limit;

function broken(found) {
  return found.filter(([bad]) => bad).map(([, problem]) => problem);
}

function shapeProblems({ phase, round, attempt, outcome, reason }) {
  return broken([
    [!PHASES.has(phase), "unknown phase"],
    [!withinLimit(round, MAX_ROUNDS), "more rounds than allowed"],
    [!withinLimit(attempt, MAX_FIX_ATTEMPTS), "more fix attempts than allowed"],
    [(phase === "closed") !== (outcome !== null), "phase and outcome disagree"],
    [(outcome === "rejected" || outcome === "held") && !isText(reason), "closed without a reason"],
  ]);
}

function evidenceProblems({ commit, checks, gate, pushed, pull }) {
  const passedChecks = checks?.tests === "passed" && checks?.exam === "passed";
  return broken([
    [pull !== null && !isCommit(pushed?.commit), "pull request without a pushed commit"],
    [checks !== null && checks?.commit !== commit, "checks are for another commit"],
    [gate !== null && gate?.commit !== commit, "gate is for another commit"],
    [gate !== null && (pushed?.commit !== commit || pull === null), "gate without the current commit in a pull request"],
    [gate !== null && !passedChecks, "gate without passed checks"],
  ]);
}

function readyProblems({ outcome, commit, checks, gate, pushed, pull }) {
  if (outcome !== "ready") return [];
  return broken([
    [!isCommit(commit), "ready without a commit"],
    [checks?.commit !== commit || checks?.tests !== "passed" || checks?.exam !== "passed", "ready without matching passed checks"],
    [gate?.commit !== commit || gate?.status !== "passed", "ready without a matching passed gate"],
    [pushed?.commit !== commit || !pull, "ready without the commit in a pull request"],
  ]);
}

export function invariantProblems(state) {
  return [...shapeProblems(state), ...evidenceProblems(state), ...readyProblems(state)];
}
