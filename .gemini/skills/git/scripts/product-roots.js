#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Last-resort product roots used only when a repository has neither a
 * configured `project.productPaths` in `.gemini/settings.json` nor any
 * detectable Go source directories.
 */
export const DEFAULT_PRODUCT_ROOTS = ["internal/"];

/**
 * Top-level directories that hold Go code but are never product code.
 */
export const NON_PRODUCT_DIRS = new Set([
  "bin",
  "build",
  "dist",
  "doc",
  "docs",
  "example",
  "examples",
  "hack",
  "node_modules",
  "plans",
  "script",
  "scripts",
  "test",
  "testdata",
  "tests",
  "third_party",
  "tools",
  "vendor",
  "website",
]);

const MAX_DETECTION_DEPTH = 4;

/**
 * Reports whether a directory contains a `.go` file within maxDepth levels.
 * @param {string} dir
 * @param {number} depth
 * @returns {boolean}
 */
function containsGoSource(dir, depth = 0) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".go")) {
      return true;
    }
  }
  if (depth >= MAX_DETECTION_DEPTH) {
    return false;
  }
  for (const entry of entries) {
    if (
      entry.isDirectory() &&
      !entry.name.startsWith(".") &&
      entry.name !== "node_modules"
    ) {
      if (containsGoSource(path.join(dir, entry.name), depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Detects product roots from the repository layout: every top-level, non-hidden
 * directory containing Go sources, excluding well-known non-product directories
 * (tests, examples, docs, tooling, vendored code), plus root-level Go source files
 * (for example a provider's `main.go` entrypoint). Directories are returned with a
 * trailing slash; root-level files are returned as exact paths, which
 * `fileAffectsProduct` matches exactly.
 * @param {string} repoRoot
 * @returns {Array<string>} Sorted roots (empty when none found)
 */
export function detectProductRoots(repoRoot) {
  let entries;
  try {
    entries = fs.readdirSync(repoRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = entries
    .filter(
      (e) =>
        e.isDirectory() &&
        !e.name.startsWith(".") &&
        !NON_PRODUCT_DIRS.has(e.name.toLowerCase()),
    )
    .filter((e) => containsGoSource(path.join(repoRoot, e.name)))
    .map((e) => `${e.name}/`);
  const rootGoFiles = entries
    .filter(
      (e) => e.isFile() && !e.name.startsWith(".") && e.name.endsWith(".go"),
    )
    .map((e) => e.name);
  return [...dirs, ...rootGoFiles].sort();
}

/**
 * Reads `project.productPaths` from `<repoRoot>/.gemini/settings.json`.
 * @param {string} repoRoot
 * @returns {Array<string>|null} Configured roots, or null when unset/invalid
 */
export function readConfiguredProductRoots(repoRoot) {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(repoRoot, ".gemini", "settings.json"), "utf8"),
    );
    const paths = parsed?.project?.productPaths;
    if (
      Array.isArray(paths) &&
      paths.length > 0 &&
      paths.every((p) => typeof p === "string" && p.trim())
    ) {
      return paths;
    }
  } catch {
    // Missing or unparseable settings fall through to detection.
  }
  return null;
}

/**
 * Resolves product roots for a repository: configured `project.productPaths`
 * first, then layout detection, then DEFAULT_PRODUCT_ROOTS.
 * @param {string} repoRoot
 * @returns {{roots: Array<string>, source: 'settings'|'detected'|'default'}}
 */
export function resolveProductRoots(repoRoot) {
  const configured = readConfiguredProductRoots(repoRoot);
  if (configured) {
    return { roots: configured, source: "settings" };
  }
  const detected = detectProductRoots(repoRoot);
  if (detected.length > 0) {
    return { roots: detected, source: "detected" };
  }
  return { roots: [...DEFAULT_PRODUCT_ROOTS], source: "default" };
}

/**
 * Checks whether a relative file path belongs to product code.
 * @param {string} filePath - Path to evaluate
 * @param {Array<string>} [productRoots] - Product directory roots
 * @returns {boolean}
 */
export function fileAffectsProduct(
  filePath,
  productRoots = DEFAULT_PRODUCT_ROOTS,
) {
  if (!filePath) {
    return false;
  }
  const normalized = filePath.replace(/^[./]+/, "");
  for (const root of productRoots) {
    const cleanRoot = root.replace(/^[./]+/, "");
    const dirRoot = cleanRoot.endsWith("/") ? cleanRoot : `${cleanRoot}/`;
    if (
      normalized === cleanRoot.replace(/\/+$/, "") ||
      normalized.startsWith(dirRoot)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: product-roots.js [repo_root]

Prints the product roots used by commit validation (feat/fix and breaking
changes are only allowed when product files change) and where they came from.

Resolution order:
  1. project.productPaths in <repo_root>/.gemini/settings.json
  2. Top-level directories containing Go sources (excluding tests, examples,
     docs, tooling, and vendored code), plus root-level .go files
  3. ${JSON.stringify(DEFAULT_PRODUCT_ROOTS)}

Arguments:
  repo_root                    Repository root (default: current directory)

Options:
  -h, --help                   Show this help message
`);
}

/**
 * Reports whether this module is the process entry point, resolving symlinks
 * (e.g. `.agents/skills -> ../.gemini/skills`) on both sides.
 * @returns {boolean}
 */
function isMain() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    printHelp();
  } else {
    const root = path.resolve(args[0] || process.cwd());
    const { roots, source } = resolveProductRoots(root);
    console.log(`${source}: ${roots.join(" ")}`);
  }
}
