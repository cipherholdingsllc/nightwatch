// Bounded, shell-free commands for everything that touches the outside world.
import { spawn } from "node:child_process";
import os from "node:os";
import { fileURLToPath } from "node:url";

/** Started in front of long-running programs, so that they die when we do. */
export const LEASH = fileURLToPath(new URL("leash.mjs", import.meta.url));

const KILL_AFTER_MS = 3000;
const DRAIN_MS = 1000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_TEXT = 2000;
const ENV_NAMES = ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "PATH", "TMPDIR", "SSL_CERT_FILE"];

// An unterminated key block is redacted to the end: half a key is still a secret.
const CREDENTIALS = [
  /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /(?:gh[pousr]_|github_pat_)\w{6,}/g,
  /\bBearer\s+[\w.~+/=-]{6,}/gi,
  /\bsk-[\w-]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
];

export function cleanEnv(extra = {}, source = process.env) {
  const kept = ENV_NAMES.filter((name) => source[name] !== undefined).map((name) => [name, source[name]]);
  return { ...Object.fromEntries(kept), ...extra };
}

export const hasCredential = (text) => CREDENTIALS.some((pattern) => String(text).search(pattern) >= 0);

export function redact(text, { root, limit = MAX_TEXT } = {}) {
  let clean = String(text);
  for (const pattern of CREDENTIALS) clean = clean.replaceAll(pattern, "<credential>");
  // The root usually lies inside the home directory, so it is replaced first.
  const places = [[root, "<root>"], [os.homedir(), "<home>"], [process.env.HOME, "<home>"]];
  for (const [directory, placeholder] of places) {
    if (directory?.length > 1) clean = clean.replaceAll(directory, placeholder);
  }
  return clean.slice(0, limit);
}

/** Signals a detached child together with everything it started. */
export function killGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has already gone.
  }
}

function collect(stream, maxBytes) {
  const chunks = [];
  let size = 0;
  let truncated = false;
  stream.on("data", (chunk) => {
    const kept = chunk.subarray(0, Math.max(0, maxBytes - size));
    if (kept.length < chunk.length) truncated = true;
    chunks.push(kept);
    size += kept.length;
  });
  stream.on("error", () => {
    // A broken pipe only ends the capture; the exit code still decides.
  });
  return () => ({ text: Buffer.concat(chunks).toString("utf8"), truncated });
}

/** Enforces the time limit and the abort signal on a child's whole process group. */
function supervise(child, { timeoutMs, signal }) {
  const state = { stopped: false, timedOut: false };
  let hardKill;
  let drain;
  // A process that left the group may still hold a pipe open; stop waiting for it.
  const abandon = () => {
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const escalate = () => {
    killGroup(child.pid, "SIGKILL");
    drain = setTimeout(abandon, DRAIN_MS);
  };
  const terminate = () => {
    if (state.stopped) return;
    state.stopped = true;
    killGroup(child.pid, "SIGTERM");
    hardKill = setTimeout(escalate, KILL_AFTER_MS);
  };
  const timer = setTimeout(() => {
    state.timedOut = !state.stopped;
    terminate();
  }, timeoutMs);
  signal?.addEventListener("abort", terminate, { once: true });
  const release = () => {
    clearTimeout(timer);
    clearTimeout(hardKill);
    clearTimeout(drain);
    signal?.removeEventListener("abort", terminate);
    // Members that ignored SIGTERM must not outlive the call.
    if (state.stopped) killGroup(child.pid, "SIGKILL");
  };
  return { state, release };
}

const notStarted = (reason) => ({ code: -1, stdout: "", stderr: redact(reason), timedOut: false, truncated: false, durationMs: 0 });

export function runCommand(command, args = [], { cwd, env = cleanEnv(), input, timeoutMs = 120_000, maxBytes = MAX_BYTES, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(notStarted("aborted before start"));
      return;
    }
    const started = performance.now();
    let child;
    try {
      child = spawn(command, args, { cwd, env, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      resolve(notStarted(error.message));
      return;
    }
    child.on("error", (error) => {
      if (!child.pid) resolve(notStarted(error.message));
    });
    if (!child.pid) return;
    const out = collect(child.stdout, maxBytes);
    const err = collect(child.stderr, maxBytes);
    const { state, release } = supervise(child, { timeoutMs, signal });
    child.on("close", (code) => {
      release();
      const stdout = out();
      const stderr = err();
      resolve({
        // A stopped command never counts as success, whatever it exited with.
        code: state.stopped ? -1 : (code ?? -1),
        stdout: stdout.text,
        stderr: stderr.text,
        timedOut: state.timedOut,
        truncated: stdout.truncated || stderr.truncated,
        durationMs: Math.round(performance.now() - started),
      });
    });
    child.stdin.on("error", () => {
      // The program may exit without reading its input.
    });
    child.stdin.end(input);
  });
}
