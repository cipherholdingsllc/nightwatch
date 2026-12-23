// Reproducible campaign cases: a seed regenerates the exact input and its ground truth.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256, summarize } from "./summarize.mjs";

export function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const seedFrom = (...parts) => Number.parseInt(sha256(parts.join("/")).slice(0, 8), 16);

export const TIMEZONES = ["UTC", "America/St_Johns", "Asia/Kathmandu", "Pacific/Chatham", "America/Los_Angeles"];
export const MUTATIONS = ["none", "none", "none", "truncate", "garbage", "nul", "unbalance"];

const FAMILIES = [
  ["AssertionError", (r) => `expected ${int(r, 9999)} to equal ${int(r, 9999)}`],
  ["TimeoutError", (r) => `operation timed out after ${int(r, 90000)}ms`],
  ["Error", (r) => `connect ECONNREFUSED on port ${int(r, 60000)}`],
  ["TypeError", (r) => `cannot read handle 0x${int(r, 1e6).toString(16)} of <undefined> & "null"`],
  ["RangeError", (r) => `lease expired at 2026-0${1 + int(r, 8)}-1${int(r, 9)}T0${int(r, 9)}:1${int(r, 9)}:00+05:45`],
  ["Error", (r) => `missing artifact /var/tmp/job-${int(r, 1e5)}/out/result.bin`],
];
const int = (random, max) => Math.floor(random() * max);

function shuffle(items, random) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = int(random, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function buildRecords({ seed, size }) {
  const random = prng(seed);
  const families = shuffle(FAMILIES, random).slice(0, 1 + int(random, FAMILIES.length));
  const records = [];
  for (let i = 0; i < size; i += 1) {
    const roll = random();
    if (roll < 0.2) {
      const f = int(random, families.length);
      // Repeated runs of one failing test share an id while their volatile details differ.
      records.push({
        name: `case family ${f}`,
        status: "fail",
        family: f,
        errorType: families[f][0],
        message: families[f][1](random),
        stack: `at step${f} (/home/ci/build-${int(random, 1e6)}/src/mod${f}.js:${1 + int(random, 500)}:${1 + int(random, 80)})\nat run (node:internal/x:1:1)`,
      });
    } else records.push({ name: `case ${i}`, status: roll < 0.25 ? "skip" : "pass" });
  }
  return records;
}

const escapeXml = (value) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const quoteYaml = (value) => `'${value.replace(/'/g, "''")}'`;

export function render(records, format) {
  if (format === "junit") {
    const body = records.map((r) => {
      const open = `  <testcase classname="suite" name="${escapeXml(r.name)}"`;
      if (r.status === "pass") return `${open}/>`;
      if (r.status === "skip") return `${open}><skipped/></testcase>`;
      return `${open}><failure type="${r.errorType}" message="${escapeXml(r.message)}">${escapeXml(r.stack)}</failure></testcase>`;
    });
    return `<?xml version="1.0"?>\n<testsuites><testsuite name="s">\n${body.join("\n")}\n</testsuite></testsuites>\n`;
  }
  const body = records.map((r, i) => {
    const name = `suite > ${r.name}`;
    if (r.status === "pass") return `ok ${i + 1} - ${name}`;
    if (r.status === "skip") return `ok ${i + 1} - ${name} # SKIP`;
    const stack = r.stack.split("\n").map((l) => `    ${l}`).join("\n");
    return `not ok ${i + 1} - ${name}\n  ---\n  name: ${quoteYaml(r.errorType)}\n  error: ${quoteYaml(r.message)}\n  stack: |-\n${stack}\n  ...`;
  });
  return `TAP version 13\n${body.join("\n")}\n1..${records.length}\n`;
}

export function mutate(input, mutation, seed) {
  const random = prng(seed ^ 0xa5a5a5a5);
  if (mutation === "truncate") {
    // Always cut into or before the closing plan/tag so the report is genuinely incomplete.
    const trailer = input.trimEnd().lastIndexOf(input.startsWith("<") ? "</testsuites>" : "\n1..") + 2;
    return input.slice(0, 1 + int(random, trailer));
  }
  if (mutation === "garbage") {
    const at = int(random, input.length);
    return `${input.slice(0, at)}\uFFFD\uFFFD<<${input.slice(at)}`;
  }
  if (mutation === "nul") return `${input}\0`;
  if (mutation === "unbalance") return input.startsWith("<") ? input.replace("</testsuite>", "") : input.replace(/\n1\.\.\d+\n$/, `\n1..${1e7}\n`);
  return input;
}

export function caseSpec(campaignSeed, job, index, maxSize) {
  const seed = seedFrom(campaignSeed, job, index);
  const random = prng(seed);
  return {
    seed,
    size: 1 + int(random, maxSize),
    format: random() < 0.5 ? "tap" : "junit",
    mutation: MUTATIONS[int(random, MUTATIONS.length)],
    tz: TIMEZONES[int(random, TIMEZONES.length)],
  };
}

const shape = (summary) => JSON.stringify([summary.counts, summary.groups.map((g) => [g.signature, g.count]).sort()]);

export function checkInput(spec, input) {
  const records = buildRecords(spec);
  const failures = [];
  const expect = (check, ok, detail) => ok || failures.push({ check, detail });
  const first = summarize(input);
  if (spec.mutation !== "none") {
    expect("malformed-is-flagged", first.status === "malformed", `${spec.format} ${spec.mutation} input was accepted`);
    return failures;
  }
  expect("well-formed-is-ok", first.status === "ok", first.problems.join("; "));
  const truth = { total: records.length, pass: 0, fail: 0, skip: 0 };
  for (const record of records) truth[record.status] += 1;
  expect("counts", JSON.stringify(first.counts) === JSON.stringify(truth), "counts differ from generated truth");
  const families = new Set(records.filter((r) => r.status === "fail").map((r) => r.family));
  expect("group-count", first.groups.length === families.size, "noisy repeats split, or distinct failures merged");
  const reordered = summarize(render(shuffle(records, prng(spec.seed + 1)), spec.format));
  expect("order-invariance", shape(reordered) === shape(first), "groups change with test order");
  expect("repeat-determinism", shape(summarize(input)) === shape(first), "groups change between runs");
  const zone = process.env.TZ;
  process.env.TZ = spec.tz === "UTC" ? "Asia/Kathmandu" : "UTC";
  const elsewhere = summarize(input);
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
  expect("timezone-invariance", shape(elsewhere) === shape(first), "groups change with timezone");
  return failures;
}

export const caseInput = (spec) => mutate(render(buildRecords(spec), spec.format), spec.mutation, spec.seed);

/** Runs one case through a real file round trip. */
export async function runCase(spec, directory) {
  const file = path.join(directory, `input-${spec.seed}.txt`);
  const input = caseInput(spec);
  await writeFile(file, input);
  const stored = await readFile(file, "utf8");
  let failures;
  try {
    failures = checkInput(spec, stored);
  } catch (error) {
    failures = [{ check: "no-throw", detail: `parser threw ${error.name}` }];
  }
  return { spec, inputSha256: sha256(input), bytes: Buffer.byteLength(input), failures };
}
