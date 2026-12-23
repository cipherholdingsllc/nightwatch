// Pure judgement of a proposed patch. Anything it cannot read is refused.
import { compareText, isEditable } from "./issues.mjs";
import { hasCredential } from "./process.mjs";

const ALLOWED_STATUS = new Set([" M", "M ", "MM", " A", "A ", "AM", "??"]);
const SILENCERS = /NOSONAR|eslint-disable|@ts-ignore|@ts-nocheck|istanbul ignore|c8 ignore|node:coverage/i;
const DANGEROUS_MODULE = /["'`]node:(?:child_process|net|https?|vm)\b/;
const DYNAMIC_CODE = /\beval\s*\(|\bnew\s+Function\b|\bgetBuiltinModule\b/;
const STATIC_IMPORTS = [/(?:^|[\s}*])from\s*["']([^"']*)["']/g, /\bimport\s*["']([^"']*)["']/g];
const LOADER_CALL = /\b(?:import|require)\s*\(\s*(?:["'`]([^"'`]*)["'`]\s*\))?/g;

const HEADER_REFUSALS = [
  [/^(?:rename|copy) (?:from|to) /, "renames and copies are not allowed"],
  [/^deleted file mode /, "deletions are not allowed"],
  [/^(?:old mode|new mode) /, "mode changes are not allowed"],
  [/^(?:new file mode|index \S+) 120000/, "symbolic links are not allowed"],
  [/^new file mode (?!100644|120000)/, "mode changes are not allowed"],
  [/^index \S+ 160000/, "submodules are not allowed"],
  [/^(?:Binary files |GIT binary patch)/, "binary files are not allowed"],
];

function statusReason(code) {
  if (code.includes("R") || code.includes("C")) return "renames and copies are not allowed";
  if (code.includes("D")) return "deletions are not allowed";
  return ALLOWED_STATUS.has(code) ? undefined : "unsupported change in git status";
}

function parseStatus(status, reasons) {
  const fields = status.split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < fields.length; i += 1) {
    const code = fields[i].slice(0, 2);
    files.push(fields[i].slice(3));
    const reason = statusReason(code);
    if (reason) reasons.add(reason);
    // A rename or copy is followed by its origin path.
    if (code.includes("R") || code.includes("C")) {
      i += 1;
      files.push(fields[i] ?? "");
    }
  }
  return files;
}

// Without renames both sides name the same file; quoted or unusual names do not survive this check.
function headerPath(line) {
  const rest = line.slice("diff --git ".length);
  const file = rest.slice(2, 2 + (rest.length - 5) / 2);
  return rest === ["a/", file, " b/", file].join("") ? file : undefined;
}

function readHeader(line, reasons) {
  for (const [pattern, reason] of HEADER_REFUSALS) {
    if (pattern.test(line)) reasons.add(reason);
  }
}

function readHunkLine(line, patch) {
  if (line.startsWith("+")) patch.added.push(line.slice(1));
  else if (line.startsWith("-")) patch.removed += 1;
  else if (line !== "" && !line.startsWith(" ") && !line.startsWith("@@") && !line.startsWith("\\")) patch.reasons.add("unreadable diff");
}

function parseDiff(diff, reasons) {
  const patch = { files: [], added: [], removed: 0, reasons };
  let section = "none";
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      section = "header";
      const file = headerPath(line);
      if (file === undefined) reasons.add("unreadable path in diff");
      else patch.files.push(file);
    } else if (section !== "none" && line.startsWith("@@")) section = "hunk";
    else if (section === "hunk") readHunkLine(line, patch);
    else if (section === "header") readHeader(line, reasons);
    else if (line !== "") reasons.add("unreadable diff");
  }
  return patch;
}

// Only relative files and node: built-ins may be imported; bare names are packages or unprefixed built-ins.
const allowedSpecifier = (name) => name !== undefined && !name.includes("${") && (name.startsWith("./") || name.startsWith("../") || name.startsWith("node:"));

function addsImport(line) {
  const patterns = [...STATIC_IMPORTS, LOADER_CALL];
  return patterns.some((pattern) => [...line.matchAll(pattern)].some((match) => !allowedSpecifier(match[1])));
}

const LINE_CHECKS = [
  [(line) => SILENCERS.test(line), "an added line silences a checker"],
  [hasCredential, "an added line contains a credential"],
  [(line) => DANGEROUS_MODULE.test(line) || DYNAMIC_CODE.test(line) || addsImport(line), "an added line brings in a package, process, network or dynamic code"],
];

function checkLines(lines, reasons) {
  for (const [matches, reason] of LINE_CHECKS) {
    if (lines.some((line) => matches(line))) reasons.add(reason);
  }
}

// Status and diff must describe the same files, or part of the change would go unjudged.
function checkAgreement(listed, shown, reasons) {
  const inStatus = new Set(listed);
  const inDiff = new Set(shown);
  if (listed.some((f) => !inDiff.has(f)) || shown.some((f) => !inStatus.has(f))) reasons.add("git status and the diff disagree");
}

export function inspectPatch({ status, diff, editable, maxFiles = 3, maxLines = 220 }) {
  const reasons = new Set();
  const listed = parseStatus(String(status ?? ""), reasons);
  const patch = parseDiff(String(diff ?? ""), reasons);
  const files = [...new Set([...listed, ...patch.files])].sort(compareText);
  const added = patch.added.length;
  const { removed } = patch;
  if (files.length === 0 || patch.files.length === 0) reasons.add("empty patch");
  if (files.some((file) => !isEditable(file, editable))) reasons.add("a path is outside the editable paths");
  if (files.length > maxFiles) reasons.add("too many files");
  if (added + removed > maxLines) reasons.add("too many changed lines");
  checkAgreement(listed, patch.files, reasons);
  checkLines(patch.added, reasons);
  return { ok: reasons.size === 0, reasons: [...reasons], files, added, removed };
}
