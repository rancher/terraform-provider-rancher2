#!/usr/bin/env node
// Local entry point for `make lint-commit`, used by the git skill's commit.js so local
// commits are checked by the same validator CI runs (validate-commit-message.js).
//
// Contract (see .gemini/skills/git/scripts/commit.js runLintCommit):
// - COMMIT_MSG holds the full commit message. Like CI, only the subject line is validated.
// - COMMIT_FILES_FILE, when set, is a NUL-separated list of staged paths relative to the
//   repository root. Those paths drive the product-impact check.
// - AFFECTS_PRODUCT / NO_AFFECTS_PRODUCT are accepted but ignored: CI derives product
//   impact from the changed files, so the files are authoritative here too.
// - Exit 0 means valid. Exit 1 means invalid, with the reason on stderr.
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateMessage } from "./validate-commit-message.js";

/**
 * Reads a NUL-separated path list.
 * @param {string} filePath
 * @param {object} [fsModule]
 * @returns {Array<string>}
 */
export function readFilesList(filePath, fsModule = fs) {
  return fsModule
    .readFileSync(filePath, "utf8")
    .split("\0")
    .map((f) => f.trim())
    .filter(Boolean);
}

/**
 * Validates a commit message the way CI does.
 * @param {object} params
 * @param {object} [params.env] - Environment holding COMMIT_MSG and COMMIT_FILES_FILE
 * @param {Function} [params.exec] - execSync-compatible runner used for the spelling check
 * @param {object} [params.fsModule]
 * @returns {{valid: boolean, reason?: string}}
 */
export function lintCommit({
  env = process.env,
  exec = execSync,
  fsModule = fs,
} = {}) {
  const message = env.COMMIT_MSG;
  if (!message || !message.trim()) {
    return {
      valid: false,
      reason: "COMMIT_MSG is empty or unset; nothing to validate.",
    };
  }
  const subject = message.split("\n")[0];
  let files;
  if (env.COMMIT_FILES_FILE) {
    try {
      files = readFilesList(env.COMMIT_FILES_FILE, fsModule);
    } catch (error) {
      return {
        valid: false,
        reason: `Unable to read COMMIT_FILES_FILE '${env.COMMIT_FILES_FILE}': ${error.message}`,
      };
    }
  }
  try {
    validateMessage(subject, exec, files);
    return { valid: true };
  } catch (error) {
    return { valid: false, reason: error.message };
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) ===
    fs.realpathSync(path.resolve(process.argv[1]))
) {
  const result = lintCommit();
  if (!result.valid) {
    console.error(result.reason);
    process.exit(1);
  }
}
