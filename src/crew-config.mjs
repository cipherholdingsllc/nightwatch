// Strict reading of the repair crew's settings: anything unexpected stops the run before it starts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { root } from "./state.mjs";

const REPOSITORY = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const BRANCH = /^\w[\w./-]*$/;
const PROJECT = /^[\w.:-]+$/;
// The crew must never be able to edit what judges or runs its work.
const PROTECTED = new Set(["test", "runs", "node_modules"]);

const HOUR = 3_600_000;
const LIMITS = {
  maxRepairs: { max: 50, whole: true },
  maxOpenPulls: { max: 10, whole: true },
  scanEveryMs: { max: 24 * HOUR },
  gatePollMs: { max: HOUR },
  maxGateWaitMs: { max: 4 * HOUR },
  maxFiles: { max: 10, whole: true },
  maxLines: { max: 1000, whole: true },
  maxEffortMinutes: { max: 480 },
};

function demand(condition, message) {
  if (!condition) throw new Error(`config: ${message}`);
}

const isText = (value) => typeof value === "string" && value.trim() !== "" && !value.includes("\0");

function checkKeys(value, keys, where) {
  demand(value !== null && typeof value === "object" && !Array.isArray(value), `${where} must be an object`);
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  demand(unknown === undefined, `unknown key "${unknown}" in ${where}`);
  const missing = keys.find((key) => !Object.hasOwn(value, key));
  demand(missing === undefined, `missing key "${missing}" in ${where}`);
}

function checkNumber(value, name, { max, whole = false }) {
  demand(Number.isFinite(value) && value > 0 && value <= max, `${name} must be a positive number up to ${max}`);
  demand(!whole || Number.isInteger(value), `${name} must be a whole number`);
}

function checkRepository({ repository, baseBranch, sonarProject }) {
  const named = isText(repository) && REPOSITORY.test(repository) && !repository.endsWith("/.") && !repository.endsWith("/..");
  demand(named, "repository must be owner/name");
  demand(isText(baseBranch) && BRANCH.test(baseBranch) && !baseBranch.includes(".."), "baseBranch is not a safe branch name");
  demand(!baseBranch.startsWith("nightwatch/"), "baseBranch may not be a nightwatch/ branch");
  demand(isText(sonarProject) && PROJECT.test(sonarProject), "sonarProject is not a project key");
}

const isRelative = (value) => isText(value) && !value.startsWith("/") && !value.includes("\\") && !value.split("/").includes("..");

function checkPrefix(prefix) {
  demand(isRelative(prefix) && prefix.endsWith("/"), "editable prefixes must be relative, end with \"/\" and contain no \"..\"");
  // Lower case because the file system may ignore case.
  const segments = prefix.toLowerCase().slice(0, -1).split("/");
  demand(segments.every((part) => part !== "" && !part.startsWith(".")), `editable prefix "${prefix}" covers the project root or a hidden directory`);
  const covered = PROTECTED.has(segments[0]) || segments.includes("node_modules") || segments[0].startsWith("package");
  demand(!covered, `editable prefix "${prefix}" covers a protected path`);
}

function checkPaths({ editable, examFile }) {
  demand(Array.isArray(editable) && editable.length > 0, "editable must be a non-empty array");
  editable.forEach(checkPrefix);
  demand(examFile === null || (isRelative(examFile) && !examFile.endsWith("/")), "examFile must be a relative path inside the project or null");
}

function checkCommands({ checks, checkTimeoutMs }) {
  const isCommand = (command) => Array.isArray(command) && command.length > 0 && command.every(isText);
  demand(Array.isArray(checks) && checks.length > 0 && checks.every(isCommand), "checks must be non-empty arrays of non-empty strings");
  checkNumber(checkTimeoutMs, "checkTimeoutMs", { max: HOUR });
}

// A value starting with "-" would be read as another option of the coding tool.
const isOption = (value) => value === null || (isText(value) && !value.startsWith("-"));

function checkFixer(fixer) {
  checkKeys(fixer, ["command", "profile", "model", "timeoutMs", "maxRequests"], "fixer");
  demand(isText(fixer.command), "fixer.command must be a non-empty string");
  demand(isOption(fixer.profile), "fixer.profile must be a name or null");
  demand(isOption(fixer.model), "fixer.model must be a name or null");
  checkNumber(fixer.timeoutMs, "fixer.timeoutMs", { max: HOUR });
  checkNumber(fixer.maxRequests, "fixer.maxRequests", { max: 200, whole: true });
}

function checkLimits(limits) {
  checkKeys(limits, Object.keys(LIMITS), "limits");
  for (const [name, rule] of Object.entries(LIMITS)) checkNumber(limits[name], `limits.${name}`, rule);
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // The cause is left out because it would name an absolute path.
    throw new Error(`config: ${path.basename(file)} is missing or is not valid JSON`);
  }
}

export function loadConfig(file = path.join(root, "nightwatch.config.json")) {
  const config = readJson(file);
  checkKeys(config, ["repository", "baseBranch", "sonarProject", "editable", "checks", "checkTimeoutMs", "examFile", "fixer", "limits"], "the config");
  checkRepository(config);
  checkPaths(config);
  checkCommands(config);
  checkFixer(config.fixer);
  checkLimits(config.limits);
  return deepFreeze(config);
}
