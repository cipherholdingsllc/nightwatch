// Append-only, hash-chained records: the repair ledger, and the journal and receipts of a test night.
//
// What the chain can and cannot show: it detects edits, removals in the middle, swaps and insertions.
// Cutting off the tail leaves a shorter, still valid chain. That is detectable only against a head
// published elsewhere, so the head is also written in the pull request. The hashes are not signatures:
// someone who can rewrite the whole file can forge a consistent chain, which again only the published
// head exposes.
//
// There is no lock here. The caller must be the only writer (see acquireLock in state.mjs).
import { closeSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { appendText, readLines } from "./state.mjs";
import { sha256 } from "./summarize.mjs";

const GENESIS = "0".repeat(64);
const RESERVED = ["seq", "at", "prev", "hash"];

export function readLedger(file, { repair = false } = {}) {
  return readLines(file, { repair });
}

export function headOf(records) {
  return records.at(-1)?.hash ?? GENESIS;
}

function recordProblems(record, index, records) {
  const position = index + 1;
  if (record === null || typeof record !== "object" || Array.isArray(record)) return [`record ${position} is not an object`];
  const { hash, ...body } = record;
  const previous = index === 0 ? GENESIS : records[index - 1]?.hash;
  const found = [
    [record.seq !== position, `record ${position} has a wrong seq`],
    [record.prev !== previous, `record ${position} has a broken prev link`],
    [hash !== sha256(JSON.stringify(body)), `record ${position} has a wrong hash`],
  ];
  return found.filter(([bad]) => bad).map(([, problem]) => problem);
}

export function chainProblems(records) {
  return records.flatMap((record, index) => recordProblems(record, index, records));
}

// Same guarantee as appendLine in state.mjs, which cannot be used because it puts "at" first.
function appendSynced(file, contents) {
  const fd = openSync(file, "a", 0o600);
  try {
    writeFileSync(fd, contents);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function checkEntry(entry) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw new Error("HOLD: a ledger entry must be an object");
  const reserved = RESERVED.filter((key) => Object.hasOwn(entry, key));
  if (reserved.length > 0) throw new Error(`HOLD: a ledger entry may not contain ${reserved.join(", ")}`);
}

function seal(entry, seq, prev, now) {
  const body = { seq, at: now.toISOString(), prev, ...entry };
  // Hash what will be read back, not the in-memory values.
  const stored = JSON.parse(JSON.stringify(body));
  return { ...stored, hash: sha256(JSON.stringify(stored)) };
}

/**
 * Appends without reading the file again, for a writer that holds the lock for a long time. `records` must be
 * the file's whole content, already checked with chainProblems and free of a torn line.
 */
export function chainWriter(file, records) {
  let seq = records.length;
  let hash = headOf(records);
  return {
    append(entry, now = new Date()) {
      checkEntry(entry);
      const record = seal(entry, seq + 1, hash, now);
      appendText(file, `${JSON.stringify(record)}\n`);
      ({ seq, hash } = record);
      return record;
    },
    position: () => ({ seq, hash }),
  };
}

export function appendRecord(file, entry, now = new Date()) {
  checkEntry(entry);
  const problems = chainProblems(readLedger(file));
  if (problems.length > 0) throw new Error(`HOLD: ledger chain is broken: ${problems.join("; ")}`);
  // A torn line was never acknowledged. It must go first, or the new record would be glued onto it.
  const records = readLedger(file, { repair: true });
  const record = seal(entry, records.length + 1, headOf(records), now);
  appendSynced(file, `${JSON.stringify(record)}\n`);
  return record;
}
