// SonarQube issues as plain, untrusted data, and the choice of one that is safe to repair.
import { redact } from "./process.mjs";
import { sha256 } from "./summarize.mjs";

const MAX_MESSAGE = 300;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const REPAIRABLE = new Set(["CODE_SMELL", "BUG"]);
const EFFORT = /^(?:(\d{1,4})d)?(?:(\d{1,4})h)?(?:(\d{1,4})min)?$/;

const clean = (value, max = MAX_MESSAGE) =>
  typeof value === "string" ? value.replaceAll(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim().slice(0, max) : "";

export function compareText(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

const byPlace = (a, b) => compareText(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || compareText(a.key, b.key);

// SonarQube counts a day of effort as eight hours.
function effortMinutes(effort) {
  const match = typeof effort === "string" && effort ? EFFORT.exec(effort) : null;
  if (!match) return null;
  const [days, hours, minutes] = match.slice(1).map((part) => Number.parseInt(part ?? "0", 10));
  return days * 480 + hours * 60 + minutes;
}

// A path with hidden characters is dropped rather than rewritten into a different path.
const plainPath = (value) => (typeof value === "string" && clean(value, 1000) === value ? value : "");

const isLine = (value) => Number.isInteger(value) && value > 0;

function parseIssue(raw) {
  const component = plainPath(raw?.component);
  const colon = component.indexOf(":");
  const issue = {
    key: clean(raw?.key, 200),
    rule: clean(raw?.rule, 200),
    type: clean(raw?.type, 40),
    severity: clean(raw?.severity, 40),
    file: colon < 0 ? "" : component.slice(colon + 1),
    line: raw?.line ?? null, // file-level issues have no line
    message: clean(raw?.message),
    effortMinutes: effortMinutes(raw?.effort),
    creationDate: clean(raw?.creationDate, 40),
  };
  const complete = [issue.key, issue.rule, issue.type, issue.file, issue.message].every(Boolean);
  return complete && (issue.line === null || isLine(issue.line)) ? issue : undefined;
}

export function parseIssues(response) {
  const list = Array.isArray(response?.issues) ? response.issues : [];
  return list.map(parseIssue).filter(Boolean).sort(byPlace);
}

function parseAnnotation(raw) {
  const file = plainPath(raw?.path);
  const message = clean(raw?.message);
  const line = raw?.start_line;
  if (!file || !message || !isLine(line)) return undefined;
  return {
    key: `annotation:${sha256(JSON.stringify([file, line, message])).slice(0, 16)}`,
    rule: clean(raw.title, 200) || "sonarqube",
    type: "CODE_SMELL",
    severity: clean(raw.annotation_level, 40),
    file,
    line,
    message,
    effortMinutes: null,
    creationDate: null,
  };
}

export function parseAnnotations(annotations) {
  const list = Array.isArray(annotations) ? annotations : [];
  return list.map(parseAnnotation).filter(Boolean).sort(byPlace);
}

/** True only for a relative path without ".." that lies under one of the editable prefixes. */
export function isEditable(file, editable) {
  if (typeof file !== "string" || file.startsWith("/") || file.includes("\\")) return false;
  if (file.split("/").includes("..")) return false;
  // A prefix without a trailing slash must still not match a sibling such as "src-old".
  return editable.some((prefix) => file === prefix || file.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`));
}

// null means no estimate and is allowed; any other value must compare as small enough.
const withinEffort = (minutes, limit) => minutes === null || minutes <= limit;

function refusal(issue, { editable, skip, maxEffortMinutes }) {
  if (!REPAIRABLE.has(issue.type)) return "type is left for a person";
  if (!isEditable(issue.file, editable)) return "file is outside the editable paths";
  if (!withinEffort(issue.effortMinutes, maxEffortMinutes)) return "effort is over the limit";
  if (skip.has(issue.key)) return "key is on the skip list";
  return undefined;
}

const effortRank = (issue) => issue.effortMinutes ?? Number.MAX_SAFE_INTEGER;

export function pickSafe(issues, { editable, skip = new Set(), maxEffortMinutes = 30 }) {
  const ordered = [...issues].sort((a, b) => effortRank(a) - effortRank(b) || byPlace(a, b));
  const passedOver = [];
  let chosen;
  for (const issue of ordered) {
    const reason = refusal(issue, { editable, skip, maxEffortMinutes });
    if (reason) passedOver.push({ key: issue.key, reason });
    else chosen ??= issue;
  }
  return { chosen, passedOver };
}

async function readBounded(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw new Error("SonarQube response is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function fetchSonarJson(url, { fetchImpl = fetch, token = process.env.SONAR_TOKEN, timeoutMs = 20_000 } = {}) {
  const target = new URL(url);
  const trusted = target.protocol === "https:" && target.host === "sonarcloud.io" && !target.username && !target.password;
  if (!trusted) throw new Error("refusing a URL that is not https://sonarcloud.io");
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const response = await fetchImpl(target.href, { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok || response.redirected) throw new Error(`SonarQube answered with status ${Number(response.status)}`);
  return JSON.parse(await readBounded(response));
}

// Without a token, a project we may not see also answers 200 with an empty list.
async function requireVisible(project, fetchJson) {
  const query = new URLSearchParams({ component: project });
  const hidden = "the project is not visible";
  let response;
  try {
    response = await fetchJson(`https://sonarcloud.io/api/components/show?${query}`);
  } catch (error) {
    throw new Error(hidden, { cause: error });
  }
  if (response?.component?.key !== project) throw new Error(hidden);
}

async function fromApi({ project, fetchJson }) {
  if (!project) throw new Error("no project key");
  const query = new URLSearchParams({ componentKeys: project, resolved: "false", ps: "100" });
  const response = await fetchJson(`https://sonarcloud.io/api/issues/search?${query}`);
  if (!Array.isArray(response?.issues)) throw new Error("unexpected answer");
  if (response.issues.length === 0) await requireVisible(project, fetchJson);
  const total = response.total ?? response.paging?.total;
  const note = total > response.issues.length ? "only the first page of issues was read" : "";
  return { issues: parseIssues(response), note };
}

async function fromCheck({ commit, github }) {
  if (!commit) throw new Error("no commit");
  const gate = await github.gate(commit);
  // A missing or unfinished check says nothing, so it must not look like "no issues".
  if (gate?.status !== "passed" && gate?.status !== "failed") throw new Error(`check is ${gate?.status ?? "missing"}`);
  if (!Array.isArray(gate.annotations)) throw new Error("unexpected answer");
  // An empty list here does not speak for older lines, and the reader must know that.
  return { issues: parseAnnotations(gate.annotations), note: "the check covers new code only" };
}

// The repository is already bound into `github`, so it is not needed separately here.
export async function fetchIssues({ project, commit, fetchJson = fetchSonarJson, github }) {
  const sources = [
    ["sonarqube-api", () => fromApi({ project, fetchJson })],
    ["github-check", () => fromCheck({ commit, github })],
  ];
  const notes = [];
  for (const [source, read] of sources) {
    try {
      const { issues, note } = await read();
      return { source, issues, note: [...notes, note].filter(Boolean).join("; ") };
    } catch (error) {
      notes.push(`${source}: ${redact(error?.message)}`);
    }
  }
  return { source: "none", issues: [], note: notes.join("; ") };
}
