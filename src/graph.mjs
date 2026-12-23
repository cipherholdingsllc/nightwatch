// Two small graphs: which files import which, and which ledger records led to a decision.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

const SOURCE = /\.[cm]?js$/;
const COMMIT = /^[0-9a-f]{40}$/;
// Text matching, not parsing: an import quoted in a comment or string also counts. That can only
// select more tests, whereas stripping comments by pattern could lose a real import.
const SPECIFIERS = [
  /\bfrom\s*["'](\.\.?\/[^"'\n]*)["']/g,
  /\bimport\s*["'](\.\.?\/[^"'\n]*)["']/g,
  /\bimport\s*\(\s*["'`](\.\.?\/[^"'`$\n]*)["'`]\s*[),]/g,
];

function compare(left, right) {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

const sortedUnique = (values) => [...new Set(values)].sort(compare);
const leavesRoot = (relative) => relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative);

function sourceFiles(root, relative) {
  return readdirSync(path.join(root, relative), { withFileTypes: true }).flatMap((entry) => {
    const child = path.posix.join(relative, entry.name);
    // A symlink is neither a directory nor a file here, so it is never followed.
    if (entry.isDirectory()) return sourceFiles(root, child);
    return entry.isFile() && SOURCE.test(entry.name) ? [child] : [];
  });
}

/** A starting directory must really be where it says: no symlink on the way and nothing outside root. */
function isPlainDirectory(root, relative) {
  const absolute = path.join(root, relative);
  if (leavesRoot(relative) || !existsSync(absolute)) return false;
  return realpathSync(absolute) === absolute && lstatSync(absolute).isDirectory();
}

function importsOf(root, file) {
  const source = readFileSync(path.join(root, file), "utf8");
  const found = SPECIFIERS.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => path.posix.join(path.posix.dirname(file), match[1])));
  return sortedUnique(found.filter((target) => !leavesRoot(target)));
}

export function importGraph(root, directories = ["src", "test"]) {
  const base = realpathSync(root);
  const starts = directories.map((directory) => path.posix.normalize(directory)).filter((directory) => isPlainDirectory(base, directory));
  const files = sortedUnique(starts.flatMap((directory) => sourceFiles(base, directory)));
  return new Map(files.map((file) => [file, importsOf(base, file)]));
}

function importersOf(graph) {
  const importers = new Map();
  for (const [file, imports] of graph) {
    for (const target of imports) importers.set(target, [...(importers.get(target) ?? []), file]);
  }
  return importers;
}

export function dependents(graph, files) {
  const importers = importersOf(graph);
  const seen = new Set(files);
  const queue = [...seen];
  // The queue grows while it is walked, which gives breadth first; "seen" ends cycles.
  for (const file of queue) {
    for (const importer of importers.get(file) ?? []) {
      if (seen.has(importer)) continue;
      seen.add(importer);
      queue.push(importer);
    }
  }
  return sortedUnique(queue);
}

function inside(root, file) {
  const relative = path.relative(root, path.resolve(root, file)).replaceAll(path.sep, "/");
  if (leavesRoot(relative)) throw new Error("HOLD: a changed file is outside the root");
  return relative;
}

/** An empty "tests" list means no test is known to reach the change, not that the change is proven. */
export function impactOf(root, files) {
  const changed = sortedUnique(files.map((file) => inside(root, file)));
  const affected = dependents(importGraph(root), changed);
  return { changed, affected, tests: affected.filter((file) => file.endsWith(".test.mjs")) };
}

// Two absent commits are not the same commit.
const sameCommit = (left, right) => typeof left === "string" && COMMIT.test(left) && left === right;
const isText = (value) => typeof value === "string" && value !== "";

function latest(records, type, before) {
  return records.slice(0, before).findLast((record) => record.type === type);
}

/** Each step is searched only before the one it led to. */
function chainOf(records) {
  const closed = latest(records, "repair.closed", records.length);
  const end = closed ? records.indexOf(closed) : 0;
  const positionOf = (record, fallback) => (record ? records.indexOf(record) : fallback);
  const gate = latest(records, "gate.observed", end);
  const gateAt = positionOf(gate, end);
  const pull = latest(records, "pull.opened", gateAt);
  const pushed = latest(records, "branch.pushed", gateAt);
  const checks = latest(records, "checks.finished", positionOf(pushed, gateAt));
  const fix = latest(records, "fix.finished", positionOf(checks, gateAt));
  const picked = latest(records, "repair.picked", positionOf(fix, gateAt));
  return { picked, fix, checks, pushed, pull, gate, closed, lastFix: latest(records, "fix.finished", end) };
}

function absent(chain) {
  const names = { picked: "repair.picked", fix: "fix.finished", checks: "checks.finished", pushed: "branch.pushed", pull: "pull.opened", gate: "gate.observed", closed: "repair.closed" };
  return Object.entries(names).filter(([key]) => !chain[key]).map(([, type]) => `no ${type} record`);
}

/** In a later round the pull request is older than the push; its own commit must still have gone to the same branch. */
function pullLinked(records, { pull, pushed }) {
  if (!pull || !pushed) return false;
  const opening = records.slice(0, records.indexOf(pull)).findLast((record) => record.type === "branch.pushed" && sameCommit(record.commit, pull.commit));
  return Number.isInteger(pull.number) && isText(opening?.branch) && opening.branch === pushed.branch;
}

function linkProblems(records, chain) {
  const { picked, fix, checks, pushed, gate, closed, lastFix } = chain;
  const found = [
    [!isText(picked?.issueDigest), "repair.picked has no issue digest"],
    [!isText(fix?.patchDigest), "fix.finished has no patch digest"],
    [!sameCommit(fix?.commit, checks?.commit), "checks.finished is not for the fixed commit"],
    [checks?.tests !== "passed" || checks?.exam !== "passed", "checks did not pass"],
    [!sameCommit(checks?.commit, pushed?.commit), "branch.pushed is not for the checked commit"],
    [!pullLinked(records, chain), "pull.opened does not lead to the pushed branch"],
    [!sameCommit(pushed?.commit, gate?.commit), "gate.observed is not for the pushed commit"],
    [!sameCommit(lastFix?.commit, gate?.commit), "gate.observed is not for the last fixed commit"],
    [closed?.outcome === "ready" && gate?.status !== "passed", "ready without a passed gate"],
  ];
  return found.filter(([bad]) => bad).map(([, problem]) => problem);
}

function repeated(records) {
  return ["repair.picked", "pull.opened", "repair.closed"]
    .filter((type) => records.filter((record) => record.type === type).length > 1)
    .map((type) => `more than one ${type} record`);
}

/** Follows the links only; whether the ledger itself is intact is for chainProblems to say. */
export function traceRepair(records, repairId) {
  const own = isText(repairId) ? records.filter((record) => record?.repairId === repairId) : [];
  const chain = chainOf(own);
  const { picked, fix, checks, pushed, pull, gate, closed } = chain;
  const missing = [...absent(chain), ...linkProblems(own, chain), ...repeated(own)];
  return { complete: missing.length === 0, path: [picked, fix, checks, pushed, pull, gate, closed].filter(Boolean), missing };
}
