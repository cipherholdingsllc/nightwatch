import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { loadConfig } from "../../src/crew-config.mjs";
import { root } from "../../src/state.mjs";

const directory = mkdtempSync(path.join(os.tmpdir(), "nightwatch-config-"));
after(() => rmSync(directory, { recursive: true, force: true }));

const shipped = JSON.parse(readFileSync(path.join(root, "nightwatch.config.json"), "utf8"));

function load(change = () => {}) {
  const config = structuredClone(shipped);
  change(config);
  const file = path.join(directory, "config.json");
  writeFileSync(file, JSON.stringify(config));
  return loadConfig(file);
}

test("the shipped config loads and is deeply frozen", () => {
  const config = loadConfig();
  assert.equal(config.repository, "cipherholdingsllc/nightwatch");
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.checks[0]));
  assert.ok(Object.isFrozen(config.limits));
});

test("unknown and missing keys are refused at every level", () => {
  assert.throws(() => load((c) => { c.extra = 1; }), /unknown key "extra"/);
  assert.throws(() => load((c) => { c.fixer.extra = 1; }), /unknown key "extra" in fixer/);
  assert.throws(() => load((c) => { c.limits.extra = 1; }), /unknown key "extra" in limits/);
  assert.throws(() => load((c) => { delete c.limits.maxLines; }), /missing key "maxLines"/);
});

test("limits must be positive, finite and within their maximum", () => {
  const bad = [["maxRepairs", 51], ["maxOpenPulls", 11], ["maxFiles", 11], ["maxLines", 1001], ["maxRepairs", 0], ["gatePollMs", -1], ["maxFiles", 1.5], ["scanEveryMs", "5"], ["maxGateWaitMs", null]];
  for (const [name, value] of bad) assert.throws(() => load((c) => { c.limits[name] = value; }), new RegExp(name), `${name}=${value}`);
  assert.equal(load((c) => { c.limits.maxRepairs = 50; }).limits.maxRepairs, 50);
});

test("editable prefixes may not reach protected places", () => {
  const bad = ["", "/", "./", "src", "/src/", "src/../test/", "test/", "Test/unit/", ".github/", "runs/", "node_modules/", "src/node_modules/", "package.json/", ".git/"];
  for (const prefix of bad) assert.throws(() => load((c) => { c.editable = [prefix]; }), /editable/, prefix);
  assert.throws(() => load((c) => { c.editable = []; }), /editable/);
});

test("repository, checks, examFile and fixer values are validated", () => {
  assert.throws(() => load((c) => { c.repository = "no-owner"; }), /owner\/name/);
  assert.throws(() => load((c) => { c.checks = ["npm test"]; }), /checks/);
  assert.throws(() => load((c) => { c.checks = [["npm", ""]]; }), /checks/);
  assert.throws(() => load((c) => { c.examFile = "../exam.json"; }), /examFile/);
  assert.throws(() => load((c) => { c.fixer.model = "--yolo"; }), /fixer.model/);
  assert.equal(load((c) => { c.examFile = null; }).examFile, null);
});

test("an unreadable file is reported without its directory", () => {
  assert.throws(() => loadConfig(path.join(directory, "absent.json")), (error) => error.message.includes("absent.json") && !error.message.includes(directory));
});
