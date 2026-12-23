// Ledger files in a temporary directory only.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { appendRecord, chainProblems, headOf, readLedger } from "../../src/ledger.mjs";
import { sha256 } from "../../src/summarize.mjs";

const temporary = mkdtempSync(path.join(os.tmpdir(), "nightwatch-ledger-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
let counter = 0;

function ledger(count = 4) {
  counter += 1;
  const file = path.join(temporary, `ledger-${counter}.jsonl`);
  for (let index = 0; index < count; index += 1) appendRecord(file, { type: "note", index });
  return file;
}

const linesOf = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean);
const rewrite = (file, lines) => writeFileSync(file, lines.map((line) => `${line}\n`).join(""));

/** A record that is consistent by itself, as a forger would make it. */
function forged(previous) {
  const body = { seq: previous.seq + 1, at: previous.at, prev: previous.hash, type: "note", index: 99 };
  return JSON.stringify({ ...body, hash: sha256(JSON.stringify(body)) });
}

const damage = {
  "an edit": (lines) => lines.with(1, lines[1].replace('"index":1', '"index":7')),
  "a removal in the middle": (lines) => lines.toSpliced(1, 1),
  "a swap": (lines) => lines.with(1, lines[2]).with(2, lines[1]),
  "an insertion": (lines) => lines.toSpliced(2, 0, forged(JSON.parse(lines[1]))),
};

describe("ledger", () => {
  it("appends a chain", () => {
    const file = path.join(temporary, "chain.jsonl");
    const now = new Date("2026-01-02T03:04:05.000Z");
    const first = appendRecord(file, { type: "note" }, now);
    const second = appendRecord(file, { type: "note" }, now);
    assert.deepEqual(Object.keys(first), ["seq", "at", "prev", "type", "hash"]);
    assert.equal(first.seq, 1);
    assert.equal(first.at, now.toISOString());
    assert.equal(first.prev, "0".repeat(64));
    assert.equal(second.prev, first.hash);
    assert.deepEqual(readLedger(file), [first, second]);
    assert.deepEqual(chainProblems(readLedger(file)), []);
    assert.equal(headOf(readLedger(file)), second.hash);
    assert.equal(headOf([]), "0".repeat(64));
  });

  for (const [name, change] of Object.entries(damage)) {
    it(`detects ${name} and refuses to append`, () => {
      const file = ledger();
      rewrite(file, change(linesOf(file)));
      const before = readFileSync(file, "utf8");
      assert.notDeepEqual(chainProblems(readLedger(file)), []);
      assert.throws(() => appendRecord(file, { type: "note" }), /^Error: HOLD:/);
      assert.equal(readFileSync(file, "utf8"), before);
    });
  }

  it("sees a cut tail only against a head kept elsewhere", () => {
    const file = ledger();
    const published = headOf(readLedger(file));
    rewrite(file, linesOf(file).slice(0, -1));
    assert.deepEqual(chainProblems(readLedger(file)), []);
    assert.notEqual(headOf(readLedger(file)), published);
  });

  it("repairs a torn last line", () => {
    const file = ledger(2);
    const intact = readFileSync(file, "utf8");
    appendFileSync(file, '{"seq":3,"at"');
    assert.equal(readLedger(file).length, 2);
    assert.equal(readLedger(file, { repair: true }).length, 2);
    assert.equal(readFileSync(file, "utf8"), intact);
    appendFileSync(file, '{"seq":3,"at"');
    assert.equal(appendRecord(file, { type: "note" }).seq, 3);
    assert.deepEqual(chainProblems(readLedger(file)), []);
  });

  it("holds on damage that is not a torn tail", () => {
    const file = ledger(3);
    rewrite(file, linesOf(file).with(1, "{broken"));
    assert.throws(() => readLedger(file, { repair: true }), /HOLD/);
    assert.throws(() => appendRecord(file, { type: "note" }), /HOLD/);
  });

  it("refuses reserved keys", () => {
    const file = ledger(1);
    for (const key of ["seq", "at", "prev", "hash"]) {
      assert.throws(() => appendRecord(file, { type: "note", [key]: 1 }), /HOLD/);
    }
    assert.equal(readLedger(file).length, 1);
  });
});
