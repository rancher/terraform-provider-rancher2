#!/usr/bin/env node
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reports whether the module identified by metaUrl is the process entry point.
 * Compares canonical real paths so invocation through symlinked directories
 * (e.g. `.agents/skills -> ../.gemini/skills`), relative paths, or a script
 * path without the `.js` extension still resolves to the same file. ESM
 * `import.meta.url` is always the real path, so a plain string or basename
 * comparison against `process.argv[1]` is unreliable.
 * @param {string} metaUrl - The caller's `import.meta.url`
 * @returns {boolean}
 */
export function isMainModule(metaUrl) {
  if (!process.argv[1]) {
    return false;
  }
  try {
    // Resolve the entry the same way Node does (adds `.js` when the path has no extension).
    const entry = createRequire(metaUrl).resolve(path.resolve(process.argv[1]));
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: is-main-module.js

Shared entry-point detection for the codebase-search scripts. This module is imported by
the other scripts and performs no action itself.

Options:
  -h, --help                   Show this help message
`);
}

if (isMainModule(import.meta.url)) {
  printHelp();
}
