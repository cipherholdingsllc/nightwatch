// File names from the command line are untrusted: they may only reach files inside one folder.
import { realpathSync } from "node:fs";
import path from "node:path";

/** The real path of `name`, resolved against `folder`; refuses anything that leads out of it, also through a link. */
export function insideFolder(folder, name) {
  const base = realpathSync(folder);
  const file = realpathSync(path.resolve(base, name));
  if (!file.startsWith(base + path.sep)) throw new Error("the file must lie inside the folder you run this from");
  return file;
}
