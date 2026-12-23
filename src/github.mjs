// The only GitHub operations the repair crew has: read (also how many of its pull requests are open),
// and open a pull request. No merge, push or delete.
import { cleanEnv, redact, runCommand } from "./process.mjs";

const SONAR_APP = "sonarqubecloud";
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const BRANCH = /^\w[\w./-]*$/;
const FAILED = new Set(["failure", "action_required", "timed_out", "cancelled"]);

const fail = (message) => {
  throw new Error(redact(`GitHub: ${message}`));
};

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function checkBranch(branch) {
  if (typeof branch !== "string" || !BRANCH.test(branch) || branch.includes("..")) fail("unsafe branch name");
}

async function api({ gh, run }, args, input) {
  const result = await run(gh, ["api", ...args], { env: cleanEnv(), input, timeoutMs: 60_000 });
  if (result?.code !== 0 || result.timedOut || result.truncated) {
    fail(`gh api failed (code ${result?.code}): ${redact(result?.stderr ?? "")}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return fail("answer is not JSON");
  }
}

function pullShape(pull) {
  const shape = { number: pull?.number, url: pull?.html_url, commit: pull?.head?.sha };
  const valid = Number.isInteger(shape.number) && shape.number > 0 && typeof shape.url === "string" && shape.url.startsWith("https://github.com/") && SHA.test(shape.commit);
  return valid ? shape : fail("unexpected pull request");
}

function gateStatus(check) {
  if (check.status !== "completed") return "pending";
  if (check.conclusion === "success") return "passed";
  return FAILED.has(check.conclusion) ? "failed" : "unknown";
}

function newestSonarRun(answer, commit) {
  const runs = answer?.check_runs;
  if (!Array.isArray(runs) || !runs.every(isObject)) fail("unexpected check runs");
  // With more runs than one page, a newer verdict could be out of sight.
  if (answer.total_count > runs.length) fail("too many check runs to judge");
  const ours = runs.filter((r) => r.app?.slug === SONAR_APP && r.head_sha === commit);
  if (!ours.every((r) => Number.isInteger(r.id) && typeof r.status === "string")) fail("unexpected SonarQube check run");
  return ours.sort((a, b) => a.id - b.id).at(-1);
}

async function readGate(context, commit) {
  if (!SHA.test(commit)) fail("commit must be a 40-hex sha");
  const { repository } = context;
  const check = newestSonarRun(await api(context, [`repos/${repository}/commits/${commit}/check-runs?per_page=100`]), commit);
  if (!check) return { status: "pending", checkId: undefined, title: "", annotations: [] };
  const status = gateStatus(check);
  let annotations = [];
  if (status !== "pending" && check.output?.annotations_count > 0) {
    annotations = await api(context, [`repos/${repository}/check-runs/${check.id}/annotations?per_page=50`]);
    if (!Array.isArray(annotations)) fail("unexpected annotations");
  }
  return { status, checkId: check.id, title: redact(check.output?.title ?? ""), annotations: annotations.slice(0, 50) };
}

async function readBaseCommit(context) {
  const { repository, baseBranch } = context;
  const answer = await api(context, [`repos/${repository}/git/ref/heads/${baseBranch}`]);
  const sha = answer?.object?.sha;
  return answer?.ref === `refs/heads/${baseBranch}` && SHA.test(sha) ? sha : fail("unexpected base branch");
}

/** One page of open pull requests into the base branch. */
async function listPulls(context, filter = {}) {
  const { repository, baseBranch } = context;
  const query = new URLSearchParams({ state: "open", ...filter, base: baseBranch, per_page: "100" });
  const pulls = await api(context, [`repos/${repository}/pulls?${query}`]);
  if (!Array.isArray(pulls) || !pulls.every(isObject)) fail("unexpected pull request list");
  return pulls;
}

/** Open, into the base branch, and from a branch of this repository itself. */
function isOwnOpen({ repository, baseBranch }, pull) {
  return pull.state === "open" && pull.base?.ref === baseBranch && pull.head?.repo?.full_name?.toLowerCase() === repository.toLowerCase();
}

async function readPull(context, branch) {
  checkBranch(branch);
  const [owner] = context.repository.split("/");
  const pulls = await listPulls(context, { head: `${owner}:${branch}` });
  const found = pulls.find((p) => p.head?.ref === branch && isOwnOpen(context, p));
  return found ? pullShape(found) : undefined;
}

async function countPulls(context) {
  const pulls = await listPulls(context);
  // With a full page, more could be out of sight.
  if (pulls.length >= 100) fail("too many open pull requests to count");
  // An entry that cannot be told apart must not pass as "not ours". A deleted fork has a null repo.
  const readable = (p) => typeof p.state === "string" && typeof p.head?.ref === "string" && typeof p.base?.ref === "string" && (p.head.repo === null || typeof p.head.repo?.full_name === "string");
  if (!pulls.every(readable)) fail("unexpected pull request");
  return pulls.filter((p) => p.head.ref.startsWith("nightwatch/") && isOwnOpen(context, p)).length;
}

async function createPull(context, { branch, title, body }) {
  checkBranch(branch);
  const { repository, baseBranch } = context;
  if (branch === baseBranch) fail("the head branch must differ from the base");
  // The text becomes public, so it is redacted (and bounded) on the way out.
  const request = JSON.stringify({ title: redact(title), body: redact(body), head: branch, base: baseBranch });
  const answer = await api(context, [`repos/${repository}/pulls`, "--method", "POST", "--input", "-"], request);
  if (answer?.head?.ref !== branch || answer?.base?.ref !== baseBranch) fail("unexpected pull request");
  return pullShape(answer);
}

export function createGitHub({ repository, baseBranch, gh = "gh", run = runCommand }) {
  if (!REPOSITORY.test(repository) || repository.endsWith("/..") || repository.endsWith("/.")) fail("repository must be owner/name");
  checkBranch(baseBranch);
  const context = { repository, baseBranch, gh, run };
  return Object.freeze({
    baseCommit: () => readBaseCommit(context),
    gate: (commit) => readGate(context, commit),
    findPull: (branch) => readPull(context, branch),
    openPullCount: () => countPulls(context),
    openPull: (pull) => createPull(context, pull),
  });
}
