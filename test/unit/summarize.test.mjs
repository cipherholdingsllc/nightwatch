import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_INPUT_BYTES, normalizeMessage, parseFrame, projectFrames, signatureOf, summarize } from "../../src/summarize.mjs";

const NODE_TAP = `TAP version 13
# Subtest: math
    # Subtest: adds
    ok 1 - adds
      ---
      duration_ms: 0.4
      type: 'test'
      ...
    # Subtest: divides
    not ok 2 - divides
      ---
      duration_ms: 1.2
      failureType: 'testCodeFailure'
      error: |-
        Expected values to be strictly equal:
        
        1 !== 2
      code: 'ERR_ASSERTION'
      name: 'AssertionError'
      stack: |-
        TestContext.<anonymous> (file:///home/x/repo/test/math.test.js:9:5)
        Test.runInAsyncScope (node:async_hooks:206:9)
      ...
    1..2
not ok 1 - math
  ---
  type: 'suite'
  failureType: 'subtestsFailed'
  error: '1 subtest failed'
  ...
# Subtest: skipped one
ok 2 - skipped one # SKIP
1..2
`;

describe("TAP", () => {
  it("counts leaf tests from node's nested reporter output", () => {
    const summary = summarize(NODE_TAP);
    assert.equal(summary.status, "ok");
    assert.deepEqual(summary.counts, { total: 3, pass: 1, fail: 1, skip: 1 });
    assert.equal(summary.groups[0].testId, "math > divides");
    assert.equal(summary.groups[0].errorType, "AssertionError");
    assert.deepEqual(summary.groups[0].frames, ["TestContext.<anonymous> test/math.test.js"]);
  });

  it("reads unusual diagnostic lines, and a very long one quickly", () => {
    const errorType = (line) =>
      summarize(`not ok 1 - t\n  ---\n  name: Before\n${line}\n  ...\n1..1\n`).groups[0].errorType;
    // "Before" means the line was not read; "Error" means it was read with an empty value.
    const cases = [
      ["  name:\tTabbed\t", "Tabbed"],
      ["  name:    Two  words  ", "Two  words"],
      ["  name:NoSpace", "NoSpace"],
      ["  name:", "Error"],
      ["  name: \t   ", "Error"],
      ["  name: outer: inner", "outer: inner"],
      ["  name: \r\u2028\u2029Leading", "Leading"],
      ["  name: \u2028", "Error"],
      ["  name: a\rb", "Before"],
      ["  name: a\u2028b", "Before"],
      ["  name: a\u2029", "Before"],
    ];
    for (const [line, expected] of cases) assert.equal(errorType(line), expected, JSON.stringify(line));

    // The "x" matters: with only whitespace before the \u2028 the line matches at once and was never slow.
    const long = `  name:${" ".repeat(50_000)}x\u2028`;
    const started = performance.now();
    assert.equal(errorType(long), "Before");
    assert.ok(performance.now() - started < 1000);
  });

  it("flags a missing or wrong plan", () => {
    assert.equal(summarize("ok 1 - a\n").status, "malformed");
    assert.equal(summarize("ok 1 - a\n1..2\n").status, "malformed");
    assert.equal(summarize("").status, "malformed");
    assert.equal(summarize("Bail out! broken\n1..0\n").status, "malformed");
  });

  it("flags an unterminated diagnostic block", () => {
    // The plan comes first: an open block swallows every line after it.
    const summary = summarize("1..1\nok 1 - a\n  ---\n  duration_ms: 1\n");
    assert.equal(summary.status, "malformed");
    assert.deepEqual(summary.problems, ["unterminated diagnostic block"]);
  });
});

describe("JUnit", () => {
  it("reads failures, errors, skips and entities", () => {
    const summary = summarize(
      `<testsuites><testsuite><testcase classname="c" name="a"/><testcase classname="c" name="b"><failure type="E" message="x &lt; 5">at f (/a/src/m.js:1:2)</failure></testcase><testcase name="d"><error/></testcase><testcase name="e"><skipped/></testcase></testsuite></testsuites>`,
    );
    assert.equal(summary.status, "ok");
    assert.deepEqual(summary.counts, { total: 4, pass: 1, fail: 2, skip: 1 });
    assert.ok(summary.groups.some((g) => g.message === "x < <n>" && g.frames[0] === "f src/m.js"));
  });

  it("flags truncated, unbalanced and unclean documents", () => {
    for (const bad of ['<testsuite><testcase name="a"/>', "<testsuite></testsuites>", "<testsuite></testsuite><", "<testsuite>\0</testsuite>", "<a/><a/>"]) {
      assert.equal(summarize(bad).status, "malformed", JSON.stringify(bad));
    }
  });

  it("does not throw on an out-of-range character reference", () => {
    assert.equal(summarize('<testsuite><testcase name="&#99999999;"/></testsuite>').status, "ok");
  });

  it("keeps the failure type and groups by it", () => {
    const summary = summarize(
      '<testsuite><testcase name="a"><failure type="ValidationError" message="bad"/></testcase><testcase name="a"><failure type="TimeoutError" message="bad"/></testcase></testsuite>',
    );
    assert.deepEqual(summary.groups.map((g) => g.errorType).sort(), ["TimeoutError", "ValidationError"]);
  });

  it("defaults a missing failure type to Error", () => {
    const summary = summarize('<testsuite><testcase name="a"><failure message="bad"/></testcase></testsuite>');
    assert.equal(summary.groups[0].errorType, "Error");
  });

  it("reads a stack from CDATA and the text around it", () => {
    const stack = "at before (/r/src/before.js:1:1)\n<![CDATA[at Box<T&U>.open (/r/src/box.js:2:2)\n]]>at after (/r/src/after.js:3:3)";
    const summary = summarize('<testsuite><testcase name="a"><failure>' + stack + "</failure></testcase></testsuite>");
    assert.equal(summary.status, "ok");
    assert.deepEqual(summary.groups[0].frames, ["before src/before.js", "Box<T&U>.open src/box.js", "after src/after.js"]);
  });
});

describe("grouping", () => {
  const base = { testId: "t", errorType: "E", message: "timed out after 12ms at 2026-01-02T03:04:05Z", stack: "at go (/x/1/src/a.js:1:1)" };

  it("collapses volatile details", () => {
    const other = { ...base, message: "timed out after 9000ms at 2027-11-30T23:59:59+05:45", stack: "at go (/y/2/src/a.js:88:9)" };
    assert.equal(signatureOf(base).signature, signatureOf(other).signature);
  });

  it("keeps different tests, types, messages and frames apart", () => {
    const variants = [base, { ...base, testId: "u" }, { ...base, errorType: "F" }, { ...base, message: "refused" }, { ...base, stack: "at go (/x/1/src/b.js:1:1)" }];
    assert.equal(new Set(variants.map((v) => signatureOf(v).signature)).size, variants.length);
  });

  it("replaces UUIDs in either case", () => {
    const lower = "deadbeef-cafe-babe-face-decafbadfeed";
    const other = "facefeed-dead-beef-abcd-cafebabedeed";
    assert.equal(normalizeMessage("user " + lower + " missing"), "user <uuid> missing");
    assert.equal(normalizeMessage("user " + lower.toUpperCase() + " missing"), "user <uuid> missing");
    assert.equal(signatureOf({ ...base, message: lower }).signature, signatureOf({ ...base, message: other }).signature);
  });

  it("drops dependency and runtime frames", () => {
    assert.deepEqual(projectFrames("at a (/r/node_modules/p/i.js:1:1)\nat b (node:fs:1:1)\nat c (/r/src/c.js:2:2)"), ["c src/c.js"]);
    assert.equal(normalizeMessage("handle 0xAF at /var/tmp/q/out.bin"), "handle <hex> at <path>/out.bin");
  });
});

describe("parseFrame", () => {
  const frame = (name, location = "a") => ({ name, location });

  it("reads unusual frame lines", () => {
    const cases = [
      ["  (src/a.js:1:2)", frame(" ", "src/a.js")],
      ["at   (src/a.js:10:20)", frame(" ", "src/a.js")],
      ["\t (src/a.js:10:20)", frame("\t", "src/a.js")],
      [" (a:1:2)", null],
      ["\t\r(a:1:2)", frame("\t")],
      [" \r (a:1:2)", frame(" ")],
      ["\r\u2028 (a:1:2)", null],
      ["\u00a0 (a:1:2)", frame("\u00a0")],
      ["at (a:1:2)", frame("at")],
      ["at  (a:1:2)", frame("at")],
      ["at \r (a:1:2)", frame("at")],
      ["at  \r (a:1:2)", frame(" ")],
      ["at at (a:1:2)", frame("at")],
      ["a:1:2", frame(undefined)],
      ["\tat\t\ta:1:2  ", frame(undefined)],
      ["at (anonymous) (a:1:2)", frame("(anonymous)")],
      ["at f [as (x)] (a:1:2)", frame("f [as (x)]")],
      ["at f (a:1:2", frame("f")],
      ["at f (a:1:2)  \r", frame("f")],
      ["at a\rb (a:1:2)", null],
      ["at f\r (a:1:2)", frame("f")],
      ["at\u00a0f\u2028(a:1:2)", frame("f")],
      ["atf (a:1:2)", frame("atf")],
      ["at f(a:1:2)", null],
      ["at f (a:1:2) x", null],
      ["at f (a:1:2) )", null],
    ];
    for (const [line, expected] of cases) assert.deepEqual(parseFrame(line), expected, JSON.stringify(line));
  });

  it("keeps a white-space name and the name \"at\" in separate groups", () => {
    const failure = (stack) => `<testcase name="t"><failure type="E" message="m">${stack}</failure></testcase>`;
    const summary = summarize(
      `<testsuite>${failure("at   (file:///w/src/h.js:1:21)")}${failure("at at (file:///w/src/h.js:1:65)")}</testsuite>`,
    );
    assert.equal(summary.groups.length, 2);
    assert.deepEqual(summary.groups.map((g) => g.frames[0]).sort(), ["  src/h.js", "at src/h.js"]);
  });

  // Returns a function that gives the next random short line; the same seed gives the same lines.
  const seededLines = (seed) => {
    const spaces = [" ", " ", " ", "\t", "\r", "\u2028", "\u2029", "\u00a0"];
    const words = ["at", "at", "(", "(", ")", "x", ":", "1", "a.js:1:2", "file:///w/b.js:3:4", "file://", ":5:6"];
    let state = seed;
    const random = (n) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * n);
    };
    const pick = (list) => list[random(list.length)];
    return () => {
      let line = "";
      for (let n = random(10); n > 0; n -= 1) line += random(2) ? pick(spaces) : pick(words);
      // Without an ending like this, few lines would be frames at all.
      if (random(2)) line += pick(["(a:1:2)", "(a:1:2", "a:1:2", "(a:1:2) "]);
      return line;
    };
  };
  // The sort of answer expected, to show that the random lines cover every sort.
  const kindOf = (expected) => {
    if (!expected) return "none";
    if (expected.name === undefined) return "unnamed";
    if (expected.name.trim() === "") return "blank";
    return expected.name === "at" ? "at" : "named";
  };

  it("matches the pattern it replaced on random short lines", () => {
    // The replaced pattern backtracks badly on long lines; it is here only as the reference.
    const reference = /^\s*(?:at\s+)?(?:(.+?)\s+\()?((?:file:\/\/)?[^\s()]+?):\d+:\d+\)?\s*$/;
    const nextLine = seededLines(20261223);
    const seen = { none: 0, unnamed: 0, blank: 0, at: 0, named: 0 };
    for (let i = 0; i < 100_000; i += 1) {
      const line = nextLine();
      const match = reference.exec(line);
      const expected = match ? { name: match[1], location: match[2] } : null;
      assert.deepEqual(parseFrame(line), expected, JSON.stringify(line));
      seen[kindOf(expected)] += 1;
    }
    for (const [kind, count] of Object.entries(seen)) assert.ok(count > 100, `${kind}: ${count}`);
  });

  it("reads lines with 50,000 spaces quickly", () => {
    const gap = " ".repeat(50_000);
    const lines = [gap, `${gap}x`, `${gap}(a:1:2)`, `at${gap}(a:1:2)`, `at f${gap}(a:1:2)`, `at f (a:1:2)${gap}x`, `x${gap}a:1:2`];
    for (const line of lines) {
      const started = performance.now();
      parseFrame(line);
      assert.ok(performance.now() - started < 1000);
    }
  });
});

it("rejects oversized input without parsing it", () => {
  assert.deepEqual(summarize("x".repeat(MAX_INPUT_BYTES + 1)).problems, ["input exceeds size limit"]);
});
