import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  listTestFiles,
  parseAnnotation,
  scanAnnotations,
  tierOf,
} from "../lib/annotations.js";

const tempDirs = [];

function tempDir(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "productmap-ann-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseAnnotation", () => {
  test("reads a subject, permutations and the known-defect marker anywhere", () => {
    assert.deepEqual(parseAnnotation(" file_local create  drift "), {
      subject: "file_local",
      permutations: ["create", "drift"],
      knownDefect: false,
    });
    assert.deepEqual(parseAnnotation("known-defect file_local import"), {
      subject: "file_local",
      permutations: ["import"],
      knownDefect: true,
    });
    assert.deepEqual(parseAnnotation("workflow.basic"), {
      subject: "workflow.basic",
      permutations: [],
      knownDefect: false,
    });
  });

  test("reports malformed annotations", () => {
    assert.equal(parseAnnotation("   ").error, "names no subject");
    assert.equal(parseAnnotation("known-defect").error, "names no subject");
    assert.equal(parseAnnotation("file_local").error, "names no permutation");
    assert.equal(
      parseAnnotation("workflow.basic create").error,
      "a workflow annotation takes no permutations",
    );
    assert.equal(
      parseAnnotation("feature.make create").error,
      "a feature annotation takes no permutations",
    );
    assert.equal(parseAnnotation("feature.make known-defect").error, undefined);
  });
});

describe("tierOf", () => {
  test("reads the un-negated size tag from a Go build constraint", () => {
    assert.equal(
      tierOf("a_test.go", "//go:build medium\n\npackage a\n"),
      "medium",
    );
    assert.equal(tierOf("a_test.go", "//go:build linux && large\n"), "large");
    assert.equal(
      tierOf("a_test.go", "//go:build (medium || large)\n"),
      "large",
    );
    assert.equal(tierOf("a_test.go", "//go:build !medium\n"), "small");
    assert.equal(tierOf("a_test.go", "//go:build mediumish\n"), "small");
    assert.equal(tierOf("a_test.go", "package a\n"), "small");
    assert.equal(tierOf("main.tf", "//go:build large\n"), "small");
  });

  test("reads a product-map-tier marker from other files", () => {
    assert.equal(
      tierOf("steps/a.js", "// product-map-tier: medium\nimport x from 'y';\n"),
      "medium",
    );
    assert.equal(
      tierOf("spec/a_spec.sh", "#!/bin/sh\n# product-map-tier: large\n"),
      "large",
    );
    assert.equal(tierOf("steps/a.js", "// product-map-tier: huge\n"), "small");
    assert.equal(tierOf("steps/a.js", "const a = 1;\n"), "small");
    assert.equal(
      tierOf("a_test.go", "// product-map-tier: large\npackage a\n"),
      "small",
    );
  });
});

describe("listTestFiles", () => {
  test("applies include and exclude globs and skips node_modules", () => {
    const root = tempDir({
      "test/a_test.go": "",
      "test/sub/b_test.go": "",
      "test/data/c_test.go": "",
      "test/node_modules/d_test.go": "",
      "test/e.go": "",
    });
    assert.deepEqual(listTestFiles(root, { include: ["test/**/*_test.go"] }), [
      "test/a_test.go",
      "test/data/c_test.go",
      "test/sub/b_test.go",
    ]);
    assert.deepEqual(
      listTestFiles(root, {
        include: ["test/**/*_test.go"],
        exclude: ["test/data/**"],
      }),
      ["test/a_test.go", "test/sub/b_test.go"],
    );
  });

  test("rejects a match outside the root, through ../ or a symbolic link", () => {
    const dir = tempDir({ "repo/test/a_test.go": "", "outside/x_test.go": "" });
    const root = path.join(dir, "repo");
    assert.throws(
      () => listTestFiles(root, { include: ["../outside/*_test.go"] }),
      /test glob match \.\.\/outside\/x_test\.go is outside the repository root/,
    );
    fs.symlinkSync(path.join(dir, "outside"), path.join(root, "test/link"));
    assert.throws(
      () => listTestFiles(root, { include: ["test/link/*_test.go"] }),
      /test glob match test\/link\/x_test\.go is outside the repository root/,
    );
  });
});

describe("scanAnnotations", () => {
  test("collects annotations with their location and tier", () => {
    const root = tempDir({
      "test/a_test.go":
        "//go:build medium\n\n// product-map: file_local create\nfunc TestA() {}\n",
      "test/main.tf": 'resource "x" "y" {}\n# product-map: workflow.basic\n',
      "test/none_test.go": "package none\n",
    });
    assert.deepEqual(
      scanAnnotations(root, [
        "test/a_test.go",
        "test/main.tf",
        "test/none_test.go",
      ]),
      [
        {
          file: "test/a_test.go",
          line: 3,
          tier: "medium",
          subject: "file_local",
          permutations: ["create"],
          knownDefect: false,
        },
        {
          file: "test/main.tf",
          line: 2,
          tier: "small",
          subject: "workflow.basic",
          permutations: [],
          knownDefect: false,
        },
      ],
    );
  });
});
