import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintCommit, readFilesList } from "./lint-commit.js";

const okExec = () => "";
const SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "lint-commit.js",
);

function withFilesFile(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-commit-test-"));
  const file = path.join(dir, "files");
  fs.writeFileSync(file, files.map((f) => `${f}\0`).join(""));
  try {
    return fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("lint-commit", () => {
  it("readFilesList splits NUL-separated paths and drops empties", () => {
    withFilesFile(["rancher2/a.go", "docs/b.md"], (file) => {
      assert.deepEqual(readFilesList(file), ["rancher2/a.go", "docs/b.md"]);
    });
  });

  it("rejects an empty or unset COMMIT_MSG", () => {
    const result = lintCommit({ env: {}, exec: okExec });
    assert.equal(result.valid, false);
    assert.match(result.reason, /COMMIT_MSG/);
  });

  it("validates only the subject line, like CI", () => {
    const body = "x".repeat(200);
    const result = lintCommit({
      env: { COMMIT_MSG: `dev: short subject\n\n${body}` },
      exec: okExec,
    });
    assert.deepEqual(result, { valid: true });
  });

  it("rejects a subject longer than 70 characters", () => {
    const result = lintCommit({
      env: { COMMIT_MSG: `dev: ${"a".repeat(70)}` },
      exec: okExec,
    });
    assert.equal(result.valid, false);
    assert.match(result.reason, /70 characters/);
  });

  it("accepts CI-only prefixes such as feature:", () => {
    withFilesFile(["rancher2/resource.go"], (file) => {
      const result = lintCommit({
        env: { COMMIT_MSG: "feature: add thing", COMMIT_FILES_FILE: file },
        exec: okExec,
      });
      assert.deepEqual(result, { valid: true });
    });
  });

  it("requires a product prefix when product files changed", () => {
    withFilesFile(["main.go"], (file) => {
      const result = lintCommit({
        env: { COMMIT_MSG: "dev: tweak entrypoint", COMMIT_FILES_FILE: file },
        exec: okExec,
      });
      assert.equal(result.valid, false);
      assert.match(result.reason, /product/);
    });
  });

  it("rejects a product prefix when no product files changed", () => {
    withFilesFile([".gemini/skills/git/scripts/commit.js"], (file) => {
      const result = lintCommit({
        env: { COMMIT_MSG: "fix: script bug", COMMIT_FILES_FILE: file },
        exec: okExec,
      });
      assert.equal(result.valid, false);
      assert.match(result.reason, /non-product prefixes/);
    });
  });

  it("reports an unreadable COMMIT_FILES_FILE as invalid", () => {
    const result = lintCommit({
      env: {
        COMMIT_MSG: "dev: x",
        COMMIT_FILES_FILE: path.join(os.tmpdir(), "does-not-exist-lint-commit"),
      },
      exec: okExec,
    });
    assert.equal(result.valid, false);
    assert.match(result.reason, /COMMIT_FILES_FILE/);
  });

  it("CLI exits 1 with the reason on stderr for an invalid message", () => {
    assert.throws(
      () =>
        execFileSync("node", [SCRIPT], {
          env: { ...process.env, COMMIT_MSG: "bogus: nope" },
          stdio: "pipe",
        }),
      (error) => {
        assert.equal(error.status, 1);
        assert.match(error.stderr.toString(), /required prefix/);
        return true;
      },
    );
  });
});
