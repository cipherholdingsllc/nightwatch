import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_INPUT_BYTES, normalizeMessage, projectFrames, signatureOf, summarize } from "../../src/summarize.mjs";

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

it("rejects oversized input without parsing it", () => {
  assert.deepEqual(summarize("x".repeat(MAX_INPUT_BYTES + 1)).problems, ["input exceeds size limit"]);
});
