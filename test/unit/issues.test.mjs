import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchIssues, fetchSonarJson, parseAnnotations, parseIssues, pickSafe } from "../../src/issues.mjs";

const raw = (key, extra = {}) => ({ key, rule: "javascript:S1", type: "CODE_SMELL", severity: "MINOR", component: "org_repo:src/a.mjs", line: 3, message: "tidy", effort: "5min", creationDate: "2026-01-01T00:00:00+0000", ...extra });
const editable = ["src/"];
const annotation = { path: "src/a.mjs", start_line: 2, annotation_level: "warning", message: "tidy", title: "" };

describe("parsing", () => {
  it("cleans text, strips the project and drops malformed entries", () => {
    const issues = parseIssues({ issues: [raw("k", { message: `a\u0000b\u001b${"c".repeat(400)}` }), null, raw("", {}), raw("x", { component: "org_repo" }), raw("y", { line: -1 })] });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].file, "src/a.mjs");
    assert.equal(issues[0].message.length, 300);
    assert.ok(issues[0].message.startsWith("a b "));
    assert.deepEqual(parseIssues("nonsense"), []);
  });

  it("reads every effort form", () => {
    for (const [effort, minutes] of [["5min", 5], ["1h", 60], ["1h30min", 90], ["1d", 480], ["soon", null], [undefined, null]]) {
      assert.equal(parseIssues({ issues: [raw("k", { effort })] })[0].effortMinutes, minutes, String(effort));
    }
  });

  it("parses annotations into the same shape", () => {
    const [issue] = parseAnnotations([annotation, { path: "src/a.mjs" }]);
    assert.match(issue.key, /^annotation:[0-9a-f]{16}$/);
    assert.equal(issue.rule, "sonarqube");
    assert.equal(issue.type, "CODE_SMELL");
    assert.equal(issue.effortMinutes, null);
  });
});

describe("pickSafe", () => {
  it("passes over everything unsafe", () => {
    const issues = parseIssues({
      issues: [
        raw("vulnerability", { type: "VULNERABILITY" }),
        raw("hotspot", { type: "SECURITY_HOTSPOT" }),
        raw("outside", { component: "p:test/a.mjs" }),
        raw("escape", { component: "p:src/../secret" }),
        raw("big", { effort: "1h" }),
        raw("skipped"),
      ],
    });
    const { chosen, passedOver } = pickSafe(issues, { editable, skip: new Set(["skipped"]) });
    assert.equal(chosen, undefined);
    assert.equal(passedOver.length, 6);
  });

  it("chooses the same issue whatever the input order, unknown effort last", () => {
    const issues = parseIssues({ issues: [raw("unknown", { effort: undefined, line: 1 }), raw("later", { line: 9 }), raw("first", { line: 2 }), raw("slow", { effort: "10min", line: 1 })] });
    assert.equal(pickSafe(issues, { editable }).chosen.key, "first");
    assert.equal(pickSafe(issues.toReversed(), { editable }).chosen.key, "first");
  });

  it("counts an effort that is not a number as over the limit, but allows null", () => {
    const [issue] = parseIssues({ issues: [raw("k")] });
    for (const effortMinutes of [undefined, Number.NaN]) {
      const { chosen, passedOver } = pickSafe([{ ...issue, effortMinutes }], { editable });
      assert.equal(chosen, undefined, String(effortMinutes));
      assert.deepEqual(passedOver, [{ key: "k", reason: "effort is over the limit" }]);
    }
    assert.equal(pickSafe([{ ...issue, effortMinutes: null }], { editable }).chosen.key, "k");
  });
});

describe("fetching", () => {
  const down = async () => {
    throw new Error("offline");
  };

  it("uses the API first", async () => {
    const result = await fetchIssues({ project: "p", commit: "c", fetchJson: async () => ({ issues: [raw("k")] }), github: {} });
    assert.equal(result.source, "sonarqube-api");
    assert.equal(result.issues.length, 1);
  });

  it("falls back to the check annotations", async () => {
    const github = { gate: async () => ({ status: "failed", annotations: [annotation] }) };
    const result = await fetchIssues({ project: "p", commit: "c", fetchJson: down, github });
    assert.equal(result.source, "github-check");
    assert.equal(result.issues.length, 1);
    assert.match(result.note, /offline/);
  });

  it("gives none when both fail or the check is pending", async () => {
    for (const gate of [down, async () => ({ status: "pending", annotations: [] })]) {
      const result = await fetchIssues({ project: "p", commit: "c", fetchJson: down, github: { gate } });
      assert.equal(result.source, "none");
      assert.deepEqual(result.issues, []);
    }
  });

  // Answers the search with an empty list, and the visibility question with `show`.
  const empty = (show) => async (url) => (new URL(url).pathname === "/api/issues/search" ? { total: 0, issues: [] } : show(url));
  const hidden = [down, async () => ({}), async () => ({ component: { key: "other" } })];

  it("believes an empty answer for a visible project", async () => {
    const seen = [];
    const show = async (url) => {
      seen.push(url);
      return { component: { key: "p" } };
    };
    const result = await fetchIssues({ project: "p", commit: "c", fetchJson: empty(show), github: {} });
    assert.equal(result.source, "sonarqube-api");
    assert.deepEqual(result.issues, []);
    assert.deepEqual(seen, ["https://sonarcloud.io/api/components/show?component=p"]);
  });

  it("does not believe an empty answer for a project it cannot see", async () => {
    for (const show of hidden) {
      const result = await fetchIssues({ project: "p", commit: "c", fetchJson: empty(show), github: { gate: down } });
      assert.equal(result.source, "none");
      assert.match(result.note, /sonarqube-api: .*not visible/);
    }
  });

  it("makes one request when the list has issues", async () => {
    let requests = 0;
    const fetchJson = async () => {
      requests += 1;
      return { issues: [raw("k")] };
    };
    await fetchIssues({ project: "p", commit: "c", fetchJson, github: {} });
    assert.equal(requests, 1);
  });

  it("says that the check covers new code only", async () => {
    const github = { gate: async () => ({ status: "passed", annotations: [] }) };
    const result = await fetchIssues({ project: "p", commit: "c", fetchJson: down, github });
    assert.equal(result.source, "github-check");
    assert.match(result.note, /the check covers new code only$/);
  });

  it("only talks to sonarcloud.io over https, with a bearer only when there is a token", async () => {
    const seen = [];
    const fetchImpl = async (url, options) => {
      seen.push(options);
      return new Response("{}");
    };
    // Derived from the good address, so that only the protocol differs.
    const plain = new URL("https://sonarcloud.io/api");
    plain.protocol = "http:";
    for (const url of [plain.href, "https://example.com/api", "https://sonarcloud.io:8443/api"]) {
      await assert.rejects(fetchSonarJson(url, { fetchImpl }), /refusing/);
    }
    await fetchSonarJson("https://sonarcloud.io/api", { fetchImpl, token: "" });
    await fetchSonarJson("https://sonarcloud.io/api", { fetchImpl, token: "t" });
    assert.deepEqual(seen.map((o) => o.headers), [{}, { authorization: ["Bearer", "t"].join(" ") }]);
    assert.equal(seen[0].redirect, "error");
    const huge = async () => new Response("x".repeat(5 * 1024 * 1024 + 1));
    await assert.rejects(fetchSonarJson("https://sonarcloud.io/api", { fetchImpl: huge }), /too large/);
  });
});
