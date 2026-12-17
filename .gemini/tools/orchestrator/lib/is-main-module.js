import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reports whether the module identified by metaUrl is the process entry point.
 * Compares canonical real paths so invocation through symlinked directories
 * (e.g. `.agents/tools/orchestrator -> ../.gemini/tools/orchestrator`), relative paths, or a script
 * path without the `.js` extension still resolves to the same file. ESM
 * `import.meta.url` is always the real path, so a plain string or basename
 * comparison against `process.argv[1]` is unreliable.
 * Dependency-free so scripts that run before `npm ci` can use it.
 * @param {string} metaUrl - The caller's `import.meta.url`
 * @param {string} [argv1=process.argv[1]] - The entry script path
 * @returns {boolean}
 */
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) {
    return false;
  }
  try {
    // Resolve the entry the same way Node does (adds `.js` when the path has no extension).
    const entry = createRequire(metaUrl).resolve(path.resolve(argv1));
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
