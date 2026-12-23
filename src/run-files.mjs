// Where a run keeps its records. Apart from the scheduler, so that readers of a run need not import it.
import { readFileSync } from "node:fs";
import path from "node:path";
import { root } from "./state.mjs";

export const runDirectory = (runId) => {
  if (!/^[A-Za-z0-9][\w-]{0,63}$/.test(runId)) throw new Error("run ID must be 1-64 letters, digits, '-' or '_'");
  return path.join(root, "runs", runId);
};

export const loadIdentity = (runDir) => JSON.parse(readFileSync(path.join(runDir, "identity.json"), "utf8"));
export const journalFile = (runDir) => path.join(runDir, "state/journal.jsonl");
export const receiptsFile = (runDir) => path.join(runDir, "state/receipts.jsonl");
export const eventsFile = (runDir) => path.join(runDir, "state/events.jsonl");
export const ledgerPath = (runDir) => path.join(runDir, "repairs/ledger.jsonl");

/** Monotonic time observed across all segments of a run. */
export function observedMs(receipts) {
  const segments = new Map();
  for (const r of receipts) segments.set(r.segment, Math.max(segments.get(r.segment) ?? 0, r.elapsedMs ?? 0));
  return [...segments.values()].reduce((a, b) => a + b, 0);
}
