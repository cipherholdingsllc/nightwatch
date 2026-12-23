// File names from the command line are untrusted: they may only reach files inside one folder.
import { realpathSync } from "node:fs";
import path from "node:path";

const REFUSED = "the file must lie inside the folder you run this from";

// Not normalised first: the operating system follows a link before it applies a ".." after it.
const realFrom = (base, name) => realpathSync.native(path.isAbsolute(name) ? name : base + path.sep + name);

const liesBelow = (base, file) => {
  const prefix = base.endsWith(path.sep) ? base : base + path.sep; // the root directory already ends with one
  return file !== base && file.startsWith(prefix);
};

/** The real path of `name`, resolved against `folder`; refuses anything that leads out of it, also through a link. */
export function insideFolder(folder, name) {
  const base = realpathSync.native(folder);
  const file = realFrom(base, name);
  if (!liesBelow(base, file)) throw new Error(REFUSED);
  return file;
}

/** For a name that does not exist: refuses it unless its parent is `folder` or lies inside it. A missing parent throws ENOENT. */
export function requireParentInside(folder, name) {
  const base = realpathSync.native(folder);
  const parent = realFrom(base, path.dirname(name));
  if (parent !== base && !liesBelow(base, parent)) throw new Error(REFUSED);
}
