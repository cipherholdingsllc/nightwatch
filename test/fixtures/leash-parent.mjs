// Starts a leashed program that ignores SIGTERM, then waits to be killed. Both end by themselves in time.
import { spawn } from "node:child_process";
import { LEASH } from "../../src/process.mjs";

const [pidFile] = process.argv.slice(2);
const program = `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 15000);`;
spawn(process.execPath, [LEASH, process.execPath, "-e", program], { stdio: "ignore" });
setTimeout(() => {}, 15_000);
