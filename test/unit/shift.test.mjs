import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { exitCodeFor, restartDecision, runShift } from "../../src/shift.mjs";
import { appendLine, readLines } from "../../src/state.mjs";

const HOUR = 3_600_000;
const NOW = 10 * HOUR;

test("restart, wait or give up", () => {
  const table = [
    [[], "restart", 0],
    [[NOW], "wait", 2000],
    [[NOW - 2000], "restart", 0],
    [[NOW - 5000, NOW], "wait", 10_000],
    [[NOW - 9000, NOW - 4000], "wait", 6000],
    [[NOW - 9000, NOW - 5000, NOW], "wait", 30_000],
    [[NOW - 9000, NOW - 6000, NOW - 3000, NOW], "give-up", 0],
    [[NOW - HOUR, NOW - 6000, NOW - 3000, NOW], "wait", 30_000],
  ];
  for (const [history, action, waitMs] of table) assert.deepEqual(restartDecision(history, NOW), { action, waitMs }, JSON.stringify(history));
});

test("the result of a shift decides the exit code", () => {
  const table = [["done", 0], ["stopped", 0], ["not-clean", 1], ["gave-up", 2]];
  for (const [status, code] of table) assert.equal(exitCodeFor({ status }), code, status);
});

const WAITS = 'process.on("disconnect", () => process.exit(0));';

function setup(t, scripts) {
  const runDir = mkdtempSync(path.join(os.tmpdir(), "shift-"));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  mkdirSync(path.join(runDir, "state"));
  const commands = Object.fromEntries(Object.entries(scripts).map(([name, source]) => {
    const file = path.join(runDir, `${name}.mjs`);
    writeFileSync(file, source);
    return [name, () => [file]];
  }));
  let time = NOW;
  const waits = [];
  const clock = {
    now: () => time,
    async sleep(ms) {
      waits.push(ms);
      time += ms;
    },
  };
  const records = () => readLines(path.join(runDir, "state/shift.jsonl"));
  const options = { runDir, commands, clock, print: () => {}, pollMs: 50 };
  return { runDir, options, waits, records };
}

const of = (records, type, child) => records.filter((r) => r.type === type && r.child === child);

async function until(condition) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "condition was not reached");
    await delay(20);
  }
}

test("a normal end of each child starts nothing again", async (t) => {
  const { options, records } = setup(t, { night: "", crew: "" });
  assert.deepEqual(await runShift(options), { status: "done" });
  for (const child of ["night", "crew"]) {
    assert.equal(of(records(), "child.started", child).length, 1);
    assert.equal(of(records(), "child.ended", child)[0].code, 0);
  }
});

test("a child that keeps crashing is retried three times, then everything stops", async (t) => {
  const { options, records, waits } = setup(t, { night: "process.exit(3);", crew: WAITS });
  assert.deepEqual(await runShift(options), { status: "gave-up" });
  assert.deepEqual(waits, [2000, 10_000, 30_000]);
  assert.deepEqual(of(records(), "child.started", "night").map((r) => r.segment), [1, 2, 3, 4]);
  assert.equal(of(records(), "gave.up", "night")[0].code, 3);
  assert.equal(of(records(), "child.started", "crew").length, 1);
  assert.equal(of(records(), "child.ended", "crew").length, 1);
});

test("a child killed by a signal is started again", async (t) => {
  const once = `
    import { existsSync, writeFileSync } from "node:fs";
    const marker = new URL("./marker", import.meta.url);
    if (!existsSync(marker)) {
      writeFileSync(marker, "");
      process.kill(process.pid, "SIGKILL");
    }`;
  const { options, records } = setup(t, { night: once });
  assert.deepEqual(await runShift(options), { status: "done" });
  assert.deepEqual(of(records(), "child.ended", "night").map((r) => r.signal), ["SIGKILL", null]);
});

test("stopping the shift closes the channel and restarts nothing", async (t) => {
  const { options, records } = setup(t, { night: WAITS, crew: WAITS });
  const controller = new AbortController();
  const running = runShift({ ...options, signal: controller.signal });
  await until(() => records().length === 2);
  controller.abort();
  assert.deepEqual(await running, { status: "stopped" });
  assert.equal(records().filter((r) => r.type === "child.started").length, 2);
  assert.equal(records().filter((r) => r.type === "child.ended").length, 2);
});

test("a child that ignores the channel and SIGTERM is killed", async (t) => {
  const stubborn = `
    import { writeFileSync } from "node:fs";
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    writeFileSync(new URL("./ready", import.meta.url), "");`;
  const { options, records, runDir } = setup(t, { night: stubborn });
  const controller = new AbortController();
  const running = runShift({ ...options, signal: controller.signal, graces: { disconnectMs: 100, killMs: 100 } });
  await until(() => existsSync(path.join(runDir, "ready")));
  controller.abort();
  await running;
  assert.equal(of(records(), "child.ended", "night")[0].signal, "SIGKILL");
});

test("a complete run is refused before anything starts", async (t) => {
  const { options, records, runDir } = setup(t, { night: "" });
  appendLine(path.join(runDir, "state/receipts.jsonl"), { type: "stop", status: "COMPLETE", segment: 1 });
  await assert.rejects(runShift(options), /already complete/);
  assert.deepEqual(records(), []);
});

/** A child script that appends one record to a file of the run and ends. */
const appends = (file, record, after = "") => `
  import { appendFileSync, mkdirSync } from "node:fs";
  mkdirSync(new URL("./repairs", import.meta.url), { recursive: true });
  appendFileSync(new URL("./${file}", import.meta.url), ${JSON.stringify(`${JSON.stringify(record)}\n`)});
  ${after}`;

function completeRun(runDir, ...ledger) {
  appendLine(path.join(runDir, "state/receipts.jsonl"), { type: "stop", status: "COMPLETE", segment: 1 });
  mkdirSync(path.join(runDir, "repairs"));
  for (const record of ledger) appendLine(path.join(runDir, "repairs/ledger.jsonl"), record);
}

test("a complete run with an open repair starts only the crew", async (t) => {
  const { options, records, runDir } = setup(t, { night: "", crew: "" });
  completeRun(runDir, { type: "repair.picked", repairId: "r001" });
  // The night's records are too thin to be judged, so it is not shown to be clean.
  assert.deepEqual(await runShift(options), { status: "not-clean" });
  assert.deepEqual(records().filter((r) => r.type === "child.started").map((r) => r.child), ["crew"]);
});

test("a complete run whose repairs are all closed is refused", async (t) => {
  const { options, records, runDir } = setup(t, { night: "", crew: "" });
  completeRun(runDir, { type: "repair.picked", repairId: "r001" }, { type: "repair.closed", repairId: "r001" });
  await assert.rejects(runShift(options), /already complete/);
  assert.deepEqual(records(), []);
});

test("a night that ends NOT CLEAN is the shift's result and is not started again", async (t) => {
  const night = appends("state/receipts.jsonl", { type: "stop", status: "COMPLETE", segment: 1 }, "process.exitCode = 1;");
  const { options, records } = setup(t, { night });
  assert.deepEqual(await runShift(options), { status: "not-clean" });
  assert.equal(of(records(), "child.started", "night").length, 1);
});

test("a crew stopped by a signal from outside is started again", async (t) => {
  const crew = `
    import { appendFileSync, existsSync, mkdirSync } from "node:fs";
    mkdirSync(new URL("./repairs", import.meta.url), { recursive: true });
    const ledger = new URL("./repairs/ledger.jsonl", import.meta.url);
    const reason = existsSync(ledger) ? "time is up" : "stopped by signal";
    appendFileSync(ledger, JSON.stringify({ type: "crew.stopped", reason }) + "\\n");`;
  const { options, records } = setup(t, { crew });
  await runShift(options);
  assert.deepEqual(of(records(), "child.ended", "crew").map((r) => r.code), [0, 0]);
});

test("a crew that fails without writing is not ended by an earlier crew.stopped", async (t) => {
  for (const reason of ["time is up", "stopped by signal"]) {
    const { options, records, runDir } = setup(t, { crew: "process.exit(1);" });
    mkdirSync(path.join(runDir, "repairs"));
    appendLine(path.join(runDir, "repairs/ledger.jsonl"), { type: "crew.stopped", reason });
    assert.deepEqual(await runShift(options), { status: "gave-up" }, reason);
    assert.equal(of(records(), "child.started", "crew").length, 4, reason);
  }
});

test("a night that fails without writing is not ended by an earlier stop", async (t) => {
  const { options, records, runDir } = setup(t, { night: "process.exit(1);" });
  appendLine(path.join(runDir, "state/receipts.jsonl"), { type: "stop", status: "PARTIAL", segment: 1, stoppedBySignal: false });
  assert.deepEqual(await runShift(options), { status: "gave-up" });
  assert.equal(of(records(), "child.started", "night").length, 4);
});

test("an earlier stop by signal does not restart a crew that exits with 0", async (t) => {
  const { options, records, runDir } = setup(t, { crew: "" });
  mkdirSync(path.join(runDir, "repairs"));
  appendLine(path.join(runDir, "repairs/ledger.jsonl"), { type: "crew.stopped", reason: "stopped by signal" });
  await runShift(options);
  assert.equal(of(records(), "child.started", "crew").length, 1);
});

test("a crew that records its stop and exits with 1 is not started again", async (t) => {
  const crew = appends("repairs/ledger.jsonl", { type: "crew.stopped", reason: "time is up" }, "process.exitCode = 1;");
  const { options, records } = setup(t, { crew });
  await runShift(options);
  assert.deepEqual(of(records(), "child.ended", "crew").map((r) => r.code), [1]);
});

test("a resumed shift does not start beside a child of the old one", async (t) => {
  const { options, records, runDir } = setup(t, { night: "" });
  // This test process stands in for the old child: it is certainly alive and must not be signalled.
  appendLine(path.join(runDir, "state/shift.jsonl"), { type: "child.started", child: "night", segment: 1, pid: process.pid });
  await assert.rejects(runShift({ ...options, graces: { oldChildMs: 60 } }), /HOLD/);
  assert.equal(records().length, 1);
});
