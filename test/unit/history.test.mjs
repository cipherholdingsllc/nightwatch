// The journal and event grammars, on letters only.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { eventLetter, JOURNAL_ORDER, legalHistory } from "../../src/history.mjs";

// Spaces separate passes for reading only. The last group is the last pass.
const ACCEPTED = [
  "WSsfcSthgccF",
  "WSsfc WSsafcSthgccF",
  "WSsf WSsafcSthgccF",
  "WSs WSsfcSthgccF",
  "WSsfc rWSthgccF",
  "WSsfcSt rWSthgccF",
  "WSsfcSth rWSthgccF",
  "WSsfcSthg rWStbgccF",
  "WSsfcSthgc rWStbgccF",
  "WSsfcSthgc qWcF",
  "WSsfcSthgcc qWcF",
  "WSsfcSthgccF qWcF",
  "WSsfcSthgccF qW qWcF",
  "WSsfc r rWSthgccF",
];

const REFUSED = [
  ["WSsafcSthgccF", "adopted without an earlier pass"],
  ["WSsfcStbgccF", "triage adopted without an earlier handoff"],
  ["rWSthgccF", "resume without a first pass"],
  ["WSsfcSthgccF rWSthgccF", "work repeated after a complete pass"],
  ["WSsfcSthgccF WSsafcSthgccF", "work repeated after a complete pass"],
  ["WSsfcSthgc", "last pass is not complete"],
  ["qWcF", "resume without a first pass"],
  ["", "no events"],
];

const join = (history) => history.replaceAll(" ", "");

function swapped(pass, i, j) {
  const letters = [...pass];
  [letters[i], letters[j]] = [letters[j], letters[i]];
  return letters.join("");
}

/**
 * Damaged forms of a last pass. A pass cut after its opening letter is something the writer does leave
 * behind (see "WSsfc r rWSthgccF"), so that letter is not doubled, nor removed when the pass before it
 * is just that letter: both results are legal histories.
 */
function mutations(head, pass) {
  const found = new Set();
  for (let i = 0; i < pass.length; i += 1) {
    if (i > 0 || !head.endsWith(pass[0])) found.add(pass.slice(0, i) + pass.slice(i + 1));
    if (i > 0) found.add(pass.slice(0, i) + pass[i] + pass.slice(i));
    for (let j = i + 1; j < pass.length; j += 1) found.add(swapped(pass, i, j));
  }
  found.delete(pass);
  return [...found];
}

describe("event grammar", () => {
  for (const history of ACCEPTED) {
    it(`accepts ${history}`, () => assert.ok(legalHistory(join(history))));

    it(`refuses every damaged last pass of ${history}`, () => {
      const passes = history.split(" ");
      const head = passes.slice(0, -1).join("");
      const wrong = mutations(head, passes.at(-1)).filter((last) => legalHistory(head + last));
      assert.deepEqual(wrong, []);
    });
  }

  for (const [history, why] of REFUSED) {
    it(`refuses ${history || "an empty history"}: ${why}`, () => assert.ok(!legalHistory(join(history))));
  }

  it("gives adoption and resume a letter for each agent and checkpoint", () => {
    const events = [
      { type: "adopted", agent: "scout" },
      { type: "adopted", agent: "triage" },
      { type: "resume-from-checkpoint", completed: ["scout"] },
      { type: "resume-from-checkpoint", completed: ["scout", "triage"] },
      { type: "adopted", agent: "other" },
    ];
    assert.equal(events.map(eventLetter).join(""), "abrq?");
  });
});

describe("journal grammar", () => {
  for (const history of ["JICD1TE23Z", "JICD1TCCTCE23Z", "JIRICD1TE23Z", "JICRIRICD1TE23Z"]) {
    it(`accepts ${history}`, () => assert.match(history, JOURNAL_ORDER));
  }

  for (const history of ["JICD1E23Z", "JID1TE23Z", "JICDTE23Z", "JICD1TE3Z", "JICD1TE233Z", "JICD1TEE23Z", "JICD1TETE23Z", "JICD1TE23"]) {
    it(`refuses ${history}`, () => assert.doesNotMatch(history, JOURNAL_ORDER));
  }
});
