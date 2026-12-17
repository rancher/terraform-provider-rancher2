import fs from "node:fs";
import path from "node:path";

/** Symbolic links followed through dangling links before giving up, as the kernel's limit does. */
const MAX_LINK_HOPS = 40;

/**
 * Resolves a path that the product map names and rejects one outside the repository root. The
 * map is repository data, so a path in it must not make the tool read or write files elsewhere.
 * Symbolic links are followed: the real path of the target (or of its nearest existing ancestor,
 * for a file the tool is about to create) must be inside the real path of the root. A dangling
 * link is followed to where it points, because writing to it would create its target.
 * @param {string} root - Repository root
 * @param {string} base - Directory the path is relative to
 * @param {string} rel - Path from the map
 * @param {string} what - What the path names, for the error message
 * @returns {string} The resolved path
 */
export function insideRoot(root, base, rel, what) {
  const resolved = path.resolve(base, rel);
  const fromRoot = path.relative(realPath(root), realPath(resolved));
  if (
    fromRoot === ".." ||
    fromRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(fromRoot)
  ) {
    throw new Error(
      `the product map's ${what} ${rel} is outside the repository root ${root}`,
    );
  }
  return resolved;
}

/**
 * Returns the real path of p, resolving symbolic links in its nearest existing ancestor when p
 * does not exist yet. A dangling symbolic link on the way is replaced by its target, so the result
 * is where a write would land. The filesystem root always exists, so the walk ends.
 * @param {string} p - An absolute path
 * @returns {string}
 */
export function realPath(p) {
  const rest = [];
  let current = p;
  let hops = 0;
  while (!fs.existsSync(current)) {
    if (isSymlink(current)) {
      hops += 1;
      if (hops > MAX_LINK_HOPS) {
        throw new Error(
          `cannot resolve ${p}: too many levels of symbolic links`,
        );
      }
      current = path.resolve(path.dirname(current), fs.readlinkSync(current));
      continue;
    }
    rest.unshift(path.basename(current));
    current = path.dirname(current);
  }
  return path.join(fs.realpathSync(current), ...rest);
}

/**
 * Reports whether p itself is a symbolic link. A missing path, or one under a regular file
 * (ENOTDIR), is not.
 * @param {string} p
 * @returns {boolean}
 */
function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
