// Standalone CI test-result summarizer: TAP (including `node --test`) and JUnit XML.
import { createHash } from "node:crypto";

export const MAX_INPUT_BYTES = 5 * 1024 * 1024;

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export function normalizeMessage(message) {
  return String(message)
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?/g, "<time>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/0x[0-9a-f]+/gi, "<hex>")
    .replace(/(?:file:\/\/)?(?:\/[\w.@~+-]+){2,}/g, (p) => `<path>/${p.slice(p.lastIndexOf("/") + 1)}`)
    .replace(/(?<!\d)\d+(\.\d+)?\s?(ms|s|seconds)\b/g, "<duration>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

const LINE_BREAK = /[\r\u2028\u2029]/;

// A name made of white space is one character: the last one at or after `from` that is not a line break
// and still leaves at least one more white-space character before the "(".
function blankName(beforeBracket, from) {
  for (let i = beforeBracket.length - 2; i >= from; i -= 1) {
    if (!LINE_BREAK.test(beforeBracket[i])) return beforeBracket[i];
  }
  return undefined;
}

// Splits `at name (location:line:column)` or `at location:line:column` in linear time.
// White-space-only names and a name "at" are deliberate: grouping depends on them.
export function parseFrame(line) {
  const trimmed = line.trimEnd();
  const body = trimmed.endsWith(")") ? trimmed.slice(0, -1) : trimmed;
  const position = body.split(/[\s()]/).pop();
  const parts = position.split(":");
  if (parts.length < 3 || !parts.slice(-2).every((part) => /^\d+$/.test(part))) return null;
  const location = parts.slice(0, -2).join(":");
  if (!location) return null;

  const prefix = body.slice(0, body.length - position.length);
  if (!prefix.endsWith("(")) {
    const word = prefix.trim();
    return word === "" || (word === "at" && /\s$/.test(prefix)) ? { name: undefined, location } : null;
  }
  const beforeBracket = prefix.slice(0, -1);
  if (!/\s$/.test(beforeBracket)) return null;
  const words = beforeBracket.trim();
  let name;
  if (words === "") name = blankName(beforeBracket, 0);
  else if (words === "at") {
    // "at" plus at least one white space comes before the blank name; without room for both, "at" is the name.
    const indent = beforeBracket.length - beforeBracket.trimStart().length;
    name = blankName(beforeBracket, indent + "at ".length) ?? words;
  } else name = /^at\s/.test(words) ? words.slice(2).trimStart() : words;
  return name === undefined || LINE_BREAK.test(name) ? null : { name, location };
}

// Project frames only: runtime internals and dependencies are dropped, as are line/column numbers.
export function projectFrames(stack) {
  const frames = [];
  for (const line of String(stack).split("\n")) {
    const frame = parseFrame(line);
    if (!frame || /node_modules|^node:/.test(frame.location)) continue;
    const file = frame.location.replace(/^file:\/\//, "").replace(/^.*\/(?=(src|test|lib)\/)/, "").replace(/^\/.*\//, "");
    frames.push(`${frame.name ?? "<anonymous>"} ${file}`);
    if (frames.length === 3) break;
  }
  return frames;
}

export function signatureOf({ testId, errorType, message, stack }) {
  const parts = [testId, errorType || "Error", normalizeMessage(message), projectFrames(stack ?? "")];
  return { signature: sha256(JSON.stringify(parts)).slice(0, 16), testId, errorType: parts[1], message: parts[2], frames: parts[3] };
}

function unquote(value) {
  const text = value.trim();
  if (text.length > 1 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  if (text.length > 1 && text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  return text;
}

// Reads the YAML diagnostic block that follows a result line. Only the keys used for grouping are read.
function readDiagnostics(lines, start, problems) {
  const open = /^(\s*)---\s*$/.exec(lines[start] ?? "");
  if (!open) return { next: start, data: {} };
  const indent = open[1].length;
  const data = {};
  let block;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "..." && line.length - line.trimStart().length === indent) return { next: i + 1, data };
    const depth = line.length - line.trimStart().length;
    if (block && (depth > indent || line.trim() === "")) {
      data[block].push(line.trim());
      continue;
    }
    block = undefined;
    // The value is cut off in code: `\s*(.*)` in one pattern can backtrack quadratically.
    const key = /^\s*([\w-]+):/.exec(line);
    if (!key || depth !== indent) continue;
    const value = line.slice(key[0].length).trimStart();
    if (/[\r\u2028\u2029]/.test(value)) continue;
    if (/^[|>]-?$/.test(value)) {
      block = key[1];
      data[block] = [];
    } else data[key[1]] = unquote(value);
  }
  problems.push("unterminated diagnostic block");
  return { next: lines.length, data };
}

const text = (value) => (Array.isArray(value) ? value.join("\n") : (value ?? ""));

function parseTap(input) {
  const lines = input.split("\n");
  const problems = [];
  const tests = [];
  const levels = new Map(); // indent -> { results, plan }
  const names = []; // names[indent] = current "# Subtest" title
  const level = (indent) => levels.get(indent) ?? levels.set(indent, { results: 0, plan: undefined }).get(indent);
  const childFailures = new Map(); // indent of parent -> whether a child below it failed
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    const subtest = /^# Subtest: (.*)$/.exec(body);
    const plan = /^1\.\.(\d+)$/.exec(body);
    const status = /^(not ok|ok)\b(?:\s+\d+)?(?:\s+-)?/.exec(body);
    const rest = status && body.slice(status[0].length).trimStart();
    const result = status && !/[\r\u2028\u2029]/.test(rest) ? [body, status[1], rest] : null;
    i += 1;
    if (subtest) {
      names[indent] = subtest[1];
      names.length = indent + 1;
    } else if (plan) {
      level(indent).plan = Number(plan[1]);
    } else if (result) {
      const directive = /(?<=\s)#\s*(SKIP|TODO)\b.*$/i.exec(result[2]);
      const name = directive ? result[2].slice(0, directive.index).trimEnd() : result[2];
      level(indent).results += 1;
      const diagnostics = readDiagnostics(lines, i, problems);
      i = diagnostics.next;
      const childIndents = [...levels.keys()].filter((key) => key > indent && levels.get(key).results > 0);
      const isParent = childIndents.length > 0;
      for (const key of childIndents) {
        const child = levels.get(key);
        if (child.plan !== undefined && child.plan !== child.results) problems.push("subtest plan does not match its results");
        levels.delete(key);
      }
      const failed = result[1] === "not ok" && !directive;
      const childFailed = childFailures.get(indent) === true;
      childFailures.delete(indent);
      for (const parent of names.slice(0, indent).keys()) if (failed && names[parent] !== undefined) childFailures.set(parent, true);
      // A parent is only counted when it failed by itself (for example a hook), not through a child.
      if (!isParent || (failed && !childFailed)) {
        const testId = [...names.slice(0, indent).filter((n) => n !== undefined), name].join(" > ");
        const data = diagnostics.data;
        const status = directive ? "skip" : failed ? "fail" : "pass";
        tests.push({
          testId,
          status,
          ...(status === "fail" ? { errorType: data.name || data.code || data.type || "Error", message: text(data.error ?? data.message), stack: text(data.stack) } : {}),
        });
      }
    } else if (/^Bail out!/.test(body)) {
      problems.push("bail out");
    }
  }
  const top = levels.get(0);
  if (!top || top.plan === undefined) problems.push("missing top-level plan");
  else if (top.plan !== top.results) problems.push("top-level plan does not match its results");
  return { format: "tap", tests, problems };
}

const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const decode = (value) =>
  value.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name) => {
    if (name[0] !== "#") return ENTITIES[name] ?? whole;
    const code = name[1] === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

function parseJUnit(input) {
  const problems = [];
  const tests = [];
  const stack = [];
  const token = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)|(<)/g;
  let current;
  let failure;
  let roots = 0;
  for (const match of input.matchAll(token)) {
    const [, cdata, closing, tag, rawAttributes, selfClosing, chars, stray] = match;
    if (stray) {
      problems.push("invalid XML markup");
      break;
    }
    if (cdata !== undefined || chars !== undefined) {
      if (failure) failure.stack += cdata ?? decode(chars);
      else if (stack.length === 0 && (cdata ?? chars).trim()) problems.push("text outside the root element");
      continue;
    }
    if (!tag) continue;
    if (closing) {
      if (stack.pop() !== tag) {
        problems.push("mismatched closing tag");
        break;
      }
    } else {
      if (stack.length === 0) roots += 1;
      const attributes = {};
      for (const a of rawAttributes.matchAll(/(?<![\w:.-])([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attributes[a[1]] = decode(a[2] ?? a[3]);
      if (tag === "testcase") {
        current = { testId: [attributes.classname, attributes.name].filter(Boolean).join(" > "), status: "pass" };
        tests.push(current);
      } else if ((tag === "failure" || tag === "error") && current) {
        current.status = "fail";
        current.errorType = attributes.type || "Error";
        current.message = attributes.message ?? "";
        current.stack = "";
        failure = current;
      } else if (tag === "skipped" && current) current.status = "skip";
      if (!selfClosing) stack.push(tag);
    }
    if (closing || selfClosing) {
      if (tag === "testcase") current = undefined;
      if (tag === "failure" || tag === "error") failure = undefined;
    }
  }
  if (stack.length > 0) problems.push("unclosed element");
  if (roots !== 1) problems.push("expected exactly one root element");
  return { format: "junit", tests, problems };
}

/** Returns a summary; bad input yields status "malformed" instead of an exception. */
export function summarize(input) {
  const source = String(input).replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  let parsed;
  if (Buffer.byteLength(source) > MAX_INPUT_BYTES) parsed = { format: "unknown", tests: [], problems: ["input exceeds size limit"] };
  else if (source.includes("\0") || source.includes("\uFFFD")) parsed = { format: "unknown", tests: [], problems: ["input is not clean text"] };
  else if (source.trimStart().startsWith("<")) parsed = parseJUnit(source);
  else parsed = parseTap(source);

  const counts = { total: parsed.tests.length, pass: 0, fail: 0, skip: 0 };
  const groups = new Map();
  for (const test of parsed.tests) {
    counts[test.status] += 1;
    if (test.status !== "fail") continue;
    const entry = signatureOf(test);
    const group = groups.get(entry.signature) ?? { ...entry, count: 0 };
    group.count += 1;
    groups.set(entry.signature, group);
  }
  return {
    status: parsed.problems.length > 0 ? "malformed" : "ok",
    format: parsed.format,
    counts,
    groups: [...groups.values()].sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature)),
    problems: [...new Set(parsed.problems)].slice(0, 10),
  };
}
