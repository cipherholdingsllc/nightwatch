// One throwaway clone per repair. The coding tool can write in it, so its git settings are not trusted afterwards.
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { decide } from "./action-gate.mjs";
import { inspectPatch } from "./patch-guard.mjs";
import { cleanEnv, hasCredential, LEASH, redact, runCommand } from "./process.mjs";
import { writeAtomic } from "./state.mjs";
import { sha256 } from "./summarize.mjs";

const GIT = "git";
const GIT_TIMEOUT_MS = 120_000;
const COMMIT = /^[0-9a-f]{40}$/;
const BRANCH = /^nightwatch\/[a-z0-9][a-z0-9-]{2,60}$/;
const GIT_FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never", "--literal-pathspecs", "--no-replace-objects"];
// Fixed so a person's own git settings cannot change what the patch guard reads.
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--full-index", "--src-prefix=a/", "--dst-prefix=b/"];
const STATUS = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"];
// Files that decide what git runs or what it can see.
const GUARDED = [".git/config", ".git/HEAD", ".git/info/exclude", ".git/info/attributes"];

const gitEnv = () => cleanEnv({ GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" });
const nulList = (text) => text.split("\0").filter(Boolean);

function runGit(context, args, cwd = context.directory) {
  return context.run(GIT, [...GIT_FLAGS, ...args], { cwd, env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS });
}

function failure(context, args, result) {
  return new Error(redact(`git ${args[0]} failed (code ${result.code}): ${result.stderr}`, { root: context.source }));
}

async function git(context, args, cwd) {
  const result = await runGit(context, args, cwd);
  if (result.code !== 0 || result.timedOut || result.truncated) throw failure(context, args, result);
  return result.stdout;
}

/** Resolves symbolic links in the part of a path that exists. */
function realPlace(target) {
  let current = path.resolve(target);
  const missing = [];
  while (!existsSync(current)) {
    missing.unshift(path.basename(current));
    current = path.dirname(current);
  }
  return path.join(realpathSync(current), ...missing);
}

// Everything here may be deleted recursively, so it must really lie under runs/.
function checkPlace({ source, directory }) {
  const runs = path.join(realpathSync(source), "runs");
  const relative = path.relative(runs, realPlace(directory));
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("HOLD: the workspace must be inside runs/");
}

function readOptional(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    // Absent is a value of its own: a file that appears later changes the digest.
    return null;
  }
}

const guardDigest = ({ directory }) => sha256(JSON.stringify(GUARDED.map((name) => readOptional(path.join(directory, name)))));

// Kept beside the clone, out of the coding tool's reach, so a restarted crew can still check it.
const stateFile = ({ directory }) => `${directory}.state.json`;
const saveState = (context, state) => writeAtomic(stateFile(context), JSON.stringify(state));

function loadState(context) {
  checkPlace(context);
  try {
    return JSON.parse(readFileSync(stateFile(context), "utf8"));
  } catch {
    throw new Error("HOLD: the workspace is not prepared");
  }
}

/** Why the clone can no longer be trusted, or undefined. */
async function distrust(context, state) {
  // Checked first: a changed config must not be handed to git at all.
  if (guardDigest(context) !== state.guard) return "the git settings of the clone were changed";
  const head = (await git(context, ["rev-parse", "HEAD"])).trim();
  return head === state.head ? undefined : "HEAD of the clone moved";
}

async function trustedState(context) {
  const state = loadState(context);
  const problem = await distrust(context, state);
  if (problem) throw new Error(`HOLD: ${problem}`);
  return state;
}

async function remoteHead(context, branch) {
  const ref = `refs/heads/${branch}`;
  const output = await git(context, ["ls-remote", "origin", ref]);
  const line = output.split("\n").find((entry) => entry.split("\t")[1] === ref);
  return line?.split("\t")[0];
}

const fetchBranch = (context, branch) => git(context, ["fetch", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);

async function copyIdentity(context) {
  for (const key of ["user.name", "user.email"]) {
    const result = await runGit(context, ["config", "--get", key], context.source);
    const value = result.stdout.trim();
    if (result.code === 0 && value) await git(context, ["config", key, value]);
  }
}

function linkModules({ source, directory }) {
  const modules = path.join(source, "node_modules");
  if (!existsSync(modules)) return;
  const [ours, theirs] = [source, directory].map((place) => readOptional(path.join(place, "package-lock.json")));
  if (ours === null || ours !== theirs) throw new Error("HOLD: package-lock.json differs, so node_modules cannot be shared");
  symlinkSync(modules, path.join(directory, "node_modules"), "dir");
  mkdirSync(path.join(directory, ".git/info"), { recursive: true });
  appendFileSync(path.join(directory, ".git/info/exclude"), "\nnode_modules\n");
}

async function clone(context) {
  const { source, directory, remoteUrl } = context;
  checkPlace(context);
  rmSync(directory, { recursive: true, force: true });
  rmSync(stateFile(context), { force: true });
  mkdirSync(path.dirname(directory), { recursive: true });
  await git(context, ["clone", "--no-hardlinks", "--no-checkout", "--", source, directory], path.dirname(directory));
  await git(context, ["remote", "set-url", "origin", remoteUrl]);
}

async function prepare(context, { branch, start }) {
  const { baseBranch } = context.config;
  if (!BRANCH.test(branch) || branch === baseBranch) throw new Error("HOLD: not a nightwatch/ branch");
  if (!COMMIT.test(start)) throw new Error("HOLD: start must be a 40-hex commit");
  await clone(context);
  await fetchBranch(context, baseBranch);
  // A second round starts from the commit pushed in the first.
  if (await remoteHead(context, branch)) await fetchBranch(context, branch);
  await git(context, ["cat-file", "-e", `${start}^{commit}`]);
  await git(context, ["checkout", "-f", "-B", branch, start]);
  await copyIdentity(context);
  linkModules(context);
  saveState(context, { head: start, guard: guardDigest(context), digest: null });
}

async function ignoredFiles(context) {
  const output = await git(context, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
  // The exact name is the link made by prepare; anything inside a real directory is new.
  return nulList(output).filter((file) => file !== "node_modules");
}

async function inspect(context) {
  const state = loadState(context);
  const problem = await distrust(context, state);
  if (problem) return { ok: false, reasons: [problem], files: [], added: 0, removed: 0, digest: null };
  const untracked = nulList(await git(context, ["ls-files", "--others", "--exclude-standard", "-z"]));
  if (untracked.length > 0) await git(context, ["add", "--intent-to-add", "--", ...untracked]);
  const status = await git(context, STATUS);
  const diff = await git(context, ["diff", ...DIFF_FLAGS, "HEAD", "--"]);
  const { editable, limits } = context.config;
  const verdict = inspectPatch({ status, diff, editable, maxFiles: limits.maxFiles, maxLines: limits.maxLines });
  // An ignored file would take part in the checks without being committed.
  if ((await ignoredFiles(context)).length > 0) verdict.reasons.push("ignored files were created");
  const digest = sha256(diff);
  saveState(context, { ...state, digest });
  return { ...verdict, ok: verdict.reasons.length === 0, digest };
}

async function commit(context, { message, files }) {
  if (typeof message !== "string" || !message.trim() || hasCredential(message)) throw new Error("HOLD: unusable commit message");
  if (!Array.isArray(files) || files.length === 0) throw new Error("HOLD: no files to commit");
  const state = await trustedState(context);
  if (!state.digest) throw new Error("HOLD: the patch was not inspected");
  await git(context, ["add", "--", ...files]);
  const staged = await git(context, ["diff", "--cached", ...DIFF_FLAGS, "HEAD", "--"]);
  if (sha256(staged) !== state.digest) throw new Error("HOLD: the staged change differs from the inspected one");
  await git(context, ["commit", "-q", "-m", message]);
  const head = (await git(context, ["rev-parse", "HEAD"])).trim();
  saveState(context, { ...state, head, digest: null });
  if ((await git(context, STATUS)) !== "") throw new Error("HOLD: the tree is not clean after the commit");
  return head;
}

function checkStatus(result, signal) {
  // -1 is a timeout or an abort. The leash gives 127 for a program that never started and more for a signal.
  if (signal?.aborted || result.timedOut || result.code === -1 || result.code >= 127) return "unknown";
  return result.code === 0 ? "passed" : "failed";
}

async function runEach(context, signal) {
  const results = [];
  let status = "unknown";
  for (const command of context.config.checks) {
    // Leashed, so checks do not run on after a killed crew. The record keeps the configured command.
    const result = await context.run(process.execPath, [LEASH, ...command], { cwd: context.directory, env: cleanEnv(), timeoutMs: context.config.checkTimeoutMs, signal });
    results.push({ command: [...command], code: result.code, timedOut: result.timedOut, durationMs: result.durationMs });
    status = checkStatus(result, signal);
    if (status !== "passed") break;
  }
  return { status, results };
}

async function runChecks(context, { signal } = {}) {
  const state = await trustedState(context);
  const outcome = await runEach(context, signal);
  if (outcome.status !== "passed") return outcome;
  const clean = !(await distrust(context, state)) && (await git(context, STATUS)) === "";
  return clean ? outcome : { ...outcome, status: "failed" };
}

function askGate(context, { branch, commit: sha, repairId }) {
  const action = { kind: "push-branch", repository: context.config.repository, repairId, branch, commit: sha, evidence: [`checks passed for ${sha}`], undo: "close the pull request and delete the branch" };
  const { verdict, reasons } = decide(action, context.config);
  if (verdict !== "allow") throw new Error(`HOLD: push not allowed: ${reasons.join("; ")}`);
}

/** The gate approved the configured repository, so the push must really go there. */
async function checkOrigin(context) {
  const result = await runGit(context, ["config", "-z", "--get-regexp", "^remote\\.origin\\.(push)?url$"]);
  if (result.code !== 0 || result.stdout !== `remote.origin.url\n${context.remoteUrl}\0`) throw new Error("HOLD: the origin of the clone is not the configured remote");
}

async function push(context, request) {
  askGate(context, request);
  const { branch, commit: sha } = request;
  const state = await trustedState(context);
  if (sha !== state.head) throw new Error("HOLD: not the commit of this workspace");
  await checkOrigin(context);
  const remote = await remoteHead(context, branch);
  if (remote === sha) return { pushed: false, already: true };
  if (remote) {
    const args = ["merge-base", "--is-ancestor", remote, sha];
    const result = await runGit(context, args);
    if (result.code !== 0) throw new Error("HOLD: the remote branch holds other work");
  }
  await git(context, ["push", "--no-follow-tags", "origin", `${sha}:refs/heads/${branch}`]);
  if ((await remoteHead(context, branch)) !== sha) throw new Error("HOLD: the push could not be confirmed");
  return { pushed: true, already: false };
}

function remove(context) {
  checkPlace(context);
  rmSync(context.directory, { recursive: true, force: true });
  rmSync(stateFile(context), { force: true });
}

export function createWorkspace({ directory, source, remoteUrl, config, run = runCommand }) {
  const context = { directory: path.resolve(directory), source: path.resolve(source), remoteUrl, config, run };
  checkPlace(context);
  if (typeof remoteUrl !== "string" || !remoteUrl || remoteUrl.startsWith("-")) throw new Error("HOLD: unusable remote URL");
  return Object.freeze({
    prepare: (request) => prepare(context, request),
    inspect: () => inspect(context),
    commit: (request) => commit(context, request),
    runChecks: (request) => runChecks(context, request),
    push: (request) => push(context, request),
    remove: async () => remove(context),
  });
}
