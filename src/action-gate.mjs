// The only door to the outside. Pure and deterministic: the first matching rule wins, and doubt blocks.

const COMMIT = /^[0-9a-f]{40}$/;
const BRANCH = /^nightwatch\/[a-z0-9][a-z0-9-]{2,60}$/;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const PEOPLE_ONLY = new Set(["merge", "delete-branch", "change-settings", "publish"]);
const WRITES = new Set(["push-branch", "open-pull-request"]);

const isText = (value) => typeof value === "string" && value.trim() !== "";

function verdict(value, reason) {
  return Object.freeze({ verdict: value, reasons: Object.freeze([reason]) });
}

const block = (reason) => verdict("block", reason);

/** Checks every kind must pass, including the ones only a person may carry out. */
function commonBlock(action, config) {
  if (!isText(action?.kind)) return "the action has no kind";
  if (!isText(config?.repository) || !REPOSITORY.test(config.repository)) return "the configured repository is missing or malformed";
  if (action.repository !== config.repository) return "the repository is missing or is not the configured one";
  const { evidence } = action;
  if (!Array.isArray(evidence) || evidence.length === 0 || !evidence.every(isText)) return "evidence is missing or malformed";
  return null;
}

function writeBlock({ branch, commit, force, undo }, config) {
  if (!isText(config.baseBranch)) return "the configured base branch is missing";
  if (typeof branch !== "string" || !BRANCH.test(branch)) return "the branch is missing or is not a nightwatch/ branch";
  if (branch === config.baseBranch) return "the base branch may not be written";
  // Anything but an absent or false flag counts as forcing.
  if (force !== undefined && force !== false) return "force is not allowed";
  if (typeof commit !== "string" || !COMMIT.test(commit)) return "the commit is missing or malformed";
  if (!isText(undo)) return "the way to undo is missing";
  return null;
}

export function decide(action, config) {
  const common = commonBlock(action, config);
  if (common) return block(common);
  if (PEOPLE_ONLY.has(action.kind)) return verdict("pause", `a person must do this: ${action.kind}`);
  if (action.kind === "read") return verdict("allow", "reading the configured repository");
  if (!WRITES.has(action.kind)) return block("unknown kind of action");
  const problem = writeBlock(action, config);
  return problem ? block(problem) : verdict("allow", "a reversible write to a nightwatch/ branch");
}
