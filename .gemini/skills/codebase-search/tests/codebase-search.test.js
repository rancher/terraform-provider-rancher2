import assert from "node:assert";
import { Buffer } from "node:buffer";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { URL, fileURLToPath } from "node:url";
import globToRegExp from "glob-to-regexp";
import { extractText, parseExtractArgs } from "../scripts/extract-text.js";
import {
  enumerateDirectories,
  filterByGlob,
  findFiles,
  getIgnoredDirectories,
  parseFindFilesArgs,
} from "../scripts/find-files.js";
import {
  collapseSeparators,
  grepContent,
  parseGrepArgs,
  parseRgaLineFile,
} from "../scripts/grep.js";
import { launchInteractive } from "../scripts/interactive.js";
import {
  escapesRoot,
  fileExists,
  filterExcludedByAIExclude,
  getRepoRoot,
  isCommandAvailable,
  isExcludedByAIExclude,
  resolveSearchBinary,
  runCommand,
  stripDotSlash,
  truncateOutput,
  truncateStringToByteLimit,
  validateRepoPath,
} from "../scripts/utils.js";

/**
 * Safely runs a test with a temporary .aiexclude policy, restoring any pre-existing
 * .aiexclude file when finished instead of unconditionally deleting it.
 */
async function withAIExclude(root, content, fn) {
  const aiexcludePath = path.join(root, ".aiexclude");
  let previousContent = null;
  let existed = false;
  try {
    previousContent = await fs.readFile(aiexcludePath, "utf8");
    existed = true;
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
  }

  await fs.writeFile(aiexcludePath, content, "utf8");
  try {
    return await fn(aiexcludePath);
  } finally {
    if (existed && previousContent !== null) {
      await fs.writeFile(aiexcludePath, previousContent, "utf8");
    } else {
      await fs.rm(aiexcludePath, { force: true });
    }
  }
}

test("codebase-search skill - utils.js", async (t) => {
  await t.test(
    "getRepoRoot resolves repository root containing .git",
    async () => {
      const root = await getRepoRoot();
      assert.ok(root, "Repository root should not be empty");
      const gitPath = path.join(root, ".git");
      const exists = await fileExists(gitPath);
      assert.strictEqual(exists, true, ".git must exist in repo root");
    },
  );

  await t.test("fileExists identifies existing and missing files", async () => {
    const root = await getRepoRoot();
    assert.strictEqual(
      await fileExists(path.join(root, ".gemini/system.md")),
      true,
    );
    assert.strictEqual(
      await fileExists(path.join(root, "non-existent-file-xyz.abc")),
      false,
    );
  });

  await t.test(
    "isCommandAvailable identifies present and absent binaries",
    async () => {
      assert.strictEqual(await isCommandAvailable("node"), true);
      assert.strictEqual(
        await isCommandAvailable("command-that-does-not-exist-xyz123"),
        false,
      );
    },
  );

  await t.test("resolveSearchBinary resolves rga or rg", async () => {
    const binary = await resolveSearchBinary(true);
    assert.ok(
      binary === "rga" || binary === "rg",
      `Expected rga or rg, got: ${binary}`,
    );
  });

  await t.test(
    "runCommand executes command with stdio pipe and captures output",
    async () => {
      const res = await runCommand("node", [
        "-e",
        'console.log("hello-search")',
      ]);
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.code, 0);
      assert.strictEqual(res.stdout.trim(), "hello-search");
    },
  );

  await t.test(
    "runCommand handles non-zero exit codes gracefully without throwing",
    async () => {
      const res = await runCommand("node", ["-e", "process.exit(2)"]);
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.code, 2);
    },
  );

  await t.test("truncateOutput truncates lines and bytes appropriately", () => {
    const shortText = "line1\nline2\nline3";
    const resShort = truncateOutput(shortText, { maxLines: 10 });
    assert.strictEqual(resShort.truncated, false);
    assert.strictEqual(resShort.shownLines, 3);
    assert.strictEqual(resShort.totalLines, 3);

    const longText = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join(
      "\n",
    );
    const resLong = truncateOutput(longText, { maxLines: 5 });
    assert.strictEqual(resLong.truncated, true);
    assert.strictEqual(resLong.shownLines, 5);
    assert.strictEqual(resLong.totalLines, 20);
    assert.ok(resLong.text.includes("15 additional lines truncated"));
  });

  await t.test(
    "truncateOutput strictly bounds total output and notice by maxBytes",
    () => {
      const hugeLine = "x".repeat(500);
      for (const maxBytes of [10, 50, 150, 300]) {
        const res = truncateOutput(hugeLine, { maxBytes });
        assert.strictEqual(res.truncated, true);
        assert.ok(
          Buffer.byteLength(res.text, "utf8") <= maxBytes,
          `Expected byte length <= ${maxBytes}, got ${Buffer.byteLength(res.text, "utf8")}`,
        );
      }
    },
  );

  await t.test(
    "truncateStringToByteLimit and truncateOutput handle multi-byte UTF-8 boundaries without byte inflation",
    () => {
      const emojiStr = "👋".repeat(50);
      for (let limit = 1; limit <= 20; limit++) {
        const res = truncateStringToByteLimit(emojiStr, limit);
        assert.ok(
          Buffer.byteLength(res, "utf8") <= limit,
          `Expected <= ${limit} bytes, got ${Buffer.byteLength(res, "utf8")}`,
        );
        assert.ok(
          !res.includes("\uFFFD"),
          "Should never contain replacement characters",
        );
      }

      const multiByteText = "🎉".repeat(200);
      for (const maxBytes of [15, 30, 80, 120]) {
        const res = truncateOutput(multiByteText, { maxBytes });
        assert.strictEqual(res.truncated, true);
        assert.ok(
          Buffer.byteLength(res.text, "utf8") <= maxBytes,
          `Expected total text <= ${maxBytes} bytes, got ${Buffer.byteLength(res.text, "utf8")}`,
        );
        assert.ok(
          !res.text.includes("\uFFFD"),
          "Should never contain replacement characters",
        );
      }
    },
  );

  await t.test(
    "validateRepoPath validates repository boundaries and rejects traversal",
    async () => {
      const root = await getRepoRoot();
      const valid = await validateRepoPath("package.json", root);
      assert.strictEqual(valid.valid, true);

      const escape = await validateRepoPath("../../outside-file.txt", root);
      assert.strictEqual(escape.valid, false);
      assert.ok(
        escape.error && escape.error.includes("escapes repository root"),
      );

      const absEscape = await validateRepoPath("/var/log/system.log", root);
      assert.strictEqual(absEscape.valid, false);
      assert.ok(
        absEscape.error && absEscape.error.includes("escapes repository root"),
      );
    },
  );

  await t.test(
    "validateRepoPath rejects path when ancestor directory is a symlink pointing outside repository root",
    async () => {
      const root = await getRepoRoot();
      const linkPath = path.join(root, "test-ancestor-escape-symlink");
      await fs.symlink(os.tmpdir(), linkPath);
      try {
        const res = await validateRepoPath(
          "test-ancestor-escape-symlink/nonexistent-descendant.txt",
          root,
        );
        assert.strictEqual(res.valid, false);
        assert.ok(res.error && res.error.includes("escapes repository root"));
      } finally {
        await fs.unlink(linkPath);
      }
    },
  );

  await t.test(
    "isExcludedByAIExclude returns false when .aiexclude does not exist",
    async () => {
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "no-aiexclude-single-"),
      );
      try {
        const res = await isExcludedByAIExclude(
          path.join(tmpDir, "package.json"),
          tmpDir,
        );
        assert.strictEqual(res, false);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "filterExcludedByAIExclude returns all paths when .aiexclude does not exist",
    async () => {
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "no-aiexclude-filter-"),
      );
      try {
        const paths = ["package.json", "README.md"];
        const res = await filterExcludedByAIExclude(paths, tmpDir);
        assert.deepStrictEqual(res, paths);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "filterExcludedByAIExclude filters directory paths when descendant files or directories are excluded",
    async () => {
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "aiexclude-dir-test-"),
      );
      try {
        await runCommand("git", ["init"], { cwd: tmpDir });
        await fs.writeFile(
          path.join(tmpDir, ".aiexclude"),
          "secret_dir/\n",
          "utf8",
        );
        await fs.mkdir(path.join(tmpDir, "secret_dir"), { recursive: true });
        await fs.mkdir(path.join(tmpDir, "allowed_dir"), { recursive: true });
        await fs.writeFile(
          path.join(tmpDir, "secret_dir", "hidden.txt"),
          "secret",
          "utf8",
        );
        await fs.writeFile(
          path.join(tmpDir, "allowed_dir", "public.txt"),
          "public",
          "utf8",
        );

        const dirs = ["secret_dir", "allowed_dir"];
        const filtered = await filterExcludedByAIExclude(dirs, tmpDir);
        assert.deepStrictEqual(filtered, ["allowed_dir"]);

        const isSecExcluded = await isExcludedByAIExclude(
          path.join(tmpDir, "secret_dir"),
          tmpDir,
        );
        assert.strictEqual(isSecExcluded, true);
        const isAllowedExcluded = await isExcludedByAIExclude(
          path.join(tmpDir, "allowed_dir"),
          tmpDir,
        );
        assert.strictEqual(isAllowedExcluded, false);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "filterExcludedByAIExclude handles large path arrays without OS argument limit errors",
    async () => {
      const root = await getRepoRoot();
      const largePaths = Array.from(
        { length: 5000 },
        (_, i) => `src/file_${i}.js`,
      );
      const filtered = await filterExcludedByAIExclude(largePaths, root);
      assert.strictEqual(filtered.length, 5000);
    },
  );

  await t.test("escapesRoot only flags real parent traversal", () => {
    assert.strictEqual(escapesRoot(".."), true);
    assert.strictEqual(escapesRoot(`..${path.sep}etc`), true);
    assert.strictEqual(escapesRoot("/etc"), true);
    assert.strictEqual(escapesRoot("..cache"), false);
    assert.strictEqual(escapesRoot("dir/..hidden"), false);
    assert.strictEqual(escapesRoot(""), false);
  });

  await t.test(
    "validateRepoPath accepts names that begin with ..",
    async () => {
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "dotdot-name-test-"),
      );
      try {
        await fs.mkdir(path.join(tmpDir, "..cache"));
        const ok = await validateRepoPath("..cache", tmpDir);
        assert.strictEqual(ok.valid, true);
        const missing = await validateRepoPath(
          "..not-yet-created/file",
          tmpDir,
        );
        assert.strictEqual(missing.valid, true);
        const escaped = await validateRepoPath("../outside", tmpDir);
        assert.strictEqual(escaped.valid, false);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  await t.test("runCommand writes input to stdin and closes it", async () => {
    const res = await runCommand("cat", [], { input: "a\0b\n" });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.stdout, "a\0b\n");
  });

  await t.test(
    "scripts run their main entry when invoked without the .js extension",
    async () => {
      const scriptsDir = fileURLToPath(new URL("../scripts/", import.meta.url));
      for (const name of [
        "grep",
        "find-files",
        "extract-text",
        "interactive",
      ]) {
        const help = await runCommand(process.execPath, [
          path.join(scriptsDir, name),
          "-h",
        ]);
        assert.strictEqual(help.code, 0, `${name}: ${help.stderr}`);
        assert.match(help.stdout, /Usage:/, `${name} printed no usage`);
      }
      const bad = await runCommand(process.execPath, [
        path.join(scriptsDir, "grep"),
        "--no-such-flag",
      ]);
      assert.strictEqual(bad.code, 1);
    },
  );
});

test("codebase-search skill - find-files.js", async (t) => {
  await t.test(
    "parseFindFilesArgs prevents partial parsing of non-integer values",
    () => {
      const opts = parseFindFilesArgs(["-l", "1.5"]);
      assert.ok(
        opts.error &&
          opts.error.includes("requires a positive integer, got '1.5'"),
      );

      const opts2 = parseFindFilesArgs(["--max-depth", "2.5"]);
      assert.ok(
        opts2.error &&
          opts2.error.includes("requires a non-negative integer, got '2.5'"),
      );
    },
  );
  await t.test("parseFindFilesArgs defaults and help flag", () => {
    const opts = parseFindFilesArgs([]);
    assert.strictEqual(opts.pattern, "");
    assert.strictEqual(opts.searchPath, ".");
    assert.strictEqual(opts.type, "file");
    assert.strictEqual(opts.limit, 100);
    assert.strictEqual(opts.json, false);
    assert.strictEqual(opts.help, false);

    const helpOpts = parseFindFilesArgs(["--help"]);
    assert.strictEqual(helpOpts.help, true);
  });

  await t.test(
    "parseFindFilesArgs rejects unknown dash-prefixed options with error",
    () => {
      const opts = parseFindFilesArgs(["--ignore-csae"]);
      assert.ok(
        opts.error && opts.error.includes("Unknown option: --ignore-csae"),
      );
    },
  );

  await t.test(
    "parseFindFilesArgs parses positional pattern and searchPath",
    () => {
      const opts = parseFindFilesArgs(["provider", "internal/"]);
      assert.strictEqual(opts.pattern, "provider");
      assert.strictEqual(opts.searchPath, "internal/");
    },
  );

  await t.test(
    "parseFindFilesArgs assigns single positional directory path to searchPath when filter options are present",
    () => {
      const opts = parseFindFilesArgs(["-e", "go", "internal/"]);
      assert.strictEqual(opts.pattern, "");
      assert.strictEqual(opts.searchPath, "internal/");
      assert.deepStrictEqual(opts.extensions, ["go"]);

      const opts2 = parseFindFilesArgs(["-t", "dir", "./internal"]);
      assert.strictEqual(opts2.pattern, "");
      assert.strictEqual(opts2.searchPath, "./internal");

      const opts3 = parseFindFilesArgs(["-m", "2", "src/"]);
      assert.strictEqual(opts3.pattern, "");
      assert.strictEqual(opts3.searchPath, "src/");

      const optsPattern = parseFindFilesArgs([
        "-e",
        "go",
        "provider",
        "internal/",
      ]);
      assert.strictEqual(optsPattern.pattern, "provider");
      assert.strictEqual(optsPattern.searchPath, "internal/");
    },
  );

  await t.test("parseFindFilesArgs parses flags and options", () => {
    const opts = parseFindFilesArgs([
      "-p",
      "*.go",
      "-d",
      "internal/provider",
      "-e",
      "go,md",
      "-t",
      "dir",
      "-m",
      "3",
      "--hidden",
      "--no-ignore",
      "-s",
      "-l",
      "25",
      "--json",
    ]);
    assert.strictEqual(opts.pattern, "*.go");
    assert.strictEqual(opts.searchPath, "internal/provider");
    assert.deepStrictEqual(opts.extensions, ["go", "md"]);
    assert.strictEqual(opts.type, "dir");
    assert.strictEqual(opts.maxDepth, 3);
    assert.strictEqual(opts.hidden, true);
    assert.strictEqual(opts.noIgnore, true);
    assert.strictEqual(opts.caseSensitive, true);
    assert.strictEqual(opts.limit, 25);
    assert.strictEqual(opts.json, true);
  });

  await t.test(
    "parseFindFilesArgs avoids swallowing subsequent flags when option values are omitted",
    () => {
      const opts = parseFindFilesArgs(["-m", "--json", "provider"]);
      assert.ok(
        opts.error &&
          opts.error.includes("Option '-m' requires a numeric value"),
      );
      assert.strictEqual(opts.json, true);

      const opts2 = parseFindFilesArgs(["-l", "--json", "provider"]);
      assert.ok(
        opts2.error &&
          opts2.error.includes("Option '-l' requires a numeric value"),
      );
      assert.strictEqual(opts2.json, true);

      const opts3 = parseFindFilesArgs(["-m", "invalid", "--json"]);
      assert.ok(
        opts3.error &&
          opts3.error.includes("Option '-m' requires a non-negative integer"),
      );
      assert.strictEqual(opts3.json, true);

      const optsP = parseFindFilesArgs(["-p"]);
      assert.ok(
        optsP.error && optsP.error.includes("Option '-p' requires a value"),
      );

      const optsD = parseFindFilesArgs(["-d", "--json"]);
      assert.ok(
        optsD.error && optsD.error.includes("Option '-d' requires a value"),
      );

      const optsNegM = parseFindFilesArgs(["-m", "-2"]);
      assert.ok(
        optsNegM.error &&
          optsNegM.error.includes("requires a non-negative integer, got '-2'"),
      );

      const optsNegL = parseFindFilesArgs(["-l", "-5"]);
      assert.ok(
        optsNegL.error &&
          optsNegL.error.includes("requires a positive integer, got '-5'"),
      );
    },
  );

  await t.test(
    "findFiles returns error when options.error is present",
    async () => {
      const res = await findFiles({ error: "Invalid argument value" });
      assert.strictEqual(res.error, "Invalid argument value");
      assert.strictEqual(res.total, 0);
      assert.deepStrictEqual(res.files, []);
    },
  );

  await t.test(
    "findFiles delegates to runCmd with appropriate arguments",
    async () => {
      let capturedArgs = [];
      let capturedBinary = "";

      const mockRunCmd = async (bin, args) => {
        capturedBinary = bin;
        capturedArgs = args;
        return {
          success: true,
          code: 0,
          stdout:
            "internal/provider/provider.go\ninternal/provider/provider_test.go\n",
          stderr: "",
        };
      };

      const res = await findFiles(
        {
          pattern: "provider",
          searchPath: "internal/",
          extensions: ["go"],
          type: "file",
          maxDepth: 2,
          hidden: true,
          noIgnore: true,
          limit: 10,
        },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );

      assert.strictEqual(capturedBinary, "rga");
      assert.ok(capturedArgs.includes("--files"));
      assert.ok(capturedArgs.includes("--hidden"));
      assert.ok(capturedArgs.includes("--no-ignore"));
      assert.ok(capturedArgs.includes("--max-depth"));
      assert.ok(capturedArgs.includes("*.go"));
      assert.ok(
        capturedArgs.includes("internal") || capturedArgs.includes("internal/"),
      );
      assert.strictEqual(res.files.length, 2);
      assert.strictEqual(res.total, 2);
      assert.strictEqual(res.truncated, false);
    },
  );

  await t.test("findFiles enforces limit and truncation", async () => {
    const mockRunCmd = async () => ({
      success: true,
      code: 0,
      stdout: "file1.txt\nfile2.txt\nfile3.txt\nfile4.txt\nfile5.txt\n",
      stderr: "",
    });

    const res = await findFiles(
      { limit: 3 },
      { runCmd: mockRunCmd, searchBinary: "rga" },
    );
    assert.strictEqual(res.files.length, 3);
    assert.strictEqual(res.total, 5);
    assert.strictEqual(res.truncated, true);
  });

  await t.test("findFiles handles command error", async () => {
    const mockRunCmd = async () => ({
      success: false,
      code: 2,
      stdout: "",
      stderr: "Directory not found",
    });

    const res = await findFiles(
      { searchPath: "invalid/path" },
      { runCmd: mockRunCmd, searchBinary: "rga" },
    );
    assert.strictEqual(res.error, "Directory not found");
    assert.strictEqual(res.files.length, 0);
  });

  await t.test(
    "findFiles treats code 1 with non-empty stderr as an error",
    async () => {
      const mockRunCmd = async () => ({
        success: false,
        code: 1,
        stdout: "",
        stderr: "Permission denied",
      });

      const res = await findFiles(
        { searchPath: "restricted/" },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );
      assert.strictEqual(res.error, "Permission denied");
      assert.strictEqual(res.files.length, 0);
    },
  );

  await t.test(
    "findFiles rejects search paths escaping repository root",
    async () => {
      const res = await findFiles({ searchPath: "../../etc" });
      assert.ok(res.error && res.error.includes("escapes repository root"));
      assert.strictEqual(res.files.length, 0);
    },
  );

  await t.test(
    "findFiles integration test with real binary finds repository files",
    async () => {
      const res = await findFiles({ pattern: "README.md", limit: 10 });
      assert.ok(res.files.some((f) => f.includes("README.md")));
    },
  );

  await t.test(
    "findFiles detects bracket-based globs and passes -g to rga without substring filtering",
    async () => {
      let capturedArgs = [];
      const mockRunCmd = async (bin, args) => {
        capturedArgs = args;
        return {
          success: true,
          code: 0,
          stdout: "internal/provider/provider.go\n",
          stderr: "",
        };
      };

      const res = await findFiles(
        { pattern: "[a-z].go" },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );

      assert.ok(capturedArgs.includes("-g"));
      assert.ok(capturedArgs.includes("[a-z].go"));
      assert.strictEqual(res.files.length, 1);
      assert.strictEqual(res.files[0], "internal/provider/provider.go");
    },
  );

  await t.test(
    "findFiles passes --glob-case-insensitive when caseSensitive is false and omits it when true",
    async () => {
      let capturedCaseInsensitive = [];
      let capturedCaseSensitive = [];

      const mockRunCmdInsensitive = async (bin, args) => {
        capturedCaseInsensitive = args;
        return { success: true, code: 0, stdout: "", stderr: "" };
      };
      const mockRunCmdSensitive = async (bin, args) => {
        capturedCaseSensitive = args;
        return { success: true, code: 0, stdout: "", stderr: "" };
      };

      await findFiles(
        { caseSensitive: false, extensions: ["md"] },
        { runCmd: mockRunCmdInsensitive, searchBinary: "rga" },
      );
      assert.ok(capturedCaseInsensitive.includes("--glob-case-insensitive"));

      await findFiles(
        { caseSensitive: true, extensions: ["md"] },
        { runCmd: mockRunCmdSensitive, searchBinary: "rga" },
      );
      assert.ok(!capturedCaseSensitive.includes("--glob-case-insensitive"));
    },
  );

  await t.test("globToRegExp converts wildcards and brackets properly", () => {
    const rx1 = globToRegExp("*test*", { extended: true });
    assert.strictEqual(rx1.test("my_test"), true);
    assert.strictEqual(rx1.test("test"), true);
    assert.strictEqual(rx1.test("my_test_dir"), true);

    const rx2 = globToRegExp("test*", { extended: true });
    assert.strictEqual(rx2.test("testing"), true);
    assert.strictEqual(rx2.test("test"), true);
    assert.strictEqual(rx2.test("my_test"), false);

    const rx3 = globToRegExp("test[1-3]", { extended: true });
    assert.strictEqual(rx3.test("test2"), true);
    assert.strictEqual(rx3.test("test9"), false);
  });

  await t.test(
    "findFiles correctly filters directories when type is dir with glob pattern",
    async () => {
      const mockRunCmd = async () => ({
        success: true,
        code: 0,
        stdout:
          "internal/provider/provider.go\n" +
          "internal/provider/file_client/client.go\n" +
          "test/local/basic/basic_test.go\n",
        stderr: "",
      });

      const res = await findFiles(
        { pattern: "*provider*", type: "dir" },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );

      assert.ok(res.files.includes("internal/provider"));
      assert.ok(!res.files.includes("test/local"));
      assert.ok(!res.files.includes("test"));
    },
  );

  await t.test(
    "findFiles bounds output by maxBytes preserving whole path records without slicing partial paths",
    async () => {
      const mockRunCmd = async () => ({
        success: true,
        code: 0,
        stdout:
          "path/to/very/long/first/file_one.go\n" +
          "path/to/very/long/second/file_two.go\n" +
          "path/to/very/long/third/file_three.go\n",
        stderr: "",
      });

      // Byte length of first file is 34 bytes. With maxBytes: 40, only the first whole record fits.
      const res = await findFiles(
        { pattern: "", maxBytes: 40 },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );
      assert.strictEqual(res.total, 3);
      assert.deepStrictEqual(res.files, [
        "path/to/very/long/first/file_one.go",
      ]);
      assert.strictEqual(res.truncated, true);

      // If maxBytes is smaller than the first file path, no partial prefix is returned
      const resSmall = await findFiles(
        { pattern: "", maxBytes: 15 },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );
      assert.strictEqual(resSmall.total, 3);
      assert.deepStrictEqual(resSmall.files, []);
      assert.strictEqual(resSmall.truncated, true);
    },
  );

  await t.test(
    "findFiles blocks access and returns error when searchPath is covered by .aiexclude",
    async () => {
      let binaryInvoked = false;
      const mockRunCmd = async () => {
        binaryInvoked = true;
        return {
          success: true,
          code: 0,
          stdout: "secret-file.js\n",
          stderr: "",
        };
      };

      const root = await getRepoRoot();
      const blockedDir = path.join(root, "blocked-find-dir");
      await fs.mkdir(blockedDir, { recursive: true });
      try {
        await withAIExclude(root, "blocked-find-dir/\n", async () => {
          const res = await findFiles(
            { searchPath: "blocked-find-dir" },
            { runCmd: mockRunCmd, searchBinary: "rga" },
          );
          assert.strictEqual(
            binaryInvoked,
            false,
            "Search binary must not be invoked for blocked target",
          );
          assert.ok(
            res.error && res.error.includes("blocked by .aiexclude policy"),
          );
          assert.deepStrictEqual(res.files, []);
        });
      } finally {
        await fs.rm(blockedDir, { recursive: true, force: true });
      }
    },
  );

  await t.test("filterByGlob filters directories and files correctly", () => {
    const dirs = [
      "internal/provider",
      "test/local/basic",
      "test/local/protected",
    ];
    const lines = [
      "internal/provider/provider.go",
      "test/local/basic/basic_test.go",
    ];
    const options = { type: "all", caseSensitive: false };

    const result = filterByGlob("*provider*", dirs, lines, options);

    assert.strictEqual(result.error, undefined);
    assert.deepStrictEqual(result.filteredDirs, ["internal/provider"]);
    assert.deepStrictEqual(result.lines, ["internal/provider/provider.go"]);
  });

  await t.test("filterByGlob returns error for invalid pattern", () => {
    const result = filterByGlob("{", [], [], {});
    assert.ok(result.error && result.error.includes("Invalid glob pattern"));
  });

  await t.test(
    "enumerateDirectories walks directories and respects hidden and depth filters",
    async () => {
      const mockFsReaddir = async (dirPath) => {
        if (dirPath === ".") {
          return [
            { name: "src", isDirectory: () => true },
            { name: ".git", isDirectory: () => true },
            { name: "file.txt", isDirectory: () => false },
          ];
        }
        if (dirPath === "src") {
          return [{ name: "sub", isDirectory: () => true }];
        }
        return [];
      };

      const defaultDirs = await enumerateDirectories(".", {
        fsReaddir: mockFsReaddir,
      });
      assert.deepStrictEqual(defaultDirs, ["src", "src/sub"]);

      const depthOne = await enumerateDirectories(".", {
        maxDepth: 1,
        fsReaddir: mockFsReaddir,
      });
      assert.deepStrictEqual(depthOne, ["src"]);

      const withHidden = await enumerateDirectories(".", {
        hidden: true,
        noIgnore: true,
        fsReaddir: mockFsReaddir,
      });
      assert.ok(withHidden.includes(".git"));
    },
  );

  await t.test(
    "enumerateDirectories filters out gitignored directories when noIgnore is false",
    async () => {
      const mockFsReaddir = async (dirPath) => {
        if (dirPath === ".") {
          return [
            { name: "bin", isDirectory: () => true },
            { name: "dist", isDirectory: () => true },
            { name: "src", isDirectory: () => true },
          ];
        }
        return [];
      };

      const mockCheckIgnore = async () => {
        return new Set(["bin", "dist"]);
      };

      const cleanDirs = await enumerateDirectories(".", {
        fsReaddir: mockFsReaddir,
        checkIgnoreFn: mockCheckIgnore,
        noIgnore: false,
      });
      assert.deepStrictEqual(cleanDirs, ["src"]);

      const allDirs = await enumerateDirectories(".", {
        fsReaddir: mockFsReaddir,
        checkIgnoreFn: mockCheckIgnore,
        noIgnore: true,
      });
      assert.deepStrictEqual(allDirs, ["bin", "dist", "src"]);
    },
  );

  await t.test(
    "enumerateDirectories walks from repoRoot when called with relative path and repoRoot",
    async () => {
      const root = await getRepoRoot();
      const dirs = await enumerateDirectories(".gemini/skills", {
        repoRoot: root,
      });
      assert.ok(dirs.length > 0);
      assert.ok(dirs.some((d) => d.startsWith(".gemini/skills/")));
    },
  );

  await t.test(
    "getIgnoredDirectories returns empty set for empty input",
    async () => {
      const root = await getRepoRoot();
      const res = await getIgnoredDirectories([], root);
      assert.strictEqual(res.size, 0);
    },
  );

  await t.test(
    "getIgnoredDirectories throws error on non-zero exit code with stderr",
    async () => {
      await assert.rejects(async () => {
        await getIgnoredDirectories(
          ["bin"],
          "/non-existent-dir-for-git-check-ignore-xyz",
        );
      }, /git check-ignore failed with code/);
    },
  );

  await t.test(
    "findFiles with type dir returns empty directories when no files are returned",
    async () => {
      const mockRunCmd = async () => ({
        success: true,
        code: 0,
        stdout: "",
        stderr: "",
      });
      const mockEnumerate = async () => ["empty-dir", "empty-dir/nested"];

      const res = await findFiles(
        { type: "dir" },
        {
          runCmd: mockRunCmd,
          searchBinary: "rga",
          enumerateDirs: mockEnumerate,
        },
      );
      assert.strictEqual(res.total, 2);
      assert.deepStrictEqual(res.files, ["empty-dir", "empty-dir/nested"]);
    },
  );

  await t.test(
    "parseFindFilesArgs rejects positionals beyond the unset slots",
    () => {
      assert.strictEqual(
        parseFindFilesArgs(["a", "b", "c"]).error,
        "Unexpected argument: 'c'",
      );
      assert.strictEqual(
        parseFindFilesArgs(["-p", "x", "dir", "extra"]).error,
        "Unexpected argument: 'extra'",
      );
      assert.strictEqual(
        parseFindFilesArgs(["-d", "dir", "pat", "extra"]).error,
        "Unexpected argument: 'extra'",
      );
      assert.strictEqual(
        parseFindFilesArgs(["-p", "x", "-d", "y", "z"]).error,
        "Unexpected argument: 'z'",
      );

      const patternFlag = parseFindFilesArgs(["-p", "x", "dir"]);
      assert.strictEqual(patternFlag.error, undefined);
      assert.strictEqual(patternFlag.searchPath, "dir");

      const pathFlag = parseFindFilesArgs(["-d", "dir", "pat"]);
      assert.strictEqual(pathFlag.pattern, "pat");
      assert.strictEqual(pathFlag.searchPath, "dir");
    },
  );

  await t.test(
    "parseFindFilesArgs treats arguments after -- as positionals",
    () => {
      const opts = parseFindFilesArgs(["--", "-foo", "--json"]);
      assert.strictEqual(opts.error, undefined);
      assert.strictEqual(opts.pattern, "-foo");
      assert.strictEqual(opts.searchPath, "--json");
      assert.strictEqual(opts.json, false);
    },
  );

  await t.test(
    "parseFindFilesArgs marks a lone path-like positional as a possible search path",
    () => {
      const opts = parseFindFilesArgs(["internal/"]);
      assert.strictEqual(opts.pattern, "internal/");
      assert.strictEqual(opts.patternMayBePath, true);

      const bare = parseFindFilesArgs(["internal"]);
      assert.strictEqual(bare.patternMayBePath, undefined);

      const filtered = parseFindFilesArgs(["-e", "go", "internal/"]);
      assert.strictEqual(filtered.searchPath, "internal/");
      assert.strictEqual(filtered.pattern, "");
    },
  );

  await t.test(
    "findFiles searches an existing directory named by a path-like pattern",
    async () => {
      let captured = [];
      const mockRunCmd = async (bin, args) => {
        captured = args;
        return {
          success: true,
          code: 0,
          stdout: ".gemini/skills/x/SKILL.md\n",
          stderr: "",
        };
      };
      const res = await findFiles(
        { pattern: ".gemini/skills", patternMayBePath: true, type: "file" },
        { runCmd: mockRunCmd, searchBinary: "rg" },
      );
      assert.deepStrictEqual(captured.slice(-2), ["--", ".gemini/skills"]);
      assert.deepStrictEqual(res.files, [".gemini/skills/x/SKILL.md"]);

      const missing = await findFiles(
        { pattern: "no/such/dir", patternMayBePath: true, type: "file" },
        { runCmd: mockRunCmd, searchBinary: "rg" },
      );
      assert.deepStrictEqual(captured.slice(-2), ["--", "."]);
      assert.strictEqual(missing.total, 0);
    },
  );

  await t.test(
    "findFiles intersects extension filters with a glob pattern",
    async () => {
      const all = ["a.go", "pkg/b_test.go", "c_test.md", "d.md"];
      let captured = [];
      // Emulates rg, which returns files matching ANY of the -g include globs.
      const mockRunCmd = async (bin, args) => {
        captured = args;
        const globs = args.filter((a, i) => args[i - 1] === "-g");
        const regs = globs.map((g) =>
          globToRegExp(g, { extended: true, flags: "i" }),
        );
        const out = all.filter(
          (file) =>
            regs.length === 0 || regs.some((r) => r.test(path.basename(file))),
        );
        return {
          success: true,
          code: 0,
          stdout: out.join("\n") + "\n",
          stderr: "",
        };
      };
      const res = await findFiles(
        { pattern: "*test*", extensions: ["go"], type: "file" },
        { runCmd: mockRunCmd, searchBinary: "rg" },
      );
      assert.ok(!captured.includes("*test*"));
      assert.deepStrictEqual(res.files, ["pkg/b_test.go"]);

      // type all: rg gets only the extension globs, and the glob is applied to files with the directories
      const resAll = await findFiles(
        {
          pattern: "*test*",
          extensions: ["go"],
          type: "all",
          limit: 10000,
          maxBytes: 10000000,
        },
        { runCmd: mockRunCmd, searchBinary: "rg" },
      );
      assert.ok(!captured.includes("*test*"));
      assert.ok(resAll.files.includes("pkg/b_test.go"));
      for (const excluded of ["a.go", "c_test.md", "d.md"]) {
        assert.ok(!resAll.files.includes(excluded), excluded);
      }
    },
  );

  await t.test("findFiles passes -- before the search path", async () => {
    let captured = [];
    const mockRunCmd = async (bin, args) => {
      captured = args;
      return { success: true, code: 0, stdout: "", stderr: "" };
    };
    await findFiles(
      { searchPath: "--no-ignore-files", type: "file" },
      { runCmd: mockRunCmd, searchBinary: "rg" },
    );
    assert.deepStrictEqual(captured.slice(-2), ["--", "--no-ignore-files"]);
  });

  await t.test(
    "findFiles strips ./ prefixes so -t dir lists each directory once",
    async () => {
      const mockRunCmd = async () => ({
        success: true,
        code: 0,
        stdout: "./internal/a.go\n./internal/sub/b.go\n",
        stderr: "",
      });
      const mockEnumerate = async () => ["internal", "internal/sub"];
      const res = await findFiles(
        { type: "dir" },
        {
          runCmd: mockRunCmd,
          searchBinary: "rg",
          enumerateDirs: mockEnumerate,
        },
      );
      assert.deepStrictEqual(res.files, ["internal", "internal/sub"]);

      const all = await findFiles(
        { type: "all" },
        {
          runCmd: mockRunCmd,
          searchBinary: "rg",
          enumerateDirs: mockEnumerate,
        },
      );
      assert.deepStrictEqual(all.files, [
        "internal",
        "internal/a.go",
        "internal/sub",
        "internal/sub/b.go",
      ]);
    },
  );

  await t.test(
    "findFiles keeps listed files and reports warnings when rg exits 2 with output",
    async () => {
      const mockRunCmd = async () => ({
        success: false,
        code: 2,
        stdout: "a.go\n",
        stderr: "rg: locked: Permission denied (os error 13)\n",
      });
      const res = await findFiles(
        { type: "file" },
        { runCmd: mockRunCmd, searchBinary: "rg" },
      );
      assert.strictEqual(res.error, undefined);
      assert.deepStrictEqual(res.files, ["a.go"]);
      assert.deepStrictEqual(res.warnings, [
        "rg: locked: Permission denied (os error 13)",
      ]);

      const empty = await findFiles(
        { type: "file" },
        {
          runCmd: async () => ({
            success: false,
            code: 2,
            stdout: "",
            stderr: "rg: boom",
          }),
          searchBinary: "rg",
        },
      );
      assert.strictEqual(empty.error, "rg: boom");
    },
  );

  await t.test(
    "getIgnoredDirectories sends NUL-separated paths on stdin",
    async () => {
      let captured;
      const mockRunCmd = async (bin, args, opts) => {
        captured = { args, opts };
        return { success: true, code: 0, stdout: "build/\0", stderr: "" };
      };
      const res = await getIgnoredDirectories(["build", "src/"], "/repo", {
        runCmd: mockRunCmd,
      });
      assert.ok(captured.args.includes("--stdin"));
      assert.ok(captured.args.includes("-z"));
      assert.ok(!captured.args.includes("build/"));
      assert.strictEqual(captured.opts.input, "build/\0src/\0");
      assert.deepStrictEqual([...res], ["build"]);
    },
  );

  await t.test(
    "getIgnoredDirectories handles a real repo, odd names, and huge path lists",
    async () => {
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "check-ignore-test-"),
      );
      try {
        const init = await runCommand("git", ["init", "-q"], { cwd: tmpDir });
        assert.strictEqual(init.success, true, init.stderr);
        await fs.writeFile(
          path.join(tmpDir, ".gitignore"),
          "build/\nweird name/\n",
          "utf8",
        );
        for (const dir of ["build", "src", "weird name"]) {
          await fs.mkdir(path.join(tmpDir, dir));
        }
        const ignored = await getIgnoredDirectories(
          ["build", "src", "weird name"],
          tmpDir,
        );
        assert.deepStrictEqual([...ignored].sort(), ["build", "weird name"]);

        // Well past the macOS ARG_MAX (~1 MiB) if the paths were passed as arguments.
        const many = Array.from(
          { length: 20000 },
          (_, i) => `dir-${i}-${"x".repeat(60)}`,
        );
        const fromMany = await getIgnoredDirectories(
          [...many, "build"],
          tmpDir,
        );
        assert.deepStrictEqual([...fromMany], ["build"]);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );
});

test("codebase-search skill - grep.js", async (t) => {
  await t.test(
    "parseGrepArgs prevents partial parsing of non-integer values",
    () => {
      const opts = parseGrepArgs(["-L", "1.5"]);
      assert.ok(
        opts.error &&
          opts.error.includes("requires a positive integer, got '1.5'"),
      );

      const opts2 = parseGrepArgs(["--max-depth", "2.5"]);
      assert.ok(
        opts2.error &&
          opts2.error.includes("requires a non-negative integer, got '2.5'"),
      );
    },
  );

  await t.test("parseGrepArgs defaults and help flag", () => {
    const opts = parseGrepArgs([]);
    assert.strictEqual(opts.pattern, "");
    assert.strictEqual(opts.searchPath, ".");
    assert.strictEqual(opts.ignoreCase, false);
    assert.strictEqual(opts.fixedStrings, false);
    assert.strictEqual(opts.wordRegexp, false);
    assert.strictEqual(opts.limit, 100);
    assert.strictEqual(opts.json, false);
    assert.strictEqual(opts.help, false);

    const helpOpts = parseGrepArgs(["-h"]);
    assert.strictEqual(helpOpts.help, true);
  });

  await t.test(
    "parseGrepArgs rejects unknown dash-prefixed options with error",
    () => {
      const opts = parseGrepArgs(["pattern", "--ignore-csae"]);
      assert.ok(
        opts.error && opts.error.includes("Unknown option: --ignore-csae"),
      );
    },
  );

  await t.test("parseGrepArgs parses positional pattern and searchPath", () => {
    const opts = parseGrepArgs([
      "NewLocalDirectoryResource",
      "internal/provider/",
    ]);
    assert.strictEqual(opts.pattern, "NewLocalDirectoryResource");
    assert.strictEqual(opts.searchPath, "internal/provider/");
  });

  await t.test("parseGrepArgs parses flags and options", () => {
    const opts = parseGrepArgs([
      "SearchQuery",
      "src/",
      "-i",
      "-F",
      "-w",
      "-C",
      "3",
      "-l",
      "-m",
      "5",
      "-g",
      "*.go",
      "-g",
      "!*_test.go",
      "-t",
      "go",
      "--hidden",
      "--no-ignore",
      "--max-depth",
      "4",
      "--rga-adapters",
      "+mail",
      "--no-cache",
      "--accurate",
      "-L",
      "50",
      "--json",
    ]);
    assert.strictEqual(opts.pattern, "SearchQuery");
    assert.strictEqual(opts.searchPath, "src/");
    assert.strictEqual(opts.ignoreCase, true);
    assert.strictEqual(opts.fixedStrings, true);
    assert.strictEqual(opts.wordRegexp, true);
    assert.strictEqual(opts.context, 3);
    assert.strictEqual(opts.filesWithMatches, true);
    assert.strictEqual(opts.maxCount, 5);
    assert.deepStrictEqual(opts.globs, ["*.go", "!*_test.go"]);
    assert.strictEqual(opts.type, "go");
    assert.strictEqual(opts.hidden, true);
    assert.strictEqual(opts.noIgnore, true);
    assert.strictEqual(opts.maxDepth, 4);
    assert.strictEqual(opts.rgaAdapters, "+mail");
    assert.strictEqual(opts.noCache, true);
    assert.strictEqual(opts.accurate, true);
    assert.strictEqual(opts.limit, 50);
    assert.strictEqual(opts.json, true);
  });

  await t.test(
    "parseGrepArgs avoids swallowing subsequent flags when option values are omitted",
    () => {
      const opts = parseGrepArgs(["query", "-L", "--json"]);
      assert.ok(
        opts.error &&
          opts.error.includes("Option '-L' requires a numeric value"),
      );

      const opts2 = parseGrepArgs(["query", "-m", "--json"]);
      assert.ok(
        opts2.error &&
          opts2.error.includes("Option '-m' requires a numeric value"),
      );
    },
  );

  await t.test(
    "parseGrepArgs handles adapter values including single-dash exclusions",
    () => {
      const opts1 = parseGrepArgs(["query", "--rga-adapters", "-ffmpeg"]);
      assert.strictEqual(opts1.rgaAdapters, "-ffmpeg");

      const opts2 = parseGrepArgs([
        "query",
        "--rga-adapters",
        "+pandoc,-ffmpeg",
      ]);
      assert.strictEqual(opts2.rgaAdapters, "+pandoc,-ffmpeg");

      const optsErrLong = parseGrepArgs(["query", "--rga-adapters", "--json"]);
      assert.ok(
        optsErrLong.error &&
          optsErrLong.error.includes(
            "Option '--rga-adapters' requires a value",
          ),
      );

      const optsErrShort = parseGrepArgs(["query", "--rga-adapters", "-i"]);
      assert.ok(
        optsErrShort.error &&
          optsErrShort.error.includes(
            "Option '--rga-adapters' requires a value",
          ),
      );
    },
  );

  await t.test(
    "parseGrepArgs returns clear error when context flags lack a numeric value",
    () => {
      const resNoValC = parseGrepArgs(["pattern", "-C"]);
      assert.ok(
        resNoValC.error &&
          resNoValC.error.includes("Option '-C' requires a numeric value"),
      );

      const resNoValA = parseGrepArgs(["pattern", "-A"]);
      assert.ok(
        resNoValA.error &&
          resNoValA.error.includes("Option '-A' requires a numeric value"),
      );

      const resNoValB = parseGrepArgs(["pattern", "-B"]);
      assert.ok(
        resNoValB.error &&
          resNoValB.error.includes("Option '-B' requires a numeric value"),
      );

      const resInvalidC = parseGrepArgs(["pattern", "-C", "invalid"]);
      assert.ok(
        resInvalidC.error &&
          resInvalidC.error.includes(
            "requires a non-negative integer, got 'invalid'",
          ),
      );

      const resNegativeC = parseGrepArgs(["pattern", "-C", "-2"]);
      assert.ok(
        resNegativeC.error &&
          resNegativeC.error.includes(
            "requires a non-negative integer, got '-2'",
          ),
      );

      const resFlagFollow = parseGrepArgs(["pattern", "-C", "-i"]);
      assert.ok(
        resFlagFollow.error &&
          resFlagFollow.error.includes("Option '-C' requires a numeric value"),
      );
    },
  );

  await t.test(
    "grepContent returns error when options.error is present",
    async () => {
      const res = await grepContent({ error: "Invalid context argument" });
      assert.strictEqual(res.error, "Invalid context argument");
      assert.strictEqual(res.total, 0);
    },
  );

  await t.test(
    "grepContent returns error when pattern is missing",
    async () => {
      const res = await grepContent({});
      assert.strictEqual(res.error, "Search pattern is required.");
    },
  );

  await t.test(
    "grepContent delegates to runCmd with appropriate arguments",
    async () => {
      let capturedArgs = [];
      let capturedBinary = "";

      const mockRunCmd = async (bin, args) => {
        capturedBinary = bin;
        capturedArgs = args;
        return {
          success: true,
          code: 0,
          stdout: "file.go:10:match line\n",
          stderr: "",
        };
      };

      const res = await grepContent(
        {
          pattern: "testPattern",
          searchPath: "internal/",
          ignoreCase: true,
          fixedStrings: true,
          wordRegexp: true,
          context: 2,
          maxCount: 5,
          type: "go",
          globs: ["*.go"],
          noCache: true,
          accurate: true,
          rgaAdapters: "+mail",
        },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );

      assert.strictEqual(capturedBinary, "rga");
      assert.ok(capturedArgs.includes("--rga-no-cache"));
      assert.ok(capturedArgs.includes("--rga-accurate"));
      assert.ok(capturedArgs.includes("--rga-adapters=+mail"));
      assert.ok(capturedArgs.includes("-i"));
      assert.ok(capturedArgs.includes("-F"));
      assert.ok(capturedArgs.includes("-w"));
      assert.ok(capturedArgs.includes("-C"));
      assert.ok(capturedArgs.includes("2"));
      assert.ok(capturedArgs.includes("-m"));
      assert.ok(capturedArgs.includes("5"));
      assert.ok(capturedArgs.includes("-t"));
      assert.ok(capturedArgs.includes("go"));
      assert.ok(capturedArgs.includes("*.go"));
      assert.ok(capturedArgs.includes("testPattern"));
      assert.ok(
        capturedArgs.includes("internal") || capturedArgs.includes("internal/"),
      );
      assert.strictEqual(res.total, 1);
    },
  );

  await t.test(
    "grepContent appends asymmetric -A and -B context alongside -C",
    async () => {
      let capturedArgs = [];
      const mockRunCmd = async (bin, args) => {
        capturedArgs = args;
        return {
          success: true,
          code: 0,
          stdout: "file.go:1:match\n",
          stderr: "",
        };
      };

      await grepContent(
        { pattern: "test", context: 2, afterContext: 5, beforeContext: 3 },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );

      assert.ok(capturedArgs.includes("-C"));
      assert.ok(capturedArgs.includes("-A"));
      assert.ok(capturedArgs.includes("-B"));
      const cIdx = capturedArgs.indexOf("-C");
      assert.strictEqual(capturedArgs[cIdx + 1], "2");
      const aIdx = capturedArgs.indexOf("-A");
      assert.strictEqual(capturedArgs[aIdx + 1], "5");
      const bIdx = capturedArgs.indexOf("-B");
      assert.strictEqual(capturedArgs[bIdx + 1], "3");
    },
  );

  await t.test(
    "grepContent handles code 1 (no matches) cleanly without error",
    async () => {
      const mockRunCmd = async () => ({
        success: false,
        code: 1,
        stdout: "",
        stderr: "",
      });

      const res = await grepContent(
        { pattern: "nothing" },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );
      assert.strictEqual(res.total, 0);
      assert.strictEqual(res.matches.length, 0);
      assert.strictEqual(res.error, undefined);
    },
  );

  await t.test(
    "grepContent treats code 1 with non-empty stderr as an error",
    async () => {
      const mockRunCmd = async () => ({
        success: false,
        code: 1,
        stdout: "",
        stderr: "Permission denied",
      });

      const res = await grepContent(
        { pattern: "test" },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );
      assert.strictEqual(res.total, 0);
      assert.strictEqual(res.error, "Permission denied");
    },
  );

  await t.test(
    "grepContent rejects search paths escaping repository root",
    async () => {
      const res = await grepContent({
        pattern: "test",
        searchPath: "../../etc",
      });
      assert.ok(res.error && res.error.includes("escapes repository root"));
      assert.strictEqual(res.matches.length, 0);
    },
  );

  await t.test(
    "grepContent handles code > 1 (syntax error) with error message",
    async () => {
      const mockRunCmd = async () => ({
        success: false,
        code: 2,
        stdout: "",
        stderr: "rg: regex parse error: unclosed character class",
      });

      const res = await grepContent(
        { pattern: "[" },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );
      assert.strictEqual(res.total, 0);
      assert.ok(res.error.includes("regex parse error"));
    },
  );

  await t.test(
    "grepContent parses structured items when json is true",
    async () => {
      const mockRunCmd = async () => ({
        success: true,
        code: 0,
        stdout:
          "file.go:12:match content\nfile.go-13-context content\nmy-file-name.js-14-hyphen context\n",
        stderr: "",
      });

      const res = await grepContent(
        { pattern: "match", json: true },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );
      assert.strictEqual(res.matches.length, 3);
      assert.strictEqual(res.matches[0].file, "file.go");
      assert.strictEqual(res.matches[0].line, 12);
      assert.strictEqual(res.matches[0].content, "match content");
      assert.strictEqual(res.matches[0].isContext, false);

      assert.strictEqual(res.matches[1].file, "file.go");
      assert.strictEqual(res.matches[1].line, 13);
      assert.strictEqual(res.matches[1].content, "context content");
      assert.strictEqual(res.matches[1].isContext, true);

      assert.strictEqual(res.matches[2].file, "my-file-name.js");
      assert.strictEqual(res.matches[2].line, 14);
      assert.strictEqual(res.matches[2].content, "hyphen context");
      assert.strictEqual(res.matches[2].isContext, true);
    },
  );

  await t.test(
    "grepContent parses context lines for files with hyphenated numbers in JSON mode",
    async () => {
      const mockRunCmd = async () => ({
        success: true,
        code: 0,
        stdout:
          "session-2026-11-01.jsonl:10:match line\n" +
          "session-2026-11-01.jsonl-11-context line\n",
        stderr: "",
      });

      const res = await grepContent(
        { pattern: "match", json: true },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );
      assert.strictEqual(res.matches.length, 2);
      assert.strictEqual(res.matches[0].file, "session-2026-11-01.jsonl");
      assert.strictEqual(res.matches[0].line, 10);
      assert.strictEqual(res.matches[0].content, "match line");
      assert.strictEqual(res.matches[0].isContext, false);

      assert.strictEqual(res.matches[1].file, "session-2026-11-01.jsonl");
      assert.strictEqual(res.matches[1].line, 11);
      assert.strictEqual(res.matches[1].content, "context line");
      assert.strictEqual(res.matches[1].isContext, true);
    },
  );

  await t.test(
    "grepContent normalizes context group separator lines in JSON mode",
    async () => {
      const mockRunCmd = async () => ({
        success: true,
        code: 0,
        stdout:
          "file.go:10:first match\n" +
          "file.go-11-context after\n" +
          "--\n" +
          "file.go-20-context before\n" +
          "file.go:21:second match\n",
        stderr: "",
      });

      const res = await grepContent(
        { pattern: "match", json: true },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );
      assert.strictEqual(res.matches.length, 5);
      assert.strictEqual(res.matches[2].file, "");
      assert.strictEqual(res.matches[2].line, 0);
      assert.strictEqual(res.matches[2].content, "");
      assert.strictEqual(res.matches[2].isSeparator, true);
    },
  );

  await t.test(
    "grepContent truncates matches when exceeding maxBytes",
    async () => {
      const longLine = "file.go:1:" + "a".repeat(200);
      const mockRunCmd = async () => ({
        success: true,
        code: 0,
        stdout: `${longLine}\n${longLine}\n${longLine}\n`,
        stderr: "",
      });

      const res = await grepContent(
        { pattern: "test", maxBytes: 250 },
        { runCmd: mockRunCmd, searchBinary: "rga" },
      );
      assert.strictEqual(res.total, 3);
      assert.strictEqual(res.matches.length, 1);
      assert.strictEqual(res.truncated, true);
      assert.ok(Buffer.byteLength(res.rawOutput, "utf8") <= 250);
    },
  );

  await t.test(
    "parseRgaLineFile correctly extracts file paths with hyphens from matching and context lines",
    () => {
      assert.strictEqual(
        parseRgaLineFile("my-file.js:10:match content"),
        "my-file.js",
      );
      assert.strictEqual(
        parseRgaLineFile("path/to/my-complex-file-name.ts:42:const x = 1;"),
        "path/to/my-complex-file-name.ts",
      );
      assert.strictEqual(
        parseRgaLineFile("my-file.js-11-context content", {}, ["my-file.js"]),
        "my-file.js",
      );
      assert.strictEqual(
        parseRgaLineFile("my-file.js:5", { count: true }),
        "my-file.js",
      );
      assert.strictEqual(
        parseRgaLineFile("my-file.js", { filesWithMatches: true }),
        "my-file.js",
      );
      assert.strictEqual(parseRgaLineFile("--"), "");
    },
  );

  await t.test(
    "grepContent sanitizes rawOutput and does not expose excluded file matches",
    async () => {
      const root = await getRepoRoot();
      const tmpDir = path.join(root, ".gemini", "tmp");
      await fs.mkdir(tmpDir, { recursive: true });
      const secretFilePath = path.join(tmpDir, "secret-excluded-file.txt");
      await fs.writeFile(secretFilePath, "secret content\n", "utf8");
      try {
        await withAIExclude(
          root,
          ".gemini/tmp/secret-excluded-file.txt\n",
          async () => {
            const mockRunCmd = async () => ({
              success: true,
              code: 0,
              stdout:
                "package.json:1:public match\n.gemini/tmp/secret-excluded-file.txt:1:secret match\n",
              stderr: "",
            });

            const res = await grepContent(
              { pattern: "match" },
              { runCmd: mockRunCmd, searchBinary: "rga" },
            );
            assert.strictEqual(
              res.rawOutput.includes("secret-excluded-file.txt"),
              false,
            );
            assert.ok(res.rawOutput.includes("package.json"));
          },
        );
      } finally {
        await fs.rm(secretFilePath, { force: true });
      }
    },
  );

  await t.test(
    "grepContent resolves filenames containing colons and correctly enforces .aiexclude filtering",
    async () => {
      const root = await getRepoRoot();
      const colonFileName = "session:2026:excluded.txt";
      const colonFilePath = path.join(root, colonFileName);
      await fs.writeFile(colonFilePath, "secret colon content\n", "utf8");
      try {
        await withAIExclude(root, `${colonFileName}\n`, async () => {
          const mockRunCmd = async () => ({
            success: true,
            code: 0,
            stdout: `${colonFileName}:42:sensitive match\npackage.json:1:public match\n`,
            stderr: "",
          });

          const res = await grepContent(
            { pattern: "match", json: true },
            { runCmd: mockRunCmd, searchBinary: "rga" },
          );
          assert.strictEqual(res.rawOutput.includes(colonFileName), false);
          assert.ok(res.rawOutput.includes("package.json"));
          assert.strictEqual(
            res.matches.some((m) => m.file === colonFileName),
            false,
          );
          assert.strictEqual(
            res.matches.some((m) => m.file === "package.json"),
            true,
          );
        });
      } finally {
        await fs.rm(colonFilePath, { force: true });
      }
    },
  );

  await t.test(
    "grepContent appends --ignore-file and --rga-no-cache when .aiexclude exists",
    async () => {
      let capturedArgs = null;
      const mockRunCmd = async (bin, args) => {
        capturedArgs = args;
        return { success: true, code: 0, stdout: "", stderr: "" };
      };

      const root = await getRepoRoot();
      await withAIExclude(root, "temp-ignore-pattern\n", async () => {
        await grepContent(
          { pattern: "dummy" },
          { runCmd: mockRunCmd, searchBinary: "rga" },
        );
        assert.ok(capturedArgs.some((a) => a.startsWith("--ignore-file=")));
        assert.ok(capturedArgs.includes("--rga-no-cache"));
      });
    },
  );

  await t.test(
    "grepContent replaces --no-ignore with specific ignore flags when .aiexclude exists",
    async () => {
      let capturedArgs = null;
      const mockRunCmd = async (bin, args) => {
        capturedArgs = args;
        return { success: true, code: 0, stdout: "", stderr: "" };
      };

      const root = await getRepoRoot();
      await withAIExclude(root, "temp-ignore-pattern\n", async () => {
        await grepContent(
          { pattern: "dummy", noIgnore: true },
          { runCmd: mockRunCmd, searchBinary: "rga" },
        );
        assert.strictEqual(
          capturedArgs.includes("--no-ignore"),
          false,
          "Should not pass global --no-ignore",
        );
        assert.ok(
          capturedArgs.includes("--no-ignore-vcs"),
          "Expected --no-ignore-vcs",
        );
        assert.ok(
          capturedArgs.includes("--no-ignore-dot"),
          "Expected --no-ignore-dot",
        );
        assert.ok(
          capturedArgs.includes("--no-ignore-global"),
          "Expected --no-ignore-global",
        );
        assert.ok(
          capturedArgs.includes("--no-ignore-parent"),
          "Expected --no-ignore-parent",
        );
        assert.strictEqual(
          capturedArgs.includes("--no-ignore-exclude"),
          false,
          "Should not disable explicit ignore files with --no-ignore-exclude",
        );
        assert.ok(
          capturedArgs.some((a) => a.startsWith("--ignore-file=")),
          "Expected --ignore-file flag",
        );
      });
    },
  );

  await t.test(
    "grepContent rejects searchPath blocked by .aiexclude policy before launching binary",
    async () => {
      let runCmdCalled = false;
      const mockRunCmd = async () => {
        runCmdCalled = true;
        return { success: true, code: 0, stdout: "", stderr: "" };
      };

      const root = await getRepoRoot();
      const secretTarget = "test-secret-blocked-target.txt";
      const secretFullPath = path.join(root, secretTarget);

      await fs.writeFile(secretFullPath, "secret contents\n", "utf8");
      try {
        await withAIExclude(root, `${secretTarget}\n`, async () => {
          const res = await grepContent(
            { pattern: "dummy", searchPath: secretTarget },
            { runCmd: mockRunCmd, searchBinary: "rga" },
          );
          assert.strictEqual(
            runCmdCalled,
            false,
            "Binary must not be launched for excluded searchPath",
          );
          assert.ok(res.error, "Expected error response");
          assert.ok(
            res.error.includes("blocked by .aiexclude policy"),
            `Unexpected error: ${res.error}`,
          );
        });
      } finally {
        await fs.rm(secretFullPath, { force: true });
      }
    },
  );

  await t.test(
    "grepContent integration test searches real repository files",
    async () => {
      const res = await grepContent({
        pattern: "parseGrepArgs",
        searchPath: ".gemini/skills/codebase-search/scripts",
      });
      assert.ok(res.total > 0);
      assert.ok(res.matches.some((m) => m.includes("grep.js")));
    },
  );

  await t.test(
    "parseGrepArgs treats arguments after a bare -- as positionals",
    () => {
      const opts = parseGrepArgs(["-i", "--", "-foo", "internal"]);
      assert.strictEqual(opts.error, undefined);
      assert.strictEqual(opts.pattern, "-foo");
      assert.strictEqual(opts.searchPath, "internal");
      assert.strictEqual(opts.ignoreCase, true);
    },
  );

  await t.test(
    "parseGrepArgs accepts dash-leading patterns via -e and --regexp=",
    () => {
      const short = parseGrepArgs(["-e", "--flag", "internal"]);
      assert.strictEqual(short.error, undefined);
      assert.strictEqual(short.pattern, "--flag");
      assert.strictEqual(short.searchPath, "internal");

      const long = parseGrepArgs(["--regexp=-x"]);
      assert.strictEqual(long.error, undefined);
      assert.strictEqual(long.pattern, "-x");
    },
  );

  await t.test(
    "parseGrepArgs does not treat an -e value of --json as the flag",
    () => {
      const opts = parseGrepArgs(["-e", "--json"]);
      assert.strictEqual(opts.pattern, "--json");
      assert.strictEqual(opts.json, false);
    },
  );

  await t.test("parseGrepArgs rejects a second -e pattern", () => {
    const opts = parseGrepArgs(["-e", "a", "-e", "b"]);
    assert.ok(opts.error);
  });

  await t.test("parseGrepArgs rejects extra positional arguments", () => {
    const opts = parseGrepArgs(["pattern", "dir", "extra"]);
    assert.strictEqual(opts.error, "Unexpected argument: 'extra'");

    const withE = parseGrepArgs(["-e", "pattern", "dir", "extra"]);
    assert.strictEqual(withE.error, "Unexpected argument: 'extra'");
  });

  await t.test(
    "collapseSeparators drops leading, trailing, and repeated separators",
    () => {
      assert.deepStrictEqual(
        collapseSeparators(["--", "a", "--", "--", "b", "--"]),
        ["a", "--", "b"],
      );
      assert.deepStrictEqual(collapseSeparators(["--", "--"]), []);
      assert.deepStrictEqual(collapseSeparators(["a", "b"]), ["a", "b"]);
    },
  );

  await t.test("stripDotSlash removes only a leading ./", () => {
    assert.strictEqual(stripDotSlash("./file.go:1:x"), "file.go:1:x");
    assert.strictEqual(stripDotSlash("dir/./file.go:1:x"), "dir/./file.go:1:x");
  });

  await t.test(
    "grepContent strips ./ prefixes rg adds when searching the repo root",
    async () => {
      const mockRunCmd = async () => ({
        success: true,
        code: 0,
        stdout: "./file.go:3:hit\n",
        stderr: "",
      });
      const res = await grepContent(
        { pattern: "hit", json: true },
        { runCmd: mockRunCmd, searchBinary: "rg", fsAccess: async () => true },
      );
      assert.strictEqual(res.matches.length, 1);
      assert.strictEqual(res.matches[0].file, "file.go");
    },
  );

  await t.test(
    "grepContent keeps results and reports warnings when rg exits 2 with output",
    async () => {
      const mockRunCmd = async () => ({
        success: false,
        code: 2,
        stdout: "file.go:1:hit\n",
        stderr: "rg: secret.txt: Permission denied (os error 13)\n",
      });
      const res = await grepContent(
        { pattern: "hit", json: true },
        { runCmd: mockRunCmd, searchBinary: "rg", fsAccess: async () => true },
      );
      assert.strictEqual(res.error, undefined);
      assert.strictEqual(res.total, 1);
      assert.deepStrictEqual(res.warnings, [
        "rg: secret.txt: Permission denied (os error 13)",
      ]);
    },
  );
});

test("codebase-search skill - extract-text.js", async (t) => {
  await t.test("parseExtractArgs defaults and help flag", () => {
    const opts = parseExtractArgs([]);
    assert.strictEqual(opts.filePath, "");
    assert.strictEqual(opts.startLine, 1);
    assert.strictEqual(opts.endLine, null);
    assert.strictEqual(opts.limit, 100);
    assert.strictEqual(opts.json, false);
    assert.strictEqual(opts.help, false);

    const helpOpts = parseExtractArgs(["-h"]);
    assert.strictEqual(helpOpts.help, true);
  });

  await t.test(
    "parseExtractArgs rejects unknown dash-prefixed options with error",
    () => {
      const opts = parseExtractArgs(["README.md", "--max-bytse"]);
      assert.ok(
        opts.error && opts.error.includes("Unknown option: --max-bytse"),
      );
    },
  );

  await t.test(
    "parseExtractArgs parses positional path and slicing flags",
    () => {
      const opts = parseExtractArgs([
        "README.md",
        "-s",
        "5",
        "-e",
        "20",
        "-l",
        "15",
        "--json",
      ]);
      assert.strictEqual(opts.filePath, "README.md");
      assert.strictEqual(opts.startLine, 5);
      assert.strictEqual(opts.endLine, 20);
      assert.strictEqual(opts.limit, 15);
      assert.strictEqual(opts.json, true);
    },
  );

  await t.test(
    "parseExtractArgs avoids swallowing subsequent flags when option values are omitted",
    () => {
      const opts = parseExtractArgs(["README.md", "-l", "--json"]);
      assert.ok(
        opts.error &&
          opts.error.includes("Option '-l' requires a numeric value"),
      );
      assert.strictEqual(opts.json, true);

      const opts2 = parseExtractArgs(["README.md", "-s", "invalid", "--json"]);
      assert.ok(
        opts2.error &&
          opts2.error.includes("Option '-s' requires a positive integer"),
      );
      assert.strictEqual(opts2.json, true);

      const optsNegL = parseExtractArgs(["README.md", "-l", "-5"]);
      assert.ok(
        optsNegL.error &&
          optsNegL.error.includes("requires a positive integer, got '-5'"),
      );

      const optsNegS = parseExtractArgs(["README.md", "-s", "-1"]);
      assert.ok(
        optsNegS.error &&
          optsNegS.error.includes("requires a positive integer, got '-1'"),
      );

      for (const badVal of ["1.5", "10abc", "foo", "0"]) {
        const badS = parseExtractArgs(["README.md", "-s", badVal]);
        assert.ok(
          badS.error && badS.error.includes("requires a positive integer"),
          `Expected error for -s ${badVal}`,
        );

        const badE = parseExtractArgs(["README.md", "-e", badVal]);
        assert.ok(
          badE.error && badE.error.includes("requires a positive integer"),
          `Expected error for -e ${badVal}`,
        );

        const badL = parseExtractArgs(["README.md", "-l", badVal]);
        assert.ok(
          badL.error && badL.error.includes("requires a positive integer"),
          `Expected error for -l ${badVal}`,
        );
      }
    },
  );

  await t.test(
    "extractText computes remainingLines and requestedLines based on slice",
    async () => {
      const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join(
        "\n",
      );
      const mockFsRead = async () => lines;
      const res = await extractText(
        ".gemini/system.md",
        { startLine: 10, endLine: 20, limit: 5 },
        { preprocBinary: null, fsRead: mockFsRead },
      );
      assert.strictEqual(res.totalLines, 100);
      assert.strictEqual(res.requestedLines, 11);
      assert.strictEqual(res.lines.length, 5);
      assert.strictEqual(res.remainingLines, 6);
      assert.strictEqual(res.truncated, true);
    },
  );

  await t.test(
    "parseExtractArgs sets options.error when endLine is less than startLine",
    () => {
      const opts = parseExtractArgs(["README.md", "-s", "50", "-e", "10"]);
      assert.ok(
        opts.error && opts.error.includes("cannot be less than start-line"),
      );
    },
  );

  await t.test(
    "parseExtractArgs rejects extra positionals and honors --",
    () => {
      assert.strictEqual(
        parseExtractArgs(["a.txt", "b.txt"]).error,
        "Unexpected argument: 'b.txt'",
      );

      const dashed = parseExtractArgs(["--", "-notes.txt"]);
      assert.strictEqual(dashed.error, undefined);
      assert.strictEqual(dashed.filePath, "-notes.txt");
    },
  );

  await t.test(
    "extractText does not count a trailing newline as an extra line",
    async () => {
      const res = await extractText(
        ".gemini/system.md",
        {},
        { preprocBinary: null, fsRead: async () => "one\ntwo\n" },
      );
      assert.strictEqual(res.totalLines, 2);
      assert.deepStrictEqual(res.lines, ["one", "two"]);

      const blankLine = await extractText(
        ".gemini/system.md",
        {},
        { preprocBinary: null, fsRead: async () => "\n" },
      );
      assert.strictEqual(blankLine.totalLines, 1);

      const noNewline = await extractText(
        ".gemini/system.md",
        {},
        { preprocBinary: null, fsRead: async () => "one" },
      );
      assert.strictEqual(noNewline.totalLines, 1);
    },
  );

  await t.test(
    "extractText returns zero lines and empty text for empty file",
    async () => {
      const mockFsRead = async () => "";
      const res = await extractText(
        ".gemini/system.md",
        {},
        { preprocBinary: null, fsRead: mockFsRead },
      );
      assert.strictEqual(res.text, "");
      assert.deepStrictEqual(res.lines, []);
      assert.strictEqual(res.totalLines, 0);
      assert.strictEqual(res.startLine, 1);
      assert.strictEqual(res.endLine, 0);
      assert.strictEqual(res.truncated, false);
    },
  );

  await t.test(
    "extractText returns error immediately if options.error is present",
    async () => {
      const res = await extractText("README.md", {
        error: "Invalid range option",
      });
      assert.strictEqual(res.error, "Invalid range option");
      assert.deepStrictEqual(res.lines, []);
    },
  );

  await t.test(
    "extractText returns error when file path is missing or does not exist",
    async () => {
      const resEmpty = await extractText("");
      assert.strictEqual(resEmpty.error, "File path is required.");

      const resMissing = await extractText("non-existent-doc-xyz123.pdf");
      assert.ok(resMissing.error.includes("File not found"));
    },
  );

  await t.test(
    "extractText rejects paths escaping repository root",
    async () => {
      const res = await extractText("../../etc/passwd");
      assert.ok(res.error && res.error.includes("escapes repository root"));
    },
  );

  await t.test(
    "extractText slices lines correctly with fallback fs reader",
    async () => {
      const mockFsRead = async () => "line1\nline2\nline3\nline4\nline5\n";
      const res = await extractText(
        ".gemini/system.md",
        { startLine: 2, endLine: 4 },
        { preprocBinary: null, fsRead: mockFsRead },
      );

      assert.strictEqual(res.lines.length, 3);
      assert.strictEqual(res.lines[0], "line2");
      assert.strictEqual(res.lines[2], "line4");
      assert.strictEqual(res.startLine, 2);
      assert.strictEqual(res.endLine, 4);
      assert.strictEqual(res.truncated, false);
    },
  );

  await t.test(
    "extractText does not fall back to fsRead if preprocessor succeeds with empty stdout",
    async () => {
      let fsReadCalled = false;
      const mockFsRead = async () => {
        fsReadCalled = true;
        return "binary data that should not be read";
      };
      const mockRunCmd = async () => ({
        success: true,
        code: 0,
        stdout: "",
        stderr: "",
      });

      const res = await extractText(
        ".gemini/system.md",
        {},
        {
          preprocBinary: "rga-preproc",
          runCmd: mockRunCmd,
          fsRead: mockFsRead,
          isAvailable: async () => true,
        },
      );

      assert.strictEqual(
        fsReadCalled,
        false,
        "fsRead should not be called if preproc succeeded",
      );
      assert.strictEqual(res.text, "");
      assert.strictEqual(res.lines.length, 0);
    },
  );

  await t.test(
    "extractText falls back to fsRead on case-insensitive no adapter found error",
    async () => {
      let fsReadCalled = false;
      const mockFsRead = async () => {
        fsReadCalled = true;
        return "fallback text content";
      };
      const mockRunCmd = async () => ({
        success: false,
        code: 1,
        stdout: "",
        stderr: "rga-preproc: no adapter found for file type",
      });

      const res = await extractText(
        ".gemini/system.md",
        {},
        {
          preprocBinary: "rga-preproc",
          runCmd: mockRunCmd,
          fsRead: mockFsRead,
          isAvailable: async () => true,
        },
      );

      assert.strictEqual(fsReadCalled, true);
      assert.strictEqual(res.text, "fallback text content");
    },
  );

  await t.test("extractText integration test reads real file", async () => {
    const repoRoot = await getRepoRoot();
    const baseTmpDir = path.join(repoRoot, ".gemini", "tmp");
    await fs.mkdir(baseTmpDir, { recursive: true });

    // Create a uniquely identifiable temp directory inside the allowed structure
    const testTmpDir = await fs.mkdtemp(
      path.join(baseTmpDir, "extractText-fixture-"),
    );
    try {
      const fixturePath = path.join(testTmpDir, "test-file.txt");
      await fs.writeFile(
        fixturePath,
        "Generic Fixture File\nLine 2\nLine 3\nLine 4",
        "utf8",
      );

      // Compute relative path from repo root
      const relPath = path.relative(repoRoot, fixturePath);
      const res = await extractText(relPath, { startLine: 1, endLine: 3 });

      assert.strictEqual(res.lines.length, 3);
      assert.ok(res.lines[0].includes("Generic Fixture File"));
    } finally {
      await fs.rm(testTmpDir, { recursive: true, force: true });
    }
  });

  await t.test(
    "extractText truncates output when exceeding maxBytes",
    async () => {
      const longLine = "a".repeat(200);
      const mockFsRead = async () => `${longLine}\n${longLine}\n${longLine}\n`;
      const res = await extractText(
        ".gemini/system.md",
        { maxBytes: 250 },
        { fsRead: mockFsRead, preprocBinary: null },
      );
      assert.strictEqual(res.totalLines, 3);
      assert.strictEqual(res.lines.length, 1);
      assert.strictEqual(res.truncated, true);
    },
  );
});

test("codebase-search skill - interactive.js", async (t) => {
  await t.test("launchInteractive returns 0 on --help", async () => {
    const code = await launchInteractive(["--help"], { isTTY: false });
    assert.strictEqual(code, 0);
  });

  await t.test(
    "launchInteractive warns and exits 1 when non-interactive",
    async () => {
      const code = await launchInteractive(["query"], { isTTY: false });
      assert.strictEqual(code, 1);
    },
  );

  await t.test(
    "launchInteractive rejects interactive mode when .aiexclude exists in repoRoot",
    async () => {
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "aiexclude-interactive-test-"),
      );
      try {
        await fs.writeFile(
          path.join(tmpDir, ".aiexclude"),
          "secret/\n",
          "utf8",
        );
        const code = await launchInteractive(["query"], {
          isTTY: true,
          repoRoot: tmpDir,
        });
        assert.strictEqual(code, 1);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
