#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_PRODUCT_ROOTS,
  detectProductRoots,
} from "../../skills/git/scripts/product-roots.js";
import { isMainModule } from "../../skills/git/scripts/is-main-module.js";

const execFileAsync = promisify(execFile);

export const USAGE = `
Usage: gemini-dir-update.js [options] <source-path>

Updates or installs the .gemini platform directory in the current repository from
an up-to-date source location, performing all necessary migration and contract steps.

Besides copying .gemini, the update:
  - removes any nested .gemini/.gemini directory
  - removes entries whose type changed (file <-> directory) before copying
  - prunes only stale files that a previous sync installed, as recorded in
    .gemini/.platform-manifest.json (written on every sync; commit it). Other
    target-only files under .gemini belong to the repository and are kept
  - preserves the target's project.productPaths (or seeds a legacy repo-specific
    DEFAULT_PRODUCT_ROOTS customization) in .gemini/settings.json
  - mirrors the source .agents symlinks so Antigravity (agy) finds the platform
  - warns when installed files are ignored by Git in the target
  - adds missing make targets (acc delegates to testacc when present); targets
    defined in included makefiles count as present
  - formats with Prettier, then applies the target's own ESLint config (eslint --fix)

Arguments:
  <source-path>             Path to source .gemini directory or repository containing .gemini

Options:
  -s, --source <path>       Explicit path to source .gemini directory
  -t, --target <path>       Target repository root (default: the Git top-level of the
                            current directory, or of INIT_CWD under 'npm run update';
                            without --target the default must contain .git)
      --skip-install        Skip dependency installation (npm ci && install-sdk)
      --skip-validation     Skip validation checks after installation
      --dry-run             Simulate updates without modifying files
  -h, --help                Show this help message

Examples:
  node .gemini/tools/sync/gemini-dir-update.js /path/to/canonical-repo/.gemini
  node .gemini/tools/sync/gemini-dir-update.js --source /path/to/canonical-repo
  ./gemini-dir-update.js /path/to/canonical-repo/.gemini
`.trim();

export const REQUIRED_MAKE_TARGETS = [
  "build",
  "unit",
  "acc",
  "test",
  "lint",
  "fmt",
];

/** ESLint flat-config file names that mark a target repository as ESLint-managed. */
export const ESLINT_CONFIG_FILES = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
];

/** Entries of the source `.agents` directory that are local-only and never synced. */
export const AGENTS_LOCAL_ENTRIES = new Set(["node_modules", "tmp"]);

/**
 * SHA-256 digests of every version of an obsolete platform file that this platform shipped. A copy
 * whose bytes match one was installed by a sync from before the manifest existed, so it can be
 * removed without a manifest entry; any other content may be the user's and is kept.
 */
export const SHIPPED_OBSOLETE_DIGESTS = new Map([
  [
    ".gemini/agents/quality_assurance.toml",
    new Set([
      "2631e62ca955540d016d282037be60a36b27544a635199691d99f9e40c35dc64",
      "09d8819173114c28c0bfafaafc0ad2aa9c4850afc7d6d934030deef58c7a5799",
    ]),
  ],
]);

/**
 * Reports whether a path is a regular file whose content matches a shipped version of it.
 * @param {string} fullPath
 * @param {string} relPath - Path relative to the target root
 * @param {Map<string, Set<string>>} [digests]
 * @returns {Promise<boolean>}
 */
export async function matchesShippedContent(
  fullPath,
  relPath,
  digests = SHIPPED_OBSOLETE_DIGESTS,
) {
  const known = digests.get(relPath);
  const stat = known ? await lstatOrNull(fullPath) : null;
  if (!stat || !stat.isFile()) {
    return false;
  }
  const digest = crypto
    .createHash("sha256")
    .update(await fs.readFile(fullPath))
    .digest("hex");
  return known.has(digest);
}

export const OBSOLETE_TARGET_ARTIFACTS = [
  ".boilerplate-sync.json",
  "agent-scripts",
  "docs/development",
  "compile-docs.js",
  "docs/docs-compiled.json",
  "cleanup-data.js",
  "update-action-versions.sh",
  "update-modules.sh",
  "run-in-nix.sh",
  // During a sync, pruneStaleEntries already removes this file when the previous manifest records
  // it. cleanObsoleteFiles still lists it so that a direct call removes a manifest-owned copy, and
  // so that an unrecorded copy (no manifest, or a user-owned file) is reported instead of ignored.
  ".gemini/agents/quality_assurance.toml",
];

/**
 * Checks if a file or directory exists.
 * @param {string} p
 * @returns {Promise<boolean>}
 */
export async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      return false;
    }
    throw err;
  }
}

/**
 * Parses command-line arguments for gemini-dir-update.
 * @param {Array<string>} rawArgs
 * @returns {object} Parsed options
 */
export function parseArgs(rawArgs = []) {
  const options = {
    source: "",
    target: "",
    skipInstall: false,
    skipValidation: false,
    dryRun: false,
    help: false,
    error: null,
  };

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];

    if (arg === "-h" || arg === "--help") {
      options.help = true;
      return options;
    }

    if (arg === "--skip-install") {
      options.skipInstall = true;
      continue;
    }

    if (arg === "--skip-validation") {
      options.skipValidation = true;
      continue;
    }

    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }

    if (
      arg === "-s" ||
      arg === "--source" ||
      arg.startsWith("-s=") ||
      arg.startsWith("--source=")
    ) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith("-")) {
        val = rawArgs[++i];
      }
      if (!val.trim()) {
        options.error = `Option '${arg}' requires a directory path.`;
        return options;
      }
      options.source = val.trim();
      continue;
    }

    if (
      arg === "-t" ||
      arg === "--target" ||
      arg.startsWith("-t=") ||
      arg.startsWith("--target=")
    ) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith("-")) {
        val = rawArgs[++i];
      }
      if (!val.trim()) {
        options.error = `Option '${arg}' requires a directory path.`;
        return options;
      }
      options.target = val.trim();
      continue;
    }

    if (arg.startsWith("-")) {
      options.error = `Unknown option: '${arg}'`;
      return options;
    }

    if (!options.source) {
      options.source = arg.trim();
    } else {
      options.error = `Unexpected positional argument: '${arg}'`;
      return options;
    }
  }

  if (!options.help && !options.source) {
    options.error = "Source .gemini directory path is required.";
  }

  return options;
}

/**
 * Resolves and validates the source .gemini directory.
 * @param {string} sourceInput
 * @returns {Promise<string>} Absolute path to valid source .gemini directory
 */
export async function resolveSourceGemini(sourceInput) {
  if (!sourceInput || !sourceInput.trim()) {
    throw new Error("Source .gemini directory path is required.");
  }

  const resolved = path.resolve(process.cwd(), sourceInput.trim());
  if (!(await pathExists(resolved))) {
    throw new Error(`Source path does not exist: '${resolved}'`);
  }

  const stat = await fs.stat(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Source path is not a directory: '${resolved}'`);
  }

  let targetDir = resolved;
  const subGemini = path.join(resolved, ".gemini");
  if (path.basename(resolved) !== ".gemini" && (await pathExists(subGemini))) {
    const subStat = await fs.stat(subGemini);
    if (subStat.isDirectory()) {
      targetDir = subGemini;
    }
  }

  // Verify that directory contains key platform files
  const keyFiles = ["package.json", "system.md"];
  for (const file of keyFiles) {
    const filePath = path.join(targetDir, file);
    if (!(await pathExists(filePath))) {
      throw new Error(
        `Source directory does not appear to be a valid .gemini directory: '${targetDir}'. Missing expected platform file: ${file}.`,
      );
    }
    const fileStat = await fs.stat(filePath);
    if (!fileStat.isFile()) {
      throw new Error(
        `Source directory does not appear to be a valid .gemini directory: '${targetDir}'. Expected '${file}' to be a regular file.`,
      );
    }
  }

  // Verify that directory contains expected platform subdirectories
  const keyDirs = ["skills", "tools"];
  for (const dir of keyDirs) {
    const dirPath = path.join(targetDir, dir);
    if (!(await pathExists(dirPath))) {
      throw new Error(
        `Source directory does not appear to be a valid .gemini directory: '${targetDir}'. Missing expected platform directory: ${dir}.`,
      );
    }
    const dirStat = await fs.stat(dirPath);
    if (!dirStat.isDirectory()) {
      throw new Error(
        `Source directory does not appear to be a valid .gemini directory: '${targetDir}'. Expected '${dir}' to be a directory.`,
      );
    }
  }

  return targetDir;
}

/**
 * Throws unless `root` is an existing directory.
 * @param {string} root
 * @returns {Promise<void>}
 */
async function assertTargetDirectory(root) {
  if (!(await pathExists(root))) {
    throw new Error(`Target repository root does not exist: '${root}'`);
  }

  const stat = await fs.stat(root);
  if (!stat.isDirectory()) {
    throw new Error(`Target repository root is not a directory: '${root}'`);
  }
}

/**
 * Resolves and validates the target repository root.
 *
 * An explicit `--target` is used as given. Otherwise the starting directory is INIT_CWD when the
 * script runs through `npm run update` (npm_lifecycle_event === 'update'), else the current working
 * directory; a trailing `.gemini` is stripped and the Git top-level of that directory is used. A
 * stale INIT_CWD outside the npm script is ignored, and a default that is not a Git repository root
 * is refused so the sync never writes into a subdirectory or an unrelated tree.
 * @param {string} [targetInput]
 * @param {object} [options]
 * @param {object} [options.env=process.env]
 * @param {string} [options.cwd=process.cwd()]
 * @param {Function} [options.runCmd=execFileAsync]
 * @returns {Promise<string>} Absolute path to target repository root
 */
export async function resolveTargetRoot(
  targetInput,
  { env = process.env, cwd = process.cwd(), runCmd = execFileAsync } = {},
) {
  if (targetInput && targetInput.trim()) {
    const root = path.resolve(cwd, targetInput.trim());
    await assertTargetDirectory(root);
    return root;
  }

  let startDir =
    env.npm_lifecycle_event === "update" && env.INIT_CWD ? env.INIT_CWD : cwd;
  if (path.basename(startDir) === ".gemini") {
    startDir = path.dirname(startDir);
  }
  await assertTargetDirectory(startDir);

  let root = startDir;
  try {
    const { stdout } = await runCmd("git", ["rev-parse", "--show-toplevel"], {
      cwd: startDir,
    });
    if (stdout && stdout.trim()) {
      root = stdout.trim();
    }
  } catch {
    // Not inside a Git work tree; the .git check below reports it
  }

  if (!(await pathExists(path.join(root, ".git")))) {
    throw new Error(
      `Target '${root}' is not a Git repository root (no .git found). ` +
        "Run from inside the target repository or pass --target <path>.",
    );
  }

  return root;
}

/**
 * Strips obsolete compile-docs.js invocations from a package.json test script,
 * preserving valid commands separated by &&, ||, or ;.
 * @param {string} scriptText
 * @returns {string}
 */
export function stripCompileDocsScript(scriptText) {
  if (!scriptText || !scriptText.includes("compile-docs.js")) {
    return scriptText;
  }
  const tokens = scriptText.split(/\s*(&&|\|\||;)\s*/);
  const remaining = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const cmd = tokens[i].trim();
    const sep = tokens[i + 1];
    if (cmd && !/(?:^|\s|\/|\.)compile-docs\.js\b/.test(cmd)) {
      remaining.push({ cmd, sep });
    }
  }

  if (remaining.length === 0) {
    return "";
  }

  let result = "";
  for (let j = 0; j < remaining.length; j++) {
    const item = remaining[j];
    result += item.cmd;
    if (j < remaining.length - 1) {
      const separator = item.sep || "&&";
      result += ` ${separator} `;
    }
  }
  return result.trim();
}

/**
 * Removes obsolete boilerplate sync and legacy agent files from the target repository.
 *
 * An obsolete path is deleted only when the previous sync's manifest proves the platform owns it:
 * the path, or every file under it, is recorded there (and a directory must contain at least one
 * recorded file). Anything else may be user-owned and is kept with a warning. The manifest records
 * only files inside `.gemini/`, so obsolete paths at the target root (outside `.gemini/`) can never
 * be proven owned: they are always kept and listed together in one note per sync instead of one
 * warning each. Without a usable manifest (first install or a pre-manifest sync), an obsolete
 * `.gemini/` file is removed only when its content matches a version the platform shipped
 * (`SHIPPED_OBSOLETE_DIGESTS`); everything else is kept with a warning.
 * @param {string} targetRoot
 * @param {object} [options]
 * @param {boolean} [options.dryRun=false]
 * @param {Function} [options.log=console.log]
 * @param {Set<string>|null} [options.managed] - Files installed by the previous sync (relative to the
 *   target .gemini), or null when there is none. When omitted, the manifest on disk is read; callers
 *   that already rewrote it must pass the previous one.
 * @param {Array<string>} [options.skipped] - Receives obsolete paths kept as possibly user-owned
 * @param {Array<string>} [options.alreadyPruned] - Paths relative to the target root that the sync
 *   already pruned; skipped so a dry run, which leaves them on disk, does not report them twice
 * @param {Map<string, Set<string>>} [options.shippedDigests] - Digests of shipped obsolete files
 * @returns {Promise<string[]>} List of cleaned file/directory paths relative to target root
 */
export async function cleanObsoleteFiles(
  targetRoot,
  {
    dryRun = false,
    log = console.log,
    managed = undefined,
    skipped = [],
    alreadyPruned = [],
    shippedDigests = SHIPPED_OBSOLETE_DIGESTS,
  } = {},
) {
  const cleaned = [];
  const pruned = new Set(alreadyPruned);
  // Obsolete paths kept by this call (the caller's `skipped` array may hold earlier entries).
  const keptHere = new Set();
  const previous =
    managed === undefined
      ? await readPlatformManifest(path.join(targetRoot, ".gemini"), { log })
      : managed;
  const owned = manifestRootPaths(previous);
  // Root-level legacy paths that exist; the manifest cannot vouch for them (see above).
  const legacyRootPaths = [];

  for (const relPath of OBSOLETE_TARGET_ARTIFACTS) {
    const fullPath = path.join(targetRoot, relPath);
    if (pruned.has(relPath) || !(await lstatOrNull(fullPath))) {
      continue;
    }
    if (!relPath.startsWith(".gemini/")) {
      skipped.push(relPath);
      keptHere.add(relPath);
      legacyRootPaths.push(relPath);
      continue;
    }
    const unmanaged = await listUnmanagedFiles(fullPath, relPath, owned);
    const provenOwned =
      (unmanaged.length === 0 &&
        (owned.has(relPath) || hasOwnedDescendant(owned, relPath))) ||
      (await matchesShippedContent(fullPath, relPath, shippedDigests));
    if (provenOwned) {
      cleaned.push(relPath);
      log(`🧹 [Clean] Removing obsolete artifact: ${relPath}`);
      if (!dryRun) {
        await fs.rm(fullPath, { recursive: true, force: true });
      }
      continue;
    }
    skipped.push(relPath);
    keptHere.add(relPath);
    const reason = !previous
      ? `no usable ${PLATFORM_MANIFEST} from a previous sync`
      : unmanaged.length > 0
        ? `${unmanaged.length} file(s) not recorded in ${PLATFORM_MANIFEST}, e.g. ${unmanaged[0]}`
        : `not recorded in ${PLATFORM_MANIFEST}`;
    log(
      `⚠️ [Clean] Skipping possibly user-owned path: ${relPath} (${reason}). ` +
        "If it is a leftover platform file, remove it by hand.",
    );
  }
  if (legacyRootPaths.length > 0) {
    log(
      `ℹ️ [Clean] Kept legacy paths that older platform versions created outside .gemini/: ${legacyRootPaths.join(", ")}. ` +
        "They may be your own files, so they are never removed automatically; delete any you no longer use.",
    );
  }

  // Check target root package.json if it references compile-docs.js
  const pkgPath = path.join(targetRoot, "package.json");
  if (await pathExists(pkgPath)) {
    const rawPkg = await fs.readFile(pkgPath, "utf8");
    if (rawPkg.includes("compile-docs.js")) {
      let pkg;
      try {
        pkg = JSON.parse(rawPkg);
      } catch (err) {
        if (err instanceof SyntaxError) {
          log(
            `⚠️ [Clean] Warning: host package.json contains malformed JSON; skipping script modification`,
          );
          return cleaned;
        }
        throw err;
      }

      if (
        pkg &&
        pkg.scripts &&
        typeof pkg.scripts.test === "string" &&
        pkg.scripts.test.includes("compile-docs.js")
      ) {
        if (keptHere.has("compile-docs.js")) {
          // The script still exists and may be user-owned, so the test script that runs it stays valid.
          log(
            `⚠️ [Clean] Keeping compile-docs.js in root package.json test script because compile-docs.js was kept. ` +
              "Remove both by hand if they are leftover platform files.",
          );
          return cleaned;
        }
        log(
          `🧹 [Clean] Stripping compile-docs.js from root package.json test script`,
        );
        cleaned.push("package.json:scripts.test");
        if (!dryRun) {
          const newTest = stripCompileDocsScript(pkg.scripts.test);
          if (!newTest) {
            delete pkg.scripts.test;
          } else {
            pkg.scripts.test = newTest;
          }
          await fs.writeFile(
            pkgPath,
            JSON.stringify(pkg, null, 2) + "\n",
            "utf8",
          );
        }
      }
    }
  }

  return cleaned;
}

/** Name of the manifest (inside the target .gemini) listing the files installed by the previous sync. */
export const PLATFORM_MANIFEST = ".platform-manifest.json";

/** Env templates that are shared like other files, matching the .gitignore exceptions. */
const ENV_TEMPLATE_FILE = /^\.env[._-](?:example|sample|template)$/;

/**
 * Python environment and cache directory names that are local at any depth
 * (for example .gemini/tools/<tool>/.venv). They are machine-specific and never synced.
 */
export const LOCAL_DIR_NAMES = new Set([
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  "htmlcov",
]);

/**
 * Determines if a relative path inside .gemini is local or transient.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isLocalOrExcluded(relPath) {
  if (!relPath || relPath === ".") {
    return false;
  }
  // The directory walkers pass POSIX paths and the fs.cp filter passes native ones (`a\b` on
  // Windows), so split on both separators.
  const parts = relPath.split(/[\\/]/);
  const topDir = parts[0];
  const base = parts[parts.length - 1];
  return (
    topDir === "node_modules" ||
    topDir === "tmp" ||
    topDir === ".git" ||
    topDir === ".gemini" ||
    topDir.startsWith(".tmp-") ||
    relPath === PLATFORM_MANIFEST ||
    parts.some((part) => LOCAL_DIR_NAMES.has(part)) ||
    base === ".coverage" ||
    base.endsWith(".log") ||
    // Local env files (`.env`, `.env.local`, `.env-prod`, `.env_local`) stay put; the templates
    // are shared, as in .gitignore.
    (/^\.env(?:[._-]|$)/.test(base) && !ENV_TEMPLATE_FILE.test(base)) ||
    relPath === ".env"
  );
}

/**
 * Lists the files (non-directory entries, including symlinks) a sync copies from the source .gemini.
 * @param {string} sourceGemini
 * @returns {Promise<Array<string>>} Sorted POSIX paths relative to the source .gemini
 */
export async function listSourceFiles(sourceGemini) {
  const files = [];
  const walk = async (dir, rel) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isLocalOrExcluded(entryRel)) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), entryRel);
      } else {
        files.push(entryRel);
      }
    }
  };
  await walk(sourceGemini, "");
  return files.sort();
}

/**
 * Reads the list of files installed by the previous sync.
 * @param {string} targetGemini
 * @param {object} [options]
 * @returns {Promise<Set<string>|null>} The installed paths, or null when there is no usable manifest
 */
export async function readPlatformManifest(
  targetGemini,
  { log = console.log } = {},
) {
  const manifestPath = path.join(targetGemini, PLATFORM_MANIFEST);
  let raw;
  try {
    raw = await fs.readFile(manifestPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      Array.isArray(parsed.files) &&
      parsed.files.every((f) => typeof f === "string")
    ) {
      return new Set(parsed.files);
    }
  } catch {
    // reported below
  }
  log(
    `⚠️ [Sync] Ignoring malformed ${PLATFORM_MANIFEST}; no target-only entries will be pruned this run`,
  );
  return null;
}

/**
 * Writes the list of files installed by this sync, so the next sync knows which entries it owns.
 * @param {string} targetGemini
 * @param {Array<string>} files - POSIX paths relative to the target .gemini
 * @returns {Promise<void>}
 */
export async function writePlatformManifest(targetGemini, files) {
  const content = { files: [...files].sort() };
  await fs.writeFile(
    path.join(targetGemini, PLATFORM_MANIFEST),
    JSON.stringify(content, null, 2) + "\n",
    "utf8",
  );
}

/**
 * Returns lstat for a path, or null when it does not exist.
 * @param {string} p
 * @returns {Promise<import('node:fs').Stats|null>}
 */
async function lstatOrNull(p) {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

/**
 * Maps manifest entries (relative to the target .gemini) to POSIX paths relative to the target root.
 * Entries that are absolute or contain `..` segments are ignored, so the manifest can only vouch for
 * files inside `.gemini/`.
 * @param {Set<string>|null} managed
 * @returns {Set<string>}
 */
function manifestRootPaths(managed) {
  const owned = new Set();
  for (const file of managed ?? []) {
    if (
      !file ||
      path.posix.isAbsolute(file) ||
      file.split("/").includes("..")
    ) {
      continue;
    }
    owned.add(path.posix.normalize(`.gemini/${file}`));
  }
  return owned;
}

/**
 * Checks whether a directory is an ancestor of at least one owned path.
 * @param {Set<string>|null} owned - POSIX paths relative to the same root as `relDir`
 * @param {string} relDir
 * @returns {boolean}
 */
function hasOwnedDescendant(owned, relDir) {
  const prefix = `${relDir}/`;
  for (const file of owned ?? []) {
    if (file.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Lists the files (non-directory entries, symlinks included and not followed) at or under `fullPath`
 * that are not in `owned`. Nothing is excluded, so local files such as `.env` or `*.log` count as
 * unmanaged and protect the tree that holds them.
 * @param {string} fullPath
 * @param {string} relPath - POSIX path of `fullPath` relative to the root `owned` is keyed by
 * @param {Set<string>} owned
 * @returns {Promise<Array<string>>}
 */
async function listUnmanagedFiles(fullPath, relPath, owned) {
  const stat = await lstatOrNull(fullPath);
  if (!stat) {
    return [];
  }
  if (!stat.isDirectory()) {
    return owned.has(relPath) ? [] : [relPath];
  }
  const unmanaged = [];
  for (const entry of await fs.readdir(fullPath, { withFileTypes: true })) {
    unmanaged.push(
      ...(await listUnmanagedFiles(
        path.join(fullPath, entry.name),
        `${relPath}/${entry.name}`,
        owned,
      )),
    );
  }
  return unmanaged;
}

/**
 * Removes target entries whose type (directory vs. non-directory) differs from the source entry at
 * the same path. `fs.cp` cannot overwrite a directory with a file or a file with a directory, so
 * this runs before the copy. Local and transient entries are never touched.
 *
 * A conflicting target entry is removed only when every file in it is listed in `managed`. A target
 * directory that holds no files is removed only when `managed` lists a file under it (a previous
 * sync created it). Otherwise nothing is removed and the sync fails with an error naming the
 * entries, because the copy could not proceed without deleting user data.
 * @param {string} sourceGemini
 * @param {string} targetGemini
 * @param {object} [options]
 * @param {boolean} [options.dryRun=false]
 * @param {Function} [options.log=console.log]
 * @param {Set<string>|null} [options.managed=null] - Files installed by the previous sync
 * @returns {Promise<Array<string>>} Removed paths relative to the target .gemini
 */
export async function pruneTypeConflicts(
  sourceGemini,
  targetGemini,
  { dryRun = false, log = console.log, managed = null } = {},
) {
  const conflicts = [];
  const walk = async (rel) => {
    const entries = await fs.readdir(
      rel ? path.join(sourceGemini, rel) : sourceGemini,
      { withFileTypes: true },
    );
    for (const entry of entries) {
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isLocalOrExcluded(entryRel)) {
        continue;
      }
      const targetStat = await lstatOrNull(path.join(targetGemini, entryRel));
      if (!targetStat) {
        continue;
      }
      const sourceIsDir = entry.isDirectory();
      if (sourceIsDir !== targetStat.isDirectory()) {
        conflicts.push({ rel: entryRel, sourceIsDir });
      } else if (sourceIsDir) {
        await walk(entryRel);
      }
    }
  };
  await walk("");

  // Check every conflict before removing any, so a refusal leaves the target untouched
  const owned = managed ?? new Set();
  const blocked = [];
  for (const { rel, sourceIsDir } of conflicts) {
    const fullPath = path.join(targetGemini, rel);
    const unmanaged = await listUnmanagedFiles(fullPath, rel, owned);
    if (unmanaged.length > 0) {
      blocked.push({ rel, unmanaged });
    } else if (!sourceIsDir && !hasOwnedDescendant(owned, rel)) {
      // A directory with no files that no previous sync installed into was created downstream;
      // keep it, as pruneStaleEntries keeps empty user directories.
      blocked.push({
        rel,
        unmanaged: [`${rel}/ (empty directory not created by a previous sync)`],
      });
    }
  }
  if (blocked.length > 0) {
    const details = blocked
      .map(({ rel, unmanaged }) => {
        const sample = unmanaged.slice(0, 3).join(", ");
        const more =
          unmanaged.length > 3 ? `, ... (+${unmanaged.length - 3} more)` : "";
        return `${rel} (${sample}${more})`;
      })
      .join("; ");
    throw new Error(
      `Cannot replace target .gemini entries whose type changed (file <-> directory) because they hold files ` +
        `or directories not installed by a previous sync (not in ${PLATFORM_MANIFEST}): ${details}. ` +
        `Paths are relative to ${targetGemini}. ` +
        (managed
          ? ""
          : `No ${PLATFORM_MANIFEST} from a previous sync was found, so no file there can be proven to be a platform file. `) +
        "Move or remove them by hand, then rerun the update.",
    );
  }

  const removed = [];
  for (const { rel, sourceIsDir } of conflicts) {
    const kind = sourceIsDir
      ? "file replaced by directory"
      : "directory replaced by file";
    log(`🗑️ [Sync] Removing ${kind}: ${rel}`);
    removed.push(rel);
    if (!dryRun) {
      await fs.rm(path.join(targetGemini, rel), {
        recursive: true,
        force: true,
      });
    }
  }
  return removed;
}

/**
 * Recursively prunes stale entries from targetGemini that no longer exist in sourceGemini.
 * Only files listed in `managed` (the previous sync's manifest) are deleted; any other target-only
 * file is owned by the downstream repository and kept. Directories left empty by pruning are removed.
 * Preserves local and transient entries (node_modules, tmp, .git, .env, *.log, .tmp-*).
 * Type conflicts are handled by pruneTypeConflicts and skipped here.
 * @param {string} sourceGemini
 * @param {string} currentDir
 * @param {string} [relPrefix='']
 * @param {object} [options]
 * @param {Set<string>|null} [options.managed=null] - Paths installed by the previous sync
 * @returns {Promise<{pruned: Array<string>, kept: Array<string>}>}
 */
export async function pruneStaleEntries(
  sourceGemini,
  currentDir,
  relPrefix = "",
  {
    dryRun = false,
    log = console.log,
    managed = null,
    result = { pruned: [], kept: [] },
  } = {},
) {
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      return result;
    }
    throw err;
  }

  for (const entry of entries) {
    const entryRelPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (isLocalOrExcluded(entryRelPath)) {
      continue;
    }

    const targetEntryPath = path.join(currentDir, entry.name);
    const sourceStat = await lstatOrNull(path.join(sourceGemini, entryRelPath));

    if (entry.isDirectory()) {
      if (sourceStat && !sourceStat.isDirectory()) {
        continue;
      }
      await pruneStaleEntries(sourceGemini, targetEntryPath, entryRelPath, {
        dryRun,
        log,
        managed,
        result,
      });
      // Only directories that held platform files may be removed; empty user directories stay
      if (!sourceStat && !dryRun && hasOwnedDescendant(managed, entryRelPath)) {
        await removeDirIfEmpty(targetEntryPath);
      }
      continue;
    }

    if (sourceStat) {
      continue;
    }

    if (managed && managed.has(entryRelPath)) {
      log(`🗑️ [Sync] Pruning stale platform entry: ${entryRelPath}`);
      result.pruned.push(entryRelPath);
      if (!dryRun) {
        await fs.rm(targetEntryPath, { recursive: true, force: true });
      }
    } else if (!OBSOLETE_TARGET_ARTIFACTS.includes(`.gemini/${entryRelPath}`)) {
      // cleanObsoleteFiles removes or reports an obsolete path itself (it may prove ownership by
      // content), so it is neither logged nor counted as kept here
      log(
        `📌 [Sync] Keeping target-only entry not installed by a previous sync: ${entryRelPath}`,
      );
      result.kept.push(entryRelPath);
    }
  }
  return result;
}

/**
 * Removes a directory only when it is empty.
 * @param {string} dir
 * @returns {Promise<void>}
 */
async function removeDirIfEmpty(dir) {
  try {
    await fs.rmdir(dir);
  } catch (err) {
    if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(err.code)) {
      throw err;
    }
  }
}

/**
 * Copies source .gemini directory into target .gemini directory, removing type conflicts first,
 * pruning stale platform files recorded in the previous manifest, preserving local target .env,
 * downstream-owned files, and excluding transient files. Writes the new manifest afterwards.
 * @param {string} sourceGemini
 * @param {string} targetGemini
 * @param {object} [options]
 * @returns {Promise<{copied: boolean, pruned: Array<string>, kept: Array<string>, typeConflicts: Array<string>}>}
 */
export async function copyGeminiDir(
  sourceGemini,
  targetGemini,
  { dryRun = false, log = console.log } = {},
) {
  const realSource = await fs.realpath(sourceGemini).catch(() => sourceGemini);
  let realTarget = targetGemini;
  if (await pathExists(targetGemini)) {
    realTarget = await fs.realpath(targetGemini).catch(() => targetGemini);
  }

  if (realSource === realTarget) {
    throw new Error(
      `Source and target .gemini directories are identical: '${realSource}'. Cannot overwrite self.`,
    );
  }

  log(
    `📦 [Sync] Copying platform files from ${sourceGemini} to ${targetGemini}...`,
  );

  const targetExists = await pathExists(targetGemini);
  const managed = targetExists
    ? await readPlatformManifest(targetGemini, { log })
    : null;
  const sourceFiles = await listSourceFiles(sourceGemini);
  let typeConflicts = [];
  let pruneRes = { pruned: [], kept: [] };

  if (!dryRun) {
    // Ensure target parent directory exists
    await fs.mkdir(targetGemini, { recursive: true });

    // fs.cp cannot replace a directory with a file (or the reverse), so clear those first
    typeConflicts = await pruneTypeConflicts(sourceGemini, targetGemini, {
      dryRun: false,
      log,
      managed,
    });

    // A local target .env is preserved because isLocalOrExcluded keeps it out of the copy and the prune
    await fs.cp(sourceGemini, targetGemini, {
      recursive: true,
      force: true,
      filter: (src) => {
        const relPath = path.relative(sourceGemini, src);
        if (!relPath || relPath === ".") {
          return true;
        }
        return !isLocalOrExcluded(relPath);
      },
    });

    // Prune stale platform code from target only after copy succeeds
    pruneRes = await pruneStaleEntries(sourceGemini, targetGemini, "", {
      dryRun: false,
      log,
      managed,
    });

    await writePlatformManifest(targetGemini, sourceFiles);
  } else if (targetExists) {
    typeConflicts = await pruneTypeConflicts(sourceGemini, targetGemini, {
      dryRun: true,
      log,
      managed,
    });
    pruneRes = await pruneStaleEntries(sourceGemini, targetGemini, "", {
      dryRun: true,
      log,
      managed,
    });
  }

  if (!managed && pruneRes.kept.length > 0) {
    log(
      `ℹ️ [Sync] No ${PLATFORM_MANIFEST} from a previous sync, so ${pruneRes.kept.length} target-only ` +
        `entr${pruneRes.kept.length === 1 ? "y was" : "ies were"} kept. Remove any that are stale platform files by hand.`,
    );
  }

  return {
    copied: true,
    pruned: pruneRes.pruned,
    kept: pruneRes.kept,
    typeConflicts,
    previousManifest: managed,
  };
}

/**
 * Ensures required rules are present in target .gitignore.
 * @param {string} targetRoot
 * @param {object} [options]
 * @returns {Promise<{updated: boolean, added: string[]}>}
 */
export async function ensureGitIgnore(
  targetRoot,
  { dryRun = false, log = console.log } = {},
) {
  const gitignorePath = path.join(targetRoot, ".gitignore");
  let content = "";
  if (await pathExists(gitignorePath)) {
    content = await fs.readFile(gitignorePath, "utf8");
  }

  const lines = content.split("\n").map((l) => l.trim());
  const added = [];

  const hasPlansCurrent = lines.some((l) => {
    const norm = l.startsWith("/") ? l.slice(1) : l;
    return (
      norm === "plans/current.md" ||
      norm === "plans/*" ||
      norm === "plans" ||
      norm === "plans/"
    );
  });
  if (!hasPlansCurrent) {
    added.push("plans/current.md");
  }

  const hasGeminiTmp = lines.some((l) => {
    const norm = l.startsWith("/") ? l.slice(1) : l;
    return (
      norm === ".gemini/tmp" ||
      norm === ".gemini/tmp/" ||
      norm === ".gemini/tmp/*"
    );
  });
  if (!hasGeminiTmp) {
    added.push(".gemini/tmp");
  }

  if (added.length > 0) {
    log(`📝 [GitIgnore] Adding missing ignore rules: ${added.join(", ")}`);
    if (!dryRun) {
      let newContent = content.trimEnd();
      if (!newContent.trim()) {
        newContent = "";
      }
      const prefix = newContent ? "\n\n" : "";
      newContent =
        (newContent ? newContent + prefix : "") +
        "# Gemini Platform\n" +
        added.join("\n") +
        "\n";
      await fs.writeFile(gitignorePath, newContent, "utf8");
    }
    return { updated: true, added };
  }

  return { updated: false, added: [] };
}

/**
 * Ensures plans directory exists in target repository.
 * @param {string} targetRoot
 * @param {object} [options]
 * @returns {Promise<{created: boolean}>}
 */
export async function ensurePlansDir(
  targetRoot,
  { dryRun = false, log = console.log } = {},
) {
  const plansPath = path.join(targetRoot, "plans");
  if (await pathExists(plansPath)) {
    const st = await fs.stat(plansPath);
    if (!st.isDirectory()) {
      throw new Error(
        `Target path '${plansPath}' exists but is not a directory.`,
      );
    }
    return { created: false };
  }

  log(`📁 [Plans] Creating plans directory: ${plansPath}`);
  if (!dryRun) {
    await fs.mkdir(plansPath, { recursive: true });
  }
  return { created: true };
}

/**
 * Collects the targets declared in makefile text and, recursively, in the makefiles it includes
 * (`include`, `-include`, `sinclude`). Include paths are resolved against the target root, as
 * make does; paths that use variables or wildcards, and missing files, are skipped.
 * @param {string} content - Makefile text
 * @param {string} targetRoot - Directory make runs in
 * @param {Set<string>} [seen] - Absolute makefile paths already read (cycle guard)
 * @returns {Promise<Set<string>>}
 */
export async function collectMakeTargets(
  content,
  targetRoot,
  seen = new Set(),
) {
  const targets = new Set();
  // Parse existing target declarations matching unindented "^<target>:" lines
  const targetRegex = /^([a-zA-Z0-9_-]+(?:[ \t]+[a-zA-Z0-9_-]+)*):/gm;
  let match;
  while ((match = targetRegex.exec(content)) !== null) {
    for (const t of match[1].split(/\s+/).filter(Boolean)) {
      targets.add(t);
    }
  }

  const includeRegex = /^ *(?:-include|sinclude|include)[ \t]+([^#\n]+)/gm;
  while ((match = includeRegex.exec(content)) !== null) {
    for (const ref of match[1].trim().split(/\s+/)) {
      if (!ref || /[$*?[]/.test(ref)) {
        continue;
      }
      const includePath = path.resolve(targetRoot, ref);
      if (seen.has(includePath)) {
        continue;
      }
      seen.add(includePath);
      let included;
      try {
        included = await fs.readFile(includePath, "utf8");
      } catch (err) {
        if (
          err.code === "ENOENT" ||
          err.code === "ENOTDIR" ||
          err.code === "EISDIR"
        ) {
          continue;
        }
        throw err;
      }
      for (const t of await collectMakeTargets(included, targetRoot, seen)) {
        targets.add(t);
      }
    }
  }
  return targets;
}

/**
 * Validates and remediates missing standard targets in GNUmakefile / Makefile.
 * Targets defined in included makefiles count as present, so no overriding stub is appended.
 * @param {string} targetRoot
 * @param {object} [options]
 * @returns {Promise<{file: string, addedTargets: string[]}>}
 */
export async function ensureMakefileTargets(
  targetRoot,
  { dryRun = false, log = console.log } = {},
) {
  const gnuMakePath = path.join(targetRoot, "GNUmakefile");
  const stdMakePath = path.join(targetRoot, "Makefile");

  let makefilePath = gnuMakePath;
  let content;

  if (await pathExists(gnuMakePath)) {
    makefilePath = gnuMakePath;
    content = await fs.readFile(gnuMakePath, "utf8");
  } else if (await pathExists(stdMakePath)) {
    makefilePath = stdMakePath;
    content = await fs.readFile(stdMakePath, "utf8");
  } else {
    // Neither exists: create a minimal standard GNUmakefile
    log(`🔨 [Makefile] No Makefile found; creating standard GNUmakefile`);
    content = "SHELL := /bin/bash\n\n";
  }

  const existingTargets = await collectMakeTargets(
    content,
    targetRoot,
    new Set([path.resolve(makefilePath)]),
  );

  const missingTargets = REQUIRED_MAKE_TARGETS.filter(
    (t) => !existingTargets.has(t),
  );

  if (missingTargets.length > 0) {
    log(
      `🔨 [Makefile] Adding missing standard target(s): ${missingTargets.join(", ")}`,
    );
    if (!dryRun) {
      let appendBlock =
        "\n# --- Standard targets added by gemini-dir-update ---\n";

      for (const target of missingTargets) {
        switch (target) {
        case "unit":
          appendBlock += "unit:\n\t@$(MAKE) test\n\n";
          break;
        case "acc":
          // Delegate to the conventional Terraform provider target when the repository has one.
          appendBlock += existingTargets.has("testacc")
            ? "acc:\n\t@$(MAKE) testacc\n\n"
            : 'acc:\n\t@echo "Error: make acc target not configured" && exit 1\n\n';
          break;
        case "test":
          appendBlock +=
              'test:\n\t@echo "Error: make test target not configured" && exit 1\n\n';
          break;
        case "lint":
          appendBlock +=
              'lint:\n\t@echo "Error: make lint target not configured" && exit 1\n\n';
          break;
        case "fmt":
          appendBlock +=
              'fmt:\n\t@echo "Error: make fmt target not configured" && exit 1\n\n';
          break;
        case "build":
          appendBlock +=
              'build:\n\t@echo "Error: make build target not configured" && exit 1\n\n';
          break;
        default:
          appendBlock += `${target}:\n\t@true\n\n`;
          break;
        }
      }

      appendBlock += `.PHONY: ${missingTargets.join(" ")}\n`;

      let updatedContent = content;
      if (updatedContent && !updatedContent.endsWith("\n")) {
        updatedContent += "\n";
      }
      updatedContent += appendBlock;

      await fs.writeFile(makefilePath, updatedContent, "utf8");
    }
  }

  return {
    file: path.basename(makefilePath),
    addedTargets: missingTargets,
  };
}

/**
 * Ensures root executable script gemini-dir-update.js exists and delegates to .gemini.
 * @param {string} targetRoot
 * @param {object} [options]
 * @returns {Promise<{created: boolean}>}
 */
export async function ensureRootWrapper(
  targetRoot,
  { dryRun = false, log = console.log } = {},
) {
  const rootScriptPath = path.join(targetRoot, "gemini-dir-update.js");
  const wrapperContent = `#!/usr/bin/env node
import('./.gemini/tools/sync/gemini-dir-update.js')
  .then((m) => m.main())
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
`;

  let needsWrite = true;
  if (await pathExists(rootScriptPath)) {
    try {
      const existing = await fs.readFile(rootScriptPath, "utf8");
      // Downstream formatters may restyle quotes/indentation; only semantic changes need a rewrite.
      const normalize = (text) =>
        text.replace(/["'`]/g, "'").replace(/\s+/g, "");
      if (normalize(existing) === normalize(wrapperContent)) {
        needsWrite = false;
      }
    } catch {
      // rewrite on read error
    }
  }

  if (needsWrite) {
    log(`🚀 [Wrapper] Provisioning root entrypoint: gemini-dir-update.js`);
    if (!dryRun) {
      await fs.writeFile(rootScriptPath, wrapperContent, {
        encoding: "utf8",
        mode: 0o755,
      });
      await fs.chmod(rootScriptPath, 0o755);
    }
    return { created: true };
  }

  // Ensure executable permissions even when file content already matches
  if (!dryRun) {
    await fs.chmod(rootScriptPath, 0o755);
  }

  return { created: false };
}

/**
 * Removes a nested `.gemini/.gemini` directory from the target. It is a transient
 * artifact of tools that resolved their temp dir relative to `.gemini/` and is never
 * part of the platform.
 * @param {string} targetGemini
 * @param {object} [options]
 * @returns {Promise<{removed: boolean}>}
 */
export async function removeNestedGeminiDir(
  targetGemini,
  { dryRun = false, log = console.log } = {},
) {
  const nested = path.join(targetGemini, ".gemini");
  let stat;
  try {
    stat = await fs.lstat(nested);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      return { removed: false };
    }
    throw err;
  }
  log(
    `🧹 [Clean] Removing nested ${stat.isDirectory() ? "directory" : "entry"}: .gemini/.gemini`,
  );
  if (!dryRun) {
    await fs.rm(nested, { recursive: true, force: true });
  }
  return { removed: true };
}

/**
 * Extracts the string entries of a `DEFAULT_PRODUCT_ROOTS = [...]` literal.
 * @param {string} source - JavaScript source text
 * @returns {Array<string>|null}
 */
export function parseProductRootsLiteral(source) {
  const match = /DEFAULT_PRODUCT_ROOTS\s*=\s*\[([^\]]*)\]/.exec(source || "");
  if (!match) {
    return null;
  }
  const roots = [...match[1].matchAll(/(['"`])([^'"`]+)\1/g)]
    .map((m) => m[2].trim())
    .filter(Boolean);
  return roots.length > 0 ? roots : null;
}

function isCanonicalProductRoots(roots) {
  return (
    roots.length === DEFAULT_PRODUCT_ROOTS.length &&
    roots.every((r, i) => r === DEFAULT_PRODUCT_ROOTS[i])
  );
}

async function readJsonFile(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

function validProductPaths(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((p) => typeof p === "string" && p.trim())
  );
}

/**
 * Determines the product roots a target repository should keep after a sync.
 * Order: existing `project.productPaths` in the target settings, then a repo-specific
 * DEFAULT_PRODUCT_ROOTS customization from the target's commit.js (working tree, then
 * Git history), then layout detection.
 * @param {string} targetRoot
 * @param {object} [options]
 * @param {Function} [options.runCmd]
 * @returns {Promise<{paths: Array<string>|null, source: 'settings'|'legacy'|'detected'|null}>}
 */
export async function resolveTargetProductPaths(
  targetRoot,
  { runCmd = execFileAsync } = {},
) {
  const settings = await readJsonFile(
    path.join(targetRoot, ".gemini", "settings.json"),
  );
  if (validProductPaths(settings?.project?.productPaths)) {
    return { paths: settings.project.productPaths, source: "settings" };
  }

  const commitRel = ".gemini/skills/git/scripts/commit.js";
  const candidates = [];
  try {
    candidates.push(
      await fs.readFile(path.join(targetRoot, commitRel), "utf8"),
    );
  } catch {
    // no working-tree copy
  }
  for (const text of candidates) {
    const roots = parseProductRootsLiteral(text);
    if (roots && !isCanonicalProductRoots(roots)) {
      return { paths: roots, source: "legacy" };
    }
  }

  try {
    const { stdout } = await runCmd(
      "git",
      ["log", "--format=%H", "-n", "20", "--", commitRel],
      {
        cwd: targetRoot,
        maxBuffer: 1024 * 1024,
      },
    );
    for (const sha of String(stdout || "")
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)) {
      try {
        const { stdout: text } = await runCmd(
          "git",
          ["show", `${sha}:${commitRel}`],
          {
            cwd: targetRoot,
            maxBuffer: 5 * 1024 * 1024,
          },
        );
        const roots = parseProductRootsLiteral(String(text || ""));
        if (roots && !isCanonicalProductRoots(roots)) {
          return { paths: roots, source: "legacy" };
        }
      } catch {
        // file may not exist at that revision
      }
    }
  } catch {
    // not a git repository or git unavailable
  }

  const detected = await detectProductRoots(targetRoot);
  if (detected.length > 0) {
    return { paths: detected, source: "detected" };
  }
  return { paths: null, source: null };
}

/**
 * Writes preserved or legacy product roots into the installed `.gemini/settings.json`.
 * Detected roots are reported but not written, so commit validation keeps detecting
 * new product directories automatically.
 * @param {string} targetGemini
 * @param {{paths: Array<string>|null, source: string|null}} resolved
 * @param {object} [options]
 * @returns {Promise<{seeded: Array<string>|null, source: string|null}>}
 */
export async function seedProductPaths(
  targetGemini,
  resolved,
  { dryRun = false, log = console.log } = {},
) {
  const { paths, source } = resolved || {};
  if (!paths || (source !== "settings" && source !== "legacy")) {
    if (source === "detected") {
      log(
        `🧭 [Settings] Commit validation will detect product roots: ${paths.join(", ")}`,
      );
    }
    return { seeded: null, source: source || null };
  }

  const verb = source === "settings" ? "Preserving" : "Seeding legacy";
  log(`🧭 [Settings] ${verb} project.productPaths: ${JSON.stringify(paths)}`);
  if (!dryRun) {
    const settingsPath = path.join(targetGemini, "settings.json");
    const settings = (await readJsonFile(settingsPath)) || {};
    const project =
      settings.project && typeof settings.project === "object"
        ? settings.project
        : {};
    settings.project = { ...project, productPaths: paths };
    await fs.writeFile(
      settingsPath,
      JSON.stringify(settings, null, 2) + "\n",
      "utf8",
    );
  }
  return { seeded: paths, source };
}

/**
 * Mirrors the source repository's `.agents` symlinks (which point into `../.gemini`)
 * into the target, so Antigravity (agy) discovers the same platform.
 * Real files or directories in the target are never overwritten.
 * @param {string} sourceGemini
 * @param {string} targetRoot
 * @param {object} [options]
 * @returns {Promise<{skipped: boolean, links: string[], created: string[], updated: string[], pruned: string[], conflicts: string[]}>}
 */
export async function syncAgentsDir(
  sourceGemini,
  targetRoot,
  { dryRun = false, log = console.log } = {},
) {
  const result = {
    skipped: false,
    links: [],
    created: [],
    updated: [],
    pruned: [],
    conflicts: [],
  };
  const sourceAgents = path.join(path.dirname(sourceGemini), ".agents");
  const targetAgents = path.join(targetRoot, ".agents");

  const isPlatformLink = (linkTarget) => {
    const norm = path.posix
      .normalize(linkTarget.split(path.sep).join("/"))
      .replace(/\/+$/, "");
    return norm === "../.gemini" || norm.startsWith("../.gemini/");
  };

  let sourceEntries;
  try {
    sourceEntries = await fs.readdir(sourceAgents, { withFileTypes: true });
  } catch {
    log(`⏩ [Agents] Source has no .agents directory; skipping`);
    return { ...result, skipped: true };
  }

  const desired = new Map();
  for (const entry of sourceEntries) {
    if (AGENTS_LOCAL_ENTRIES.has(entry.name) || !entry.isSymbolicLink()) {
      continue;
    }
    const linkTarget = await fs.readlink(path.join(sourceAgents, entry.name));
    if (isPlatformLink(linkTarget)) {
      desired.set(entry.name, linkTarget);
    }
  }
  if (desired.size === 0) {
    return { ...result, skipped: true };
  }
  result.links = [...desired.keys()];

  try {
    const st = await fs.lstat(targetAgents);
    if (!st.isDirectory()) {
      log(`⚠️ [Agents] Target .agents exists but is not a directory; skipping`);
      return { ...result, skipped: true, links: [], conflicts: [".agents"] };
    }
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
    if (!dryRun) {
      await fs.mkdir(targetAgents, { recursive: true });
    }
  }

  for (const [name, linkTarget] of desired) {
    const linkPath = path.join(targetAgents, name);
    let st = null;
    try {
      st = await fs.lstat(linkPath);
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") {
        throw err;
      }
    }
    if (!st) {
      log(`🔗 [Agents] Linking .agents/${name} -> ${linkTarget}`);
      result.created.push(name);
      if (!dryRun) {
        await fs.symlink(linkTarget, linkPath);
      }
    } else if (!st.isSymbolicLink()) {
      log(
        `⚠️ [Agents] .agents/${name} is a real file or directory; leaving it untouched`,
      );
      result.conflicts.push(name);
    } else if ((await fs.readlink(linkPath)) !== linkTarget) {
      log(`🔗 [Agents] Relinking .agents/${name} -> ${linkTarget}`);
      result.updated.push(name);
      if (!dryRun) {
        await fs.rm(linkPath, { force: true });
        await fs.symlink(linkTarget, linkPath);
      }
    }
  }

  let targetEntries = [];
  try {
    targetEntries = await fs.readdir(targetAgents, { withFileTypes: true });
  } catch {
    // target .agents not created in dry-run
  }
  for (const entry of targetEntries) {
    if (
      desired.has(entry.name) ||
      AGENTS_LOCAL_ENTRIES.has(entry.name) ||
      !entry.isSymbolicLink()
    ) {
      continue;
    }
    const linkPath = path.join(targetAgents, entry.name);
    if (isPlatformLink(await fs.readlink(linkPath))) {
      log(`🗑️ [Agents] Pruning stale link: .agents/${entry.name}`);
      result.pruned.push(entry.name);
      if (!dryRun) {
        await fs.rm(linkPath, { force: true });
      }
    }
  }

  return result;
}

/**
 * Lists the platform paths (relative to the target root) that a sync installs.
 * @param {string} sourceGemini
 * @param {Array<string>} [agentLinks] - `.agents` entry names installed alongside
 * @returns {Promise<Array<string>>}
 */
export async function listInstalledPaths(sourceGemini, agentLinks = []) {
  const files = await listSourceFiles(sourceGemini);
  return [
    ...files.map((file) => `.gemini/${file}`),
    ...agentLinks.map((name) => `.agents/${name}`),
  ];
}

/**
 * Runs `git check-ignore -v --stdin` in the target and returns raw stdout.
 * Resolves to null when the target is not a Git repository.
 * @param {string} targetRoot
 * @param {Array<string>} relPaths
 * @returns {Promise<string|null>}
 */
export function gitCheckIgnore(targetRoot, relPaths) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["check-ignore", "-v", "--stdin"], {
      cwd: targetRoot,
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", () => {});
    child.on("error", reject);
    // git exits without reading stdin when the target is not a repository; ignore the resulting EPIPE.
    child.stdin.on("error", () => {});
    child.on("close", (code) => {
      // 0: some paths ignored, 1: none ignored, 128: fatal (e.g. not a git repo)
      resolve(code === 0 || code === 1 ? stdout : null);
    });
    child.stdin.end(relPaths.join("\n") + "\n");
  });
}

/**
 * Warns when installed platform files would be ignored by Git in the target
 * (e.g. a local `.git/info/exclude` entry), so missing files cannot slip out of a commit silently.
 * @param {string} targetRoot
 * @param {Array<string>} relPaths
 * @param {object} [options]
 * @returns {Promise<{checked: boolean, ignored: Array<{path: string, source: string}>}>}
 */
export async function reportIgnoredInstalledFiles(
  targetRoot,
  relPaths,
  { log = console.log, checkIgnore = gitCheckIgnore } = {},
) {
  if (relPaths.length === 0) {
    return { checked: false, ignored: [] };
  }
  const stdout = await checkIgnore(targetRoot, relPaths);
  if (stdout === null) {
    log(
      `⏩ [GitIgnore] Target is not a Git repository; skipping ignored-file check`,
    );
    return { checked: false, ignored: [] };
  }

  const ignored = [];
  for (const line of String(stdout).split("\n")) {
    const tab = line.lastIndexOf("\t");
    if (tab === -1) {
      continue;
    }
    const source = line.slice(0, tab);
    const pattern = source.split(":").slice(2).join(":");
    if (pattern.startsWith("!")) {
      continue; // matched a negation pattern, so the path is not ignored
    }
    ignored.push({ path: line.slice(tab + 1), source });
  }

  if (ignored.length > 0) {
    const bySource = new Map();
    for (const item of ignored) {
      bySource.set(item.source, [
        ...(bySource.get(item.source) || []),
        item.path,
      ]);
    }
    log(
      `⚠️ [GitIgnore] ${ignored.length} installed platform file(s) are ignored by Git and will not be committed:`,
    );
    for (const [source, paths] of bySource) {
      const sample = paths.slice(0, 3).join(", ");
      const more = paths.length > 3 ? `, ... (+${paths.length - 3} more)` : "";
      log(`   ${source} -> ${paths.length} file(s): ${sample}${more}`);
    }
  }
  return { checked: true, ignored };
}

/**
 * Applies the target repository's own ESLint config to installed platform files with
 * `eslint --fix`. Prettier output (switch-case and continuation indentation) conflicts
 * with common downstream rules such as `indent: ["error", 2]`, so the target's linter
 * gets the final say on style.
 * @param {string} targetRoot
 * @param {object} [options]
 * @returns {Promise<{ran: boolean, skipped?: boolean, reason?: string}>}
 */
export async function runTargetEslint(
  targetRoot,
  { dryRun = false, log = console.log, runCmd = execFileAsync } = {},
) {
  let configFile = null;
  for (const name of ESLINT_CONFIG_FILES) {
    if (await pathExists(path.join(targetRoot, name))) {
      configFile = name;
      break;
    }
  }
  if (!configFile) {
    return { ran: false, skipped: true, reason: "no-config" };
  }

  const lintTargets = [".gemini"];
  if (await pathExists(path.join(targetRoot, "gemini-dir-update.js"))) {
    lintTargets.push("gemini-dir-update.js");
  }
  const eslintBin = path.join(targetRoot, "node_modules", ".bin", "eslint");
  const display = `eslint --fix ${lintTargets.join(" ")}`;

  if (dryRun) {
    log(
      `⏩ [ESLint] Dry run: would run target ${display} (config: ${configFile})`,
    );
    return { ran: false, skipped: true, reason: "dry-run" };
  }
  if (!(await pathExists(eslintBin))) {
    log(
      `⚠️ [ESLint] Target has ${configFile} but no local ESLint install; run 'npm ci && npx ${display}' before committing`,
    );
    return { ran: false, skipped: true, reason: "missing-eslint" };
  }

  log(`🧹 [ESLint] Applying target ESLint config: ${display}`);
  try {
    await runCmd(eslintBin, ["--fix", ...lintTargets], {
      cwd: targetRoot,
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch (err) {
    const details =
      [err.stdout, err.stderr].filter(Boolean).join("\n") || err.message;
    log(
      `❌ [ESLint] Target ESLint reported unfixable issues in platform files: ${details}`,
    );
    throw new Error(`Target ESLint failed on platform files: ${details}`, {
      cause: err,
    });
  }
  return { ran: true, skipped: false };
}

/**
 * Formats platform files with Prettier, then applies the target's ESLint config.
 * @param {string} targetRoot
 * @param {object} [options]
 * @returns {Promise<{format: object, eslint: object}>}
 */
export async function normalizePlatformStyle(targetRoot, options = {}) {
  const format = await formatGeminiFiles(targetRoot, options);
  const eslint = await runTargetEslint(targetRoot, options);
  return { format, eslint };
}

/**
 * Installs dependencies inside target .gemini directory.
 * @param {string} targetRoot
 * @param {object} [options]
 * @returns {Promise<{success: boolean}>}
 */
export async function runInstallDependencies(
  targetRoot,
  { dryRun = false, log = console.log, runCmd = execFileAsync } = {},
) {
  if (dryRun) {
    log(`⏩ [Install] Dry run: skipping npm ci and install-sdk.js`);
    return { success: true };
  }

  const targetGemini = path.join(targetRoot, ".gemini");
  log(`📦 [Install] Installing .gemini dependencies (npm ci)...`);

  try {
    await runCmd("npm", ["--prefix", targetGemini, "ci"], {
      cwd: targetRoot,
      maxBuffer: 5 * 1024 * 1024,
    });
  } catch (err) {
    throw new Error(
      `Failed to install .gemini dependencies: ${err.stderr || err.message}`,
      { cause: err },
    );
  }

  const sdkInstaller = path.join(
    targetGemini,
    "tools",
    "orchestrator",
    "install-sdk.js",
  );
  if (await pathExists(sdkInstaller)) {
    log(`🤖 [Install] Installing and building Gemini SDK...`);
    try {
      await runCmd(process.execPath, [sdkInstaller], {
        cwd: targetRoot,
        maxBuffer: 5 * 1024 * 1024,
      });
    } catch (err) {
      throw new Error(
        `Failed to execute install-sdk.js: ${err.stderr || err.message}`,
        { cause: err },
      );
    }
  }

  return { success: true };
}

/**
 * Formats .gemini files using Prettier to ensure formatting compliance.
 * @param {string} targetRoot
 * @param {object} [options]
 * @returns {Promise<{success: boolean, skipped?: boolean}>}
 */
export async function formatGeminiFiles(
  targetRoot,
  { dryRun = false, log = console.log, runCmd = execFileAsync } = {},
) {
  if (dryRun) {
    log(`⏩ [Format] Dry run: skipping Prettier formatting`);
    return { success: true, skipped: true };
  }

  const formatTargets = [".gemini/**"];
  if (await pathExists(path.join(targetRoot, "gemini-dir-update.js"))) {
    formatTargets.push("gemini-dir-update.js");
  }

  const localPrettierDir = path.join(
    targetRoot,
    ".gemini",
    "node_modules",
    "prettier",
  );
  if (runCmd === execFileAsync && !(await pathExists(localPrettierDir))) {
    const errMsg = `Local Prettier installation not found at '${localPrettierDir}'. Ensure dependencies are installed before formatting.`;
    log(`❌ [Format] ${errMsg}`);
    throw new Error(errMsg);
  }

  log(
    `💅 [Format] Formatting platform files (npx --no-install --prefix .gemini prettier ${formatTargets.join(" ")} --write)...`,
  );
  try {
    await runCmd(
      "npx",
      [
        "--no-install",
        "--prefix",
        ".gemini",
        "prettier",
        ...formatTargets,
        "--write",
        "--ignore-unknown",
      ],
      {
        cwd: targetRoot,
        maxBuffer: 5 * 1024 * 1024,
      },
    );
  } catch (err) {
    log(`❌ [Format] Prettier formatting failed: ${err.stderr || err.message}`);
    throw new Error(
      `Prettier formatting failed on platform files: ${err.message}`,
      { cause: err },
    );
  }

  return { success: true, skipped: false };
}

/**
 * Runs code-validation pipeline in target repository.
 * @param {string} targetRoot
 * @param {object} [options]
 * @returns {Promise<{success: boolean}>}
 */
export async function runValidation(
  targetRoot,
  { dryRun = false, log = console.log, runCmd = execFileAsync } = {},
) {
  if (dryRun) {
    log(`⏩ [Validation] Dry run: skipping validation checks`);
    return { success: true, skipped: true, reason: "dry-run" };
  }

  const validateScript = path.join(
    targetRoot,
    ".gemini",
    "skills",
    "code-validation",
    "scripts",
    "validate.js",
  );
  if (!(await pathExists(validateScript))) {
    log(
      `❌ [Validation] Error: required code-validation script not found: ${validateScript}`,
    );
    throw new Error(
      `Platform validation failed: missing code-validation script at '${validateScript}'`,
    );
  }

  log(`🔍 [Validation] Running platform validation pipeline...`);
  try {
    await runCmd(
      process.execPath,
      [validateScript, "--lint-mode", "all", "--test-mode", "agent-scripts"],
      {
        cwd: targetRoot,
        maxBuffer: 20 * 1024 * 1024,
      },
    );
  } catch (err) {
    const isFormatFailure =
      /code style issues found|run prettier with --write|Prettier code style issues|Format:\s*❌|lint-format.*failed/i.test(
        `${err.message} ${err.stderr || ""} ${err.stdout || ""}`,
      );
    if (!isFormatFailure) {
      const errDetails =
        [err.stderr, err.stdout].filter(Boolean).join("\n") || err.message;
      log(`❌ [Validation] Error: platform validation failed: ${errDetails}`);
      throw new Error(
        `Platform validation failed after update: ${errDetails}`,
        { cause: err },
      );
    }

    log(
      `⚠️ [Validation] Platform validation encountered formatting errors (${err.message}); attempting Prettier format auto-remediation...`,
    );
    try {
      await normalizePlatformStyle(targetRoot, { dryRun, log, runCmd });
      await runCmd(
        process.execPath,
        [validateScript, "--lint-mode", "all", "--test-mode", "agent-scripts"],
        {
          cwd: targetRoot,
          maxBuffer: 20 * 1024 * 1024,
        },
      );
    } catch (retryErr) {
      const retryDetails =
        [retryErr.stderr, retryErr.stdout].filter(Boolean).join("\n") ||
        retryErr.message;
      log(`❌ [Validation] Error: platform validation failed: ${retryDetails}`);
      throw new Error(
        `Platform validation failed after update: ${retryDetails}`,
        { cause: retryErr },
      );
    }
  }

  return { success: true, skipped: false };
}

/**
 * Main orchestration function for updating or installing .gemini platform.
 * @param {object} options
 * @param {object} [deps] - Dependency injection for testing
 * @returns {Promise<{success: boolean, summary: object}>}
 */
export async function updateGemini(options, deps = {}) {
  const log = deps.log || console.log;
  const runCmd = deps.runCmd || execFileAsync;

  const targetRoot = await resolveTargetRoot(options.target);
  const sourceGemini = await resolveSourceGemini(options.source);
  const targetGemini = path.join(targetRoot, ".gemini");

  // Verify source and target .gemini directories are not identical before any mutations
  const realSource = await fs.realpath(sourceGemini).catch(() => sourceGemini);
  let realTarget = targetGemini;
  if (await pathExists(targetGemini)) {
    realTarget = await fs.realpath(targetGemini).catch(() => targetGemini);
  }

  if (realSource === realTarget) {
    throw new Error(
      `Source and target .gemini directories are identical: '${realSource}'. Cannot overwrite self.`,
    );
  }

  log(`🏁 Starting Gemini platform update/install...`);
  log(`   Source: ${sourceGemini}`);
  log(`   Target: ${targetRoot}`);
  if (options.dryRun) {
    log(`   Mode:   DRY RUN (no disk modifications)`);
  }

  // 1. Capture target-specific settings before the source platform overwrites them
  const productPathsRes = await resolveTargetProductPaths(targetRoot, {
    runCmd,
  });

  // 2. Overwrite .gemini with the source platform, then remove nested .gemini/.gemini artifacts.
  // The copy runs first so a type-conflict refusal leaves the target untouched; the nested
  // directory is excluded from the copy and the prune, so removing it afterwards is equivalent.
  const copyRes = await copyGeminiDir(sourceGemini, targetGemini, {
    dryRun: options.dryRun,
    log,
  });
  const nestedRes = await removeNestedGeminiDir(targetGemini, {
    dryRun: options.dryRun,
    log,
  });
  const seededRes = await seedProductPaths(targetGemini, productPathsRes, {
    dryRun: options.dryRun,
    log,
  });

  // 3. Mirror .agents symlinks so Antigravity (agy) discovers the platform
  const agentsRes = await syncAgentsDir(sourceGemini, targetRoot, {
    dryRun: options.dryRun,
    log,
  });

  // 4. Clean obsolete artifacts from target only after copy succeeds. copyGeminiDir has already
  // rewritten the manifest, so pass the previous one to prove ownership.
  const skippedObsolete = [];
  const cleaned = await cleanObsoleteFiles(targetRoot, {
    dryRun: options.dryRun,
    log,
    managed: copyRes.previousManifest ?? null,
    skipped: skippedObsolete,
    alreadyPruned: (copyRes.pruned ?? []).map((rel) => `.gemini/${rel}`),
  });

  // 5. Ensure .gitignore rules, and warn when installed files would be ignored by Git
  const gitignoreRes = await ensureGitIgnore(targetRoot, {
    dryRun: options.dryRun,
    log,
  });
  const agentLinks = agentsRes.links.filter(
    (name) => !agentsRes.conflicts.includes(name),
  );
  const installedPaths = await listInstalledPaths(sourceGemini, agentLinks);
  const ignoredRes = await reportIgnoredInstalledFiles(
    targetRoot,
    installedPaths,
    {
      log,
      checkIgnore: deps.checkIgnore || gitCheckIgnore,
    },
  );

  // 6. Ensure plans directory
  const plansRes = await ensurePlansDir(targetRoot, {
    dryRun: options.dryRun,
    log,
  });

  // 7. Ensure GNUmakefile / Makefile targets
  const makefileRes = await ensureMakefileTargets(targetRoot, {
    dryRun: options.dryRun,
    log,
  });

  // 8. Ensure root wrapper script
  const wrapperRes = await ensureRootWrapper(targetRoot, {
    dryRun: options.dryRun,
    log,
  });

  // 9. Install dependencies
  if (!options.skipInstall) {
    await runInstallDependencies(targetRoot, {
      dryRun: options.dryRun,
      log,
      runCmd,
    });
  } else {
    log(`⏩ [Install] Skipped via --skip-install flag`);
  }

  // 10. Format .gemini files, then apply the target's own ESLint config
  const styleRes = await normalizePlatformStyle(targetRoot, {
    dryRun: options.dryRun,
    log,
    runCmd,
  });

  // 11. Validate installation
  let validationRes = { success: true, skipped: true, reason: "flag" };
  if (!options.skipValidation) {
    validationRes = await runValidation(targetRoot, {
      dryRun: options.dryRun,
      log,
      runCmd,
    });
  } else {
    log(`⏩ [Validation] Skipped via --skip-validation flag`);
  }

  log(`✅ Gemini platform update/installation completed successfully!`);

  return {
    success: true,
    summary: {
      source: sourceGemini,
      target: targetRoot,
      cleaned,
      obsoleteKept: skippedObsolete,
      nestedGeminiRemoved: nestedRes.removed,
      prunedEntries: copyRes.pruned,
      keptUnmanagedEntries: copyRes.kept,
      typeConflictsRemoved: copyRes.typeConflicts,
      productPaths: seededRes.seeded,
      productPathsSource: seededRes.source,
      agentsLinked: agentsRes.created,
      agentsRelinked: agentsRes.updated,
      agentsPruned: agentsRes.pruned,
      agentsConflicts: agentsRes.conflicts,
      ignoredInstalledFiles: ignoredRes.ignored.map((i) => i.path),
      gitignoreUpdated: gitignoreRes.updated,
      plansCreated: plansRes.created,
      makefileTargetsAdded: makefileRes.addedTargets,
      wrapperCreated: wrapperRes.created,
      targetEslintRan: styleRes.eslint.ran,
      validationSkipped: validationRes.skipped,
    },
  };
}

/**
 * CLI Entrypoint.
 */
export async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }

  if (options.error) {
    console.error(`❌ Error: ${options.error}\n\n${USAGE}`);
    process.exit(1);
  }

  try {
    await updateGemini(options);
    process.exit(0);
  } catch (err) {
    console.error(`❌ Update failed: ${err.message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
