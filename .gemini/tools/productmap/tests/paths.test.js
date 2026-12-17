import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { insideRoot, realPath } from "../lib/paths.js";

const tempDirs = [];

/** A real (symlink-free) temporary directory holding a `repo` root and an `outside` sibling. */
function layout() {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "productmap-paths-")),
  );
  tempDirs.push(dir);
  const root = path.join(dir, "repo");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  return { root, outside };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("insideRoot", () => {
  test("rejects a dangling symbolic link whose target is outside the root", () => {
    const { root, outside } = layout();
    fs.symlinkSync(
      path.join(outside, "MATRIX.md"),
      path.join(root, "MATRIX.md"),
    );
    assert.throws(
      () => insideRoot(root, root, "MATRIX.md", "matrix file"),
      /the product map's matrix file MATRIX\.md is outside the repository root/,
    );
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test("rejects a dangling link that points through another dangling link out of the root", () => {
    const { root, outside } = layout();
    fs.symlinkSync(
      path.join(outside, "gone", "MATRIX.md"),
      path.join(root, "second"),
    );
    fs.symlinkSync("second", path.join(root, "first"));
    assert.throws(
      () => insideRoot(root, root, "first", "matrix file"),
      /is outside the repository root/,
    );
  });

  test("accepts a dangling link whose target is inside the root", () => {
    const { root } = layout();
    fs.symlinkSync("generated/MATRIX.md", path.join(root, "MATRIX.md"));
    assert.equal(
      insideRoot(root, root, "MATRIX.md", "matrix file"),
      path.join(root, "MATRIX.md"),
    );
  });

  test("accepts a missing path under a regular file", () => {
    const { root } = layout();
    fs.writeFileSync(path.join(root, "file.txt"), "");
    assert.equal(
      insideRoot(root, root, "file.txt/child", "matrix file"),
      path.join(root, "file.txt", "child"),
    );
  });
});

describe("realPath", () => {
  test("replaces a dangling link by its target and keeps the missing rest", () => {
    const { root, outside } = layout();
    fs.symlinkSync(path.join(outside, "gone"), path.join(root, "link"));
    assert.equal(
      realPath(path.join(root, "link", "a", "b")),
      path.join(outside, "gone", "a", "b"),
    );
  });

  test("gives up on a symbolic link loop", () => {
    const { root } = layout();
    fs.symlinkSync("b", path.join(root, "a"));
    fs.symlinkSync("a", path.join(root, "b"));
    assert.throws(
      () => realPath(path.join(root, "a")),
      /too many levels of symbolic links/,
    );
  });
});
