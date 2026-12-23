// File names from the command line are untrusted: they may only reach files inside one folder.
import { realpathSync } from "node:fs";
import path from "node:path";

/** The real path of `name`, resolved against `folder`; refuses anything that leads out of it, also through a link. */
export function insideFolder(folder, name) {
  const base = realpathSync.native(folder);
  // Not normalised first: the operating system follows a link before it applies a ".." after it.
  const file = realpathSync.native(path.isAbsolute(name) ? name : base + path.sep + name);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep; // the root directory already ends with one
  if (file === base || !file.startsWith(prefix)) throw new Error("the file must lie inside the folder you run this from");
  return file;
}
