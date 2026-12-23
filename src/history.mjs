// The only journal and Omega event orders the writer can leave behind, crashes included.
import { MAX_SCOUT_ATTEMPTS } from "./agents.mjs";

export const completedList = (entry) => (Array.isArray(entry.completed) ? entry.completed.join() : "?");

// One letter per record, so that a whole job history can be matched against the only orders a run writes.
export function journalLetter(e) {
  if (e.type === "child") return Number.isInteger(e.pid) && e.pid > 0 ? "C" : "?";
  if (e.type === "checkpoint") return { "after_superstep:scout": "1", "after_superstep:scout,triage": "2", "finished:scout,triage": "3" }[`${e.phase}:${completedList(e)}`] ?? "?";
  return { "job.start": "J", "scout.intent": "I", "scout.retry": "R", "scout.done": "D", "triage.intent": "T", "triage.done": "E", "job.done": "Z" }[e.type] ?? "?";
}

export function eventLetter(e) {
  if (e.type === "handoff") return "h";
  if (e.type === "adopted") return { scout: "a", triage: "b" }[e.agent] ?? "?";
  if (e.type === "resume-from-checkpoint") return { scout: "r", "scout,triage": "q" }[completedList(e)] ?? "?";
  if (e.type !== "omega") return "?";
  const step = e.kind?.startsWith?.("workflow.step.") ? `:${e.nodeId}` : "";
  return {
    "workflow.started": "W",
    "workflow.superstep.started": "S",
    "workflow.step.started:scout": "s",
    "workflow.step.finished:scout": "f",
    "workflow.step.started:triage": "t",
    "workflow.step.finished:triage": "g",
    "workflow.checkpointed": "c",
    "workflow.finished": "F",
  }[`${e.kind}${step}`] ?? "?";
}

// Interrupted Scout attempts (their child record may be lost), then the final one with its child.
export const JOURNAL_ORDER = /^J(?:IC?R)*ICD1(?:TC*)+E23Z$/;

// One pass is one start of the workflow. The three kinds of pass share their tails; "done" is complete.
const NEXT = {
  start: { W: "begun", r: "fromScout", q: "fromTriage" },
  begun: { S: "first" },
  first: { s: "scouting" },
  scouting: { a: "adoptedScout", f: "scouted" },
  adoptedScout: { f: "scouted" },
  scouted: { c: "afterScout" },
  fromScout: { W: "afterScout" },
  afterScout: { S: "second" },
  second: { t: "triaging" },
  triaging: { h: "handed", b: "handed" },
  handed: { g: "triaged" },
  triaged: { c: "afterTriage" },
  fromTriage: { W: "afterTriage" },
  afterTriage: { c: "finishing" },
  finishing: { F: "done" },
};

/** A resume letter always opens a pass; so does a workflow start that does not follow one. */
export function splitPasses(letters) {
  const passes = [];
  for (const letter of letters) {
    const previous = passes.at(-1)?.at(-1);
    const opens = letter === "r" || letter === "q" || (letter === "W" && previous !== "r" && previous !== "q");
    if (opens || passes.length === 0) passes.push(letter);
    else passes[passes.length - 1] += letter;
  }
  return passes;
}

/** True when a fresh pass got no further than announcing its first checkpoint, so none can be stored. */
function unsaved(pass) {
  const at = pass.indexOf("c");
  return pass.startsWith("W") && (at === -1 || at === pass.length - 1);
}

// Which kind of pass may follow the earlier ones: it depends on what could already be checkpointed.
const MAY_OPEN = {
  W: (earlier) => earlier.every(unsaved),
  // "gcc" shows that the second superstep was stored; only the last kind of pass can follow that.
  r: (earlier, seen) => seen.has("f") && earlier.every((pass) => !pass.startsWith("q") && !pass.includes("gcc")),
  q: (_earlier, seen) => seen.has("g"),
};

// Letters that depend on whether earlier passes finished an agent's work: it is adopted, never repeated.
const MAY_APPEAR = {
  a: (seen) => seen.has("s"),
  f: (seen, soFar) => soFar.includes("a") || !(seen.has("f") || seen.has("a")),
  b: (seen) => seen.has("h"),
  h: (seen) => !(seen.has("g") || seen.has("b")),
};

/** The state a pass ends in, or undefined when the writer cannot produce it. */
function walkPass(pass, seen) {
  let state = "start";
  for (let i = 0; i < pass.length && state; i += 1) {
    const letter = pass[i];
    const allowed = MAY_APPEAR[letter]?.(seen, pass.slice(0, i)) ?? true;
    state = allowed ? NEXT[state]?.[letter] : undefined;
  }
  return state;
}

/** Every pass is a legal prefix in a legal place, and the last one is complete. */
export function legalHistory(letters) {
  const passes = splitPasses(letters);
  const seen = new Set();
  let state;
  for (const [i, pass] of passes.entries()) {
    state = MAY_OPEN[pass[0]]?.(passes.slice(0, i), seen) ? walkPass(pass, seen) : undefined;
    if (!state) return false;
    for (const letter of pass) seen.add(letter);
  }
  return state === "done";
}

/** Every repeat of the Scout task must be recorded, numbered, bounded and visible in the events. */
export function historyProblem({ entries, own, of }) {
  const retries = of("scout.retry");
  const numbered = retries.every((e, i) => e.attempt === i + 2 && e.reason === "interrupted");
  if (!numbered || retries.length >= MAX_SCOUT_ATTEMPTS || !JOURNAL_ORDER.test(entries.map(journalLetter).join(""))) return "journal history is incomplete, duplicated or out of order";
  const letters = own.map(eventLetter).join("");
  const interrupted = letters.split("s").length - 2;
  if (interrupted < retries.length || !legalHistory(letters)) return "Omega event history is incomplete, duplicated or out of order";
  return undefined;
}
