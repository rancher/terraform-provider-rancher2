import { Buffer } from "node:buffer";

const C_ESCAPES = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/**
 * Decodes a git C-quoted path ("a/x\"y.txt", "a/caf\303\251") to its UTF-8 text.
 * @param {string} quoted Path including the surrounding double quotes.
 * @returns {string|null} Null when the value is not a well-formed quoted path.
 */
export function unquoteGitPath(quoted) {
  if (quoted.length < 2 || !quoted.startsWith('"') || !quoted.endsWith('"')) {
    return null;
  }
  const bytes = [];
  const body = quoted.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = body[i + 1];
    const octal = body.slice(i + 1, i + 4);
    if (/^[0-7]{3}$/.test(octal)) {
      bytes.push(parseInt(octal, 8));
      i += 3;
    } else if (next in C_ESCAPES) {
      bytes.push(C_ESCAPES[next]);
      i += 1;
    } else {
      return null;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Returns a path as git printed it, decoded when git C-quoted it (names with quotes,
 * backslashes, tabs, or newlines are quoted even with core.quotepath=false).
 * @param {string} name
 * @returns {string}
 */
export function decodeGitPath(name) {
  return name.startsWith('"') ? (unquoteGitPath(name) ?? name) : name;
}
