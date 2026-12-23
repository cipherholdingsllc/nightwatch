// The hash chains of a test night's journal and receipts, and the binding between the two.
import { chainProblems, chainWriter, headOf } from "./ledger.mjs";
import { journalFile, receiptsFile } from "./run-files.mjs";
import { appendLine, readLines } from "./state.mjs";

// A hash in an unmarked run means that somebody removed the mark.
const unmarkedProblems = (records) => records.flatMap((r, i) => (r?.hash === undefined ? [] : [`record ${i + 1} is chained but the run is not marked as chained`]));

/** A journal longer than the receipt says is normal; a shorter or different one is not. */
function isBound(journal, receipt) {
  const seq = receipt?.journalSeq;
  const head = receipt?.journalHead;
  if (seq === 0) return head === headOf([]);
  return Number.isInteger(seq) && typeof head === "string" && journal[seq - 1]?.hash === head;
}

const bindingProblems = (journal, receipts) => receipts.flatMap((r, i) => (isBound(journal, r) ? [] : [`record ${i + 1} does not match the journal`]));

const summary = (name, problems) => (problems.length > 0 ? [`${name} chain: ${problems[0]} (${problems.length} in all)`] : []);

/** At most one line for each file: the first problem and the count. */
export function chainSummaries(identity, journal, receipts) {
  if (identity.chained !== true) return [...summary("journal", unmarkedProblems(journal)), ...summary("receipts", unmarkedProblems(receipts))];
  return [...summary("journal", chainProblems(journal)), ...summary("receipts", [...chainProblems(receipts), ...bindingProblems(journal, receipts)])];
}

function chainedWriters([journalPath, receiptsPath], journal, receipts) {
  const entries = chainWriter(journalPath, journal);
  const proofs = chainWriter(receiptsPath, receipts);
  return {
    record: (entry) => entries.append(entry),
    receipt: (entry) => {
      const { seq, hash } = entries.position();
      return proofs.append({ ...entry, journalSeq: seq, journalHead: hash });
    },
  };
}

// An older run stays unchained, so that one run never mixes both forms.
const plainWriters = ([journalPath, receiptsPath]) => ({
  record: (entry) => appendLine(journalPath, entry),
  receipt: (entry) => appendLine(receiptsPath, entry),
});

/** For the only writer of a run: checks the chains once, drops torn lines and returns the appenders. */
export function openRecords(runDir, identity) {
  const files = [journalFile(runDir), receiptsFile(runDir)];
  const [journal, receipts] = files.map((file) => readLines(file));
  const [problem] = chainSummaries(identity, journal, receipts);
  if (problem) throw new Error(`HOLD: ${problem}`);
  // Only now may a torn line be cut: a refused resume writes nothing.
  for (const file of files) readLines(file, { repair: true });
  const writers = identity.chained === true ? chainedWriters(files, journal, receipts) : plainWriters(files);
  return { journal, receipts, ...writers };
}
