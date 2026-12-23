// Files and links in a temporary directory; the command line is run as a real process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { insideFolder, requireParentInside } from "../../src/paths.mjs";
import { root } from "../../src/state.mjs";

// The real path, because the temporary directory may itself lie behind a link.
const temporary = realpathSync(mkdtempSync(path.join(os.tmpdir(), "nightwatch-paths-")));
after(() => rmSync(temporary, { recursive: true, force: true }));

const folder = path.join(temporary, "b");
const neighbour = path.join(temporary, "bc"); // its name only begins like the allowed one
const outside = path.join(neighbour, "secret.tap");
mkdirSync(path.join(folder, "sub"), { recursive: true });
mkdirSync(neighbour);
writeFileSync(path.join(folder, "plain.tap"), "ok 1 - a\n1..1\n");
writeFileSync(outside, "not ok 1 - do-not-print\n1..1\n");
symlinkSync(outside, path.join(folder, "link.tap"));
// Linked folders, one with its target inside and one outside; a ".." after the link starts at the target.
mkdirSync(path.join(folder, "real/deeper"), { recursive: true });
mkdirSync(path.join(neighbour, "deeper"));
symlinkSync(path.join(folder, "real/deeper"), path.join(folder, "linked"));
symlinkSync(path.join(neighbour, "deeper"), path.join(folder, "away"));
for (const directory of [folder, path.join(folder, "real"), neighbour]) writeFileSync(path.join(directory, "same-name.tap"), "ok 1 - a\n1..1\n");

const REFUSED = /the file must lie inside the folder you run this from/;
const cli = (...args) => spawnSync(process.execPath, [path.join(root, "src/cli.mjs"), ...args], { cwd: folder, encoding: "utf8", timeout: 30_000 });

describe("insideFolder", () => {
  it("returns the real path of a file inside", () => {
    const expected = path.join(folder, "plain.tap");
    assert.equal(insideFolder(folder, "plain.tap"), expected);
    assert.equal(insideFolder(folder, "sub/../plain.tap"), expected);
    assert.equal(insideFolder(folder, expected), expected);
  });

  it("refuses every way out", () => {
    for (const name of ["../bc/secret.tap", outside, "link.tap", ".", ".."]) assert.throws(() => insideFolder(folder, name), REFUSED, name);
  });

  it("follows a linked folder before the '..' after it", () => {
    assert.equal(insideFolder(folder, "linked/../same-name.tap"), path.join(folder, "real/same-name.tap"));
    assert.throws(() => insideFolder(folder, "away/../same-name.tap"), REFUSED);
  });

  it("accepts a file below the root directory, but not the root itself", () => {
    const top = path.parse(temporary).root;
    assert.equal(insideFolder(top, outside), outside);
    assert.throws(() => insideFolder(top, top), REFUSED);
  });

  it("refuses a missing file", () => {
    assert.throws(() => insideFolder(folder, "absent.tap"), /ENOENT/);
  });
});

describe("requireParentInside", () => {
  it("accepts a missing name in the folder or below it", () => {
    for (const name of ["absent.tap", "sub/absent.tap", "linked/../absent.tap", path.join(folder, "absent.tap")]) assert.doesNotThrow(() => requireParentInside(folder, name), name);
  });

  it("refuses a parent outside, also through a link", () => {
    for (const name of ["../absent.tap", "../bc/absent.tap", "away/absent.tap", "away/../absent.tap", path.join(neighbour, "absent.tap")]) assert.throws(() => requireParentInside(folder, name), REFUSED, name);
  });

  it("refuses a missing parent, which '..' does not collapse away", () => {
    for (const name of ["nowhere/absent.tap", "nowhere/../absent.tap"]) assert.throws(() => requireParentInside(folder, name), /ENOENT/, name);
  });
});

describe("command line file names", () => {
  it("exits with 2 for a missing export outside or with an unverifiable parent", () => {
    for (const [name, message] of [["../bc/absent.json", REFUSED], ["away/absent.json", REFUSED], ["nowhere/absent.json", /ENOENT/]]) {
      const result = cli("report", "--sonar", name);
      assert.equal(result.status, 2, name);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
    }
  });

  it("summarizes a file inside the folder", () => {
    const result = cli("summarize", "plain.tap");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).counts.pass, 1);
  });

  it("exits with 2 and prints no content for a file outside", () => {
    for (const args of [["summarize", outside], ["summarize", "link.tap"], ["report", "--sonar", outside], ["report", "--sonar", "link.tap"]]) {
      const result = cli(...args);
      assert.equal(result.status, 2, args.join(" "));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, REFUSED);
      assert.doesNotMatch(result.stderr, /do-not-print/);
    }
  });

  it("exits with 2 for a missing file and for a directory", () => {
    for (const [name, message] of [["absent.tap", /ENOENT/], ["sub", /not a regular file/]]) {
      const result = cli("summarize", name);
      assert.equal(result.status, 2, name);
      assert.match(result.stderr, message);
    }
  });
});
