// Copies what an outside reader needs from one run, and refuses anything that would give away this machine.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chainProblems, headOf, readLedger } from "./ledger.mjs";
import { writeNightLog } from "./nightlog.mjs";
import { hasCredential, redact } from "./process.mjs";
import { eventsFile, journalFile, ledgerPath, loadIdentity, receiptsFile, runDirectory } from "./run-files.mjs";
import { readLines, root } from "./state.mjs";
import { sha256 } from "./summarize.mjs";

// "src/home/x" is relative and allowed; a path right after an escaped line break in JSON is not.
const ABSOLUTE_PATH = /(?:(?<![\w.~-])|(?<=\\[nrt]))\/(?:Users|home|private|var)\//;
// Every repetition is bounded, so a long line cannot make the search slow.
const EMAIL = /[\w+-]@[\w-]{1,63}\.[\w.-]{0,190}[A-Za-z]{2}/;
// What ends a run: of a test night, and of a repair crew alone in its own folder.
const NIGHT_END = "final stop receipt";
const CREW_END = "final crew.stopped record";

const PROBLEMS = [
  ["a credential", (text) => hasCredential(text)],
  ["the home directory", (text, home) => home.length > 1 && text.includes(home)],
  ["an absolute path", (text) => ABSOLUTE_PATH.test(text)],
  ["an e-mail address", (text) => EMAIL.test(text)],
];

// An allow-list: the store key, checkpoints, job files, sessions and clones are never named here.
function sources(runDir, crewOnly) {
  const ledger = ledgerPath(runDir);
  if (crewOnly) return [["night.log", path.join(runDir, "night.log")], ["repairs-ledger.jsonl", ledger]];
  return [
    ["night.log", path.join(runDir, "night.log")],
    ["report.md", path.join(runDir, "public/report.md")],
    ["journal.jsonl", journalFile(runDir)],
    ["receipts.jsonl", receiptsFile(runDir)],
    ["events.jsonl", eventsFile(runDir)],
    ...(existsSync(ledger) ? [["repairs-ledger.jsonl", ledger]] : []),
  ];
}

// A crash while appending leaves a half last line, also in a finished run. Only --partial leaves it out.
function wholeLines(name, text, partial) {
  const length = name.endsWith(".jsonl") ? text.lastIndexOf("\n") + 1 : text.length;
  if (length === text.length) return { name, text };
  if (!partial) throw new Error(`REFUSED: ${name} ends in a half-written line; --partial leaves the line out`);
  return { name, text: text.slice(0, length), cut: true };
}

const readPresent = (listed, partial) =>
  listed.filter(([, file]) => existsSync(file)).map(([name, file]) => wholeLines(name, readFileSync(file, "utf8"), partial));

/** A stopped run must be complete; an unfinished one gives what it has. */
function collect(listed, stopped, partial) {
  const missing = listed.find(([, file]) => !existsSync(file));
  if (stopped && missing) throw new Error(`REFUSED: ${missing[0]} is missing`);
  return readPresent(listed, partial);
}

/** The first line of an incomplete log; it names the files that were cut, never what was cut off. */
function partialLine(files, stopped, end) {
  const cut = files.filter((file) => file.cut).map((file) => file.name);
  const reasons = [
    ...(stopped ? [] : [`this run has no ${end}`]),
    ...(cut.length > 0 ? [`a half-written last line was left out of ${cut.join(", ")}`] : []),
  ];
  return reasons.length > 0 ? `PARTIAL: ${reasons.join("; ")}\n` : "";
}

const CHAINED = new Set(["journal.jsonl", "receipts.jsonl"]);
const CREW_CHAINED = new Set(["repairs-ledger.jsonl"]);

// Taken from the copied text, so that the heads always belong to the published logs.
function headsFile(files, chained) {
  const rows = files
    .filter(({ name }) => chained.has(name))
    .map(({ name, text }) => {
      const last = text.split("\n").slice(0, -1).findLast(Boolean);
      return `${headOf(last ? [JSON.parse(last)] : [])}  ${name}\n`;
    });
  return { name: "HEADS", text: rows.join("") };
}

// The message names the file and the kind of problem, never the text that was found.
function scan({ name, text }, home) {
  const found = PROBLEMS.find(([, has]) => has(text, home));
  if (found) throw new Error(`REFUSED: ${name} contains ${found[0]}`);
}

function write(target, files) {
  const sums = files.map(({ name, text }) => `${sha256(text)}  ${name}\n`).join("");
  mkdirSync(path.dirname(target), { recursive: true });
  mkdirSync(target); // fails if it appeared in the meantime
  for (const { name, text } of [...files, { name: "SHA256SUMS", text: sums }]) {
    writeFileSync(path.join(target, name), text, { flag: "wx" });
  }
}

/** The records of a repair crew that ran alone. A damaged ledger is refused without quoting it. */
function crewLedger(runDir) {
  let records;
  try {
    records = readLedger(ledgerPath(runDir));
  } catch {
    throw new Error("REFUSED: the repair ledger is corrupt");
  }
  if (chainProblems(records).length > 0) throw new Error("REFUSED: the repair ledger chain is broken");
  return records;
}

/** A test night has an identity. A crew alone has a ledger and no state/; anything else is no run. */
function isCrewOnly(runDir) {
  if (existsSync(path.join(runDir, "identity.json"))) return false;
  if (existsSync(path.join(runDir, "state")) || !existsSync(ledgerPath(runDir))) throw new Error("REFUSED: no such run");
  return true;
}

/** Returns the names of the published files. */
export function publishRun({ runDir, target, partial = false, home = os.homedir() }) {
  const crewOnly = isCrewOnly(runDir);
  if (existsSync(target)) throw new Error("REFUSED: the published folder already exists");
  const stopped = crewOnly ? crewLedger(runDir).at(-1)?.type === "crew.stopped" : readLines(receiptsFile(runDir)).at(-1)?.type === "stop";
  const end = crewOnly ? CREW_END : NIGHT_END;
  const listed = sources(runDir, crewOnly);
  // A half line is reported first, and before anything is written into the run.
  if (!partial) readPresent(listed, partial);
  if (!stopped && !partial) throw new Error(`REFUSED: the run has no ${end}; add --partial to publish it anyway`);
  writeNightLog(runDir);
  const collected = collect(listed, stopped, partial);
  const mark = (file) => (file.name === "night.log" ? { ...file, text: `${partialLine(collected, stopped, end)}${file.text}` } : file);
  const files = collected.map(mark);
  for (const file of files) scan(file, home);
  const chained = crewOnly ? CREW_CHAINED : loadIdentity(runDir).chained === true && CHAINED;
  const all = chained ? [...files, headsFile(files, chained)] : files;
  write(target, all);
  return [...all.map((file) => file.name), "SHA256SUMS"];
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { partial: { type: "boolean" } } });
  if (positionals.length !== 1) throw new Error("usage: node src/publish.mjs <run-id> [--partial]");
  const [runId] = positionals;
  const runDir = runDirectory(runId);
  // Named after the checked folder, so that the raw argument never reaches the file system.
  const target = path.join(root, "runs/published", path.basename(runDir));
  const names = publishRun({ runDir, target, partial: values.partial });
  console.log(`published ${names.length} files to ${path.relative(root, target)}`);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(redact(error.message, { root }));
    process.exitCode = 2;
  }
}
