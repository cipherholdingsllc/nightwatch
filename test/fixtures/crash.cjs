// Pulls the plug: loaded with --require, it SIGKILLs its own process at a chosen fs.writeSync call.
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");

const at = Number(process.env.NIGHTWATCH_PLUG_AT ?? 0);
const mode = process.env.NIGHTWATCH_PLUG_MODE ?? "before";
const countFile = process.env.NIGHTWATCH_PLUG_COUNT;
const write = fs.writeSync;
const die = () => process.kill(process.pid, "SIGKILL");
let calls = 0;

function writeThenDie(fd, data, rest) {
  if (mode === "half") {
    const buffer = Buffer.from(data);
    write(fd, buffer, 0, Math.floor(buffer.length / 2));
  } else if (mode === "after") {
    write(fd, data, ...rest);
  }
  die();
}

fs.writeSync = (fd, data, ...rest) => {
  if (fd <= 2) return write(fd, data, ...rest);
  calls += 1;
  if (calls === at) writeThenDie(fd, data, rest);
  return write(fd, data, ...rest);
};
syncBuiltinESMExports(); // so that named ESM imports get the wrapper too

if (countFile) process.on("exit", () => fs.writeFileSync(countFile, String(calls)));
