// node src/leash.mjs <program> [args...]
// Runs a program in its own process group and never lets it outlive whoever started the leash.
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { killGroup } from "./process.mjs";

const WATCH_MS = 250;
const ORPHAN_KILL_AFTER_MS = 2000;
// Callers SIGKILL the leash soon after their SIGTERM (Omega after 1.5 s), and a dead leash cannot pass that on.
const STOPPED_KILL_AFTER_MS = 1000;
const CANNOT_START = 127;

function cannotStart(program) {
  process.stderr.write(`leash: cannot start ${path.basename(program ?? "(no program)")}\n`);
  process.exitCode = CANNOT_START;
}

function launch(program, args) {
  try {
    return spawn(program, args, { stdio: "inherit", detached: true });
  } catch {
    // Reported by the caller as a program that cannot be started.
    return undefined;
  }
}

function main([program, ...args]) {
  const parent = process.ppid;
  let child;
  let hardKill;
  const terminate = (killAfterMs) => {
    killGroup(child?.pid, "SIGTERM");
    hardKill ??= setTimeout(() => killGroup(child?.pid, "SIGKILL"), killAfterMs);
  };
  // Installed before the start, so no signal can take the leash down without its group.
  process.on("SIGTERM", () => terminate(STOPPED_KILL_AFTER_MS));
  process.on("SIGINT", () => killGroup(child?.pid, "SIGINT"));

  child = program ? launch(program, args) : undefined;
  if (!child) {
    cannotStart(program);
    return;
  }
  // A new parent process ID means the one that started us is gone.
  const watch = setInterval(() => {
    if (process.ppid !== parent) terminate(ORPHAN_KILL_AFTER_MS);
  }, WATCH_MS);
  child.on("error", () => {
    if (child.pid) return;
    clearInterval(watch);
    cannotStart(program);
  });
  child.on("exit", (code, signal) => {
    // Whatever the program left running in its group goes with it.
    killGroup(child.pid, "SIGKILL");
    process.exit(code ?? 128 + os.constants.signals[signal]);
  });
}

main(process.argv.slice(2));
