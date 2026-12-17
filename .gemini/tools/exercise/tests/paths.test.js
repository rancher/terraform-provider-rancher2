import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { getGeminiTmpDir, getRepoRoot } from "../lib/paths.js";

describe("getRepoRoot", () => {
  it("returns the trimmed git top-level", async () => {
    const run = async (file, args) => {
      assert.equal(file, "git");
      assert.deepEqual(args, ["rev-parse", "--show-toplevel"]);
      return { stdout: "/work/repo\n" };
    };
    assert.equal(
      await getRepoRoot({ run, cwd: () => "/elsewhere" }),
      "/work/repo",
    );
  });

  it("falls back to the current directory when git fails", async () => {
    const run = async () => {
      throw new Error("not a git repository");
    };
    assert.equal(
      await getRepoRoot({ run, cwd: () => "/elsewhere" }),
      "/elsewhere",
    );
  });

  it("falls back to the current directory when git prints nothing", async () => {
    const run = async () => ({ stdout: "  \n" });
    assert.equal(
      await getRepoRoot({ run, cwd: () => "/elsewhere" }),
      "/elsewhere",
    );
  });

  it("uses the process working directory as the default fallback", async () => {
    const run = async () => {
      throw new Error("git not installed");
    };
    assert.equal(await getRepoRoot({ run }), process.cwd());
  });
});

describe("getGeminiTmpDir", () => {
  it("puts the scratch directory under .gemini/tmp of a repository root", () => {
    assert.equal(
      getGeminiTmpDir("/work/repo"),
      path.join("/work/repo", ".gemini", "tmp"),
    );
  });

  it("uses tmp directly when the root is the .gemini directory", () => {
    assert.equal(
      getGeminiTmpDir("/work/repo/.gemini"),
      path.join("/work/repo/.gemini", "tmp"),
    );
  });

  it("resolves the current directory when no root is given", () => {
    assert.equal(getGeminiTmpDir(), getGeminiTmpDir(process.cwd()));
  });
});
