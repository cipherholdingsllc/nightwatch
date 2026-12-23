// Acknowledged (fsync'd) local writes, the journal, the writer lock and the source tree identity.
import { randomInt } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, writeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "./summarize.mjs";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function writeSynced(file, contents, flag) {
  const fd = openSync(file, flag, 0o600);
  try {
    writeSync(fd, contents);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function syncDirectory(directory) {
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writeAtomic(file, contents) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeSynced(temporary, contents, "w");
  renameSync(temporary, file);
  syncDirectory(path.dirname(file));
}

/** Writes a result with its own digest, so a changed file is detected as stale. */
export function writeSealed(file, body) {
  const digest = sha256(JSON.stringify(body));
  writeAtomic(file, JSON.stringify({ digest, body }));
  return digest;
}

export function readSealed(file) {
  if (!existsSync(file)) return { state: "missing" };
  try {
    const { digest, body } = JSON.parse(readFileSync(file, "utf8"));
    return sha256(JSON.stringify(body)) === digest ? { state: "valid", digest, body } : { state: "stale" };
  } catch {
    return { state: "stale" };
  }
}

export function appendText(file, text) {
  writeSynced(file, text, "a");
}

export function appendLine(file, record) {
  appendText(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
}

/** Only a torn final record is discarded; damage anywhere else holds the run. */
export function readLines(file, { repair = false } = {}) {
  if (!existsSync(file)) return [];
  const content = readFileSync(file, "utf8");
  const complete = content.slice(0, content.lastIndexOf("\n") + 1);
  if (repair && complete.length !== content.length) truncateSync(file, Buffer.byteLength(complete));
  return complete
    .split("\n")
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`HOLD: journal record ${index + 1} is corrupt`);
      }
    });
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const LOCK_HELD = "HOLD: another writer holds this run (or the lock is unreadable)";

/** Removes the temporary files of dead processes; says whether another living one has its own. */
function anotherIsTaking(directory) {
  let found = false;
  for (const name of readdirSync(directory)) {
    const pid = Number(/^writer\.lock\.(\d+)\.new$/.exec(name)?.[1] ?? 0);
    if (pid === 0 || pid === process.pid) continue;
    if (isAlive(pid)) found = true;
    else rmSync(path.join(directory, name), { force: true });
  }
  return found;
}

function readLock(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

/** Only for the one process that is taking the lock. */
function takeLock(file, temporary) {
  const contents = readLock(file);
  if (contents !== null) {
    const holder = Number(contents);
    if (!Number.isInteger(holder) || holder <= 0 || isAlive(holder)) throw new Error(LOCK_HELD);
    rmSync(file, { force: true });
  }
  try {
    linkSync(temporary, file);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(LOCK_HELD, { cause: error });
  }
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// writer.lock.<pid>.new says that <pid> is taking the lock. Each process shows its file before it
// looks for others, so at most one goes on; the rest withdraw theirs and retry after a random wait.
// Only that one removes a dead holder's lock, then links its file (atomic, never overwrites).
export function acquireLock(directory) {
  const file = path.join(directory, "writer.lock");
  const temporary = `${file}.${process.pid}.new`;
  const deadline = Date.now() + 1000;
  for (;;) {
    rmSync(temporary, { force: true }); // a reused PID must not write into a file that is still linked
    try {
      writeSynced(temporary, String(process.pid), "wx");
      if (!anotherIsTaking(directory)) {
        takeLock(file, temporary);
        break;
      }
    } finally {
      rmSync(temporary, { force: true });
    }
    if (Date.now() >= deadline) throw new Error(LOCK_HELD);
    pause(randomInt(5, 50));
  }
  return () => {
    if (readLock(file) === String(process.pid)) rmSync(file, { force: true });
  };
}

const TREE = ["package.json", "package-lock.json", "src", "test"];

export function treeHash(base = root) {
  const entries = [];
  const visit = (relative) => {
    const absolute = path.join(base, relative);
    let children;
    try {
      children = readdirSync(absolute);
    } catch (error) {
      if (error.code !== "ENOTDIR") throw error;
      entries.push(`${relative}\0${sha256(readFileSync(absolute))}`);
      return;
    }
    for (const child of children.sort()) visit(`${relative}/${child}`);
  };
  for (const entry of TREE) if (existsSync(path.join(base, entry))) visit(entry);
  return sha256(entries.join("\n"));
}
