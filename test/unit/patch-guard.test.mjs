import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inspectPatch } from "../../src/patch-guard.mjs";

const editable = ["src/"];
const status = (code, ...files) => files.map((file) => `${code} ${file}\0`).join("");
const header = (file, ...extra) => [`diff --git a/${file} b/${file}`, ...extra].join("\n");
const hunk = (...lines) => ["@@ -1 +1 @@", ...lines].join("\n");
const change = (file, ...lines) => {
  const meta = ["index 1111111..2222222 100644", `--- a/${file}`, `+++ b/${file}`];
  return `${header(file, ...meta)}\n${hunk(...lines)}\n`;
};
const modified = (...lines) => ({ status: status(" M", "src/a.mjs"), diff: change("src/a.mjs", ...lines) });
const added = (line) => modified("-old", `+${line}`);
const headerOnly = (code, ...extra) => ({ status: status(code, "src/a.mjs"), diff: `${header("src/a.mjs", ...extra)}\n` });

const many = ["src/a.mjs", "src/b.mjs", "src/c.mjs", "src/d.mjs"];
// Joined at run time so that neither a secret scanner nor SonarQube reacts to this file.
const token = ["gh", "p_", "A1b2".repeat(9)].join("");
const silencer = ["NO", "SONAR"].join("");

const refusals = [
  ["an empty patch", { status: "", diff: "" }, /empty patch/],
  ["a path outside editable", { status: status(" M", "test/a.mjs"), diff: change("test/a.mjs", "+x") }, /outside/],
  ["a rename", { status: `R  src/b.mjs\0src/a.mjs\0`, diff: `${header("src/b.mjs", "new file mode 100644")}\n` }, /renames/],
  ["a deletion", headerOnly(" D", "deleted file mode 100644"), /deletions/],
  ["a symbolic link", headerOnly(" A", "new file mode 120000"), /symbolic links/],
  ["a mode change", headerOnly(" M", "old mode 100644", "new mode 100755"), /mode changes/],
  ["a new executable", headerOnly(" A", "new file mode 100755"), /mode changes/],
  ["a binary file", headerOnly(" M", "index 1111111..2222222 100644", "Binary files a/src/a.mjs and b/src/a.mjs differ"), /binary/],
  ["too many files", { status: status(" M", ...many), diff: many.map((f) => change(f, "+x")).join("") }, /too many files/],
  ["too many lines", modified(...Array.from({ length: 221 }, () => "+x")), /too many changed lines/],
  ["a file the diff does not show", { status: status(" M", "src/a.mjs", "src/b.mjs"), diff: change("src/a.mjs", "+x") }, /disagree/],
  ["a silenced checker", added(`x(); // ${silencer}`), /silences/],
  ["a lint switch-off", added(["// eslint", "disable-next-line"].join("-")), /silences/],
  ["a credential", added(`const t = "${token}";`), /credential/],
  ["a package import", added('import x from "left-pad";'), /brings in/],
  ["a bare side-effect import", added('import "fs";'), /brings in/],
  ["a computed import", added("await import(name);"), /brings in/],
  ["child_process", added('import { spawn } from "node:child_process";'), /brings in/],
  ["the network", added('const https = await import("node:https");'), /brings in/],
  ["eval", added("eval(text);"), /brings in/],
  ["new Function", added("const f = new Function(text);"), /brings in/],
];

describe("inspectPatch", () => {
  for (const [name, patch, reason] of refusals) {
    it(`refuses ${name}`, () => {
      const result = inspectPatch({ ...patch, editable });
      assert.equal(result.ok, false);
      assert.match(result.reasons.join("; "), reason);
    });
  }

  it("accepts a small modification", () => {
    const result = inspectPatch({ ...modified("-let a = 1;", "+const a = 1;"), editable });
    assert.deepEqual(result, { ok: true, reasons: [], files: ["src/a.mjs"], added: 1, removed: 1 });
  });

  it("accepts a new file with local and node: imports", () => {
    const file = "src/b.mjs";
    const meta = ["new file mode 100644", "index 0000000..2222222", "--- /dev/null", `+++ b/${file}`];
    const body = hunk('+import path from "node:path";', '+import { a } from "./a.mjs";');
    const diff = `${header(file, ...meta)}\n${body}\n`;
    const result = inspectPatch({ status: status(" A", file), diff, editable });
    assert.deepEqual(result.reasons, []);
    assert.equal(result.added, 2);
  });
});
