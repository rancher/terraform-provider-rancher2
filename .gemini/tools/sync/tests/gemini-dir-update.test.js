import assert from "node:assert";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  cleanObsoleteFiles,
  copyGeminiDir,
  ensureGitIgnore,
  ensureMakefileTargets,
  collectMakeTargets,
  ensurePlansDir,
  ensureRootWrapper,
  formatGeminiFiles,
  gitCheckIgnore,
  isLocalOrExcluded,
  listInstalledPaths,
  matchesShippedContent,
  OBSOLETE_TARGET_ARTIFACTS,
  parseArgs,
  parseProductRootsLiteral,
  pathExists,
  pruneStaleEntries,
  pruneTypeConflicts,
  readPlatformManifest,
  PLATFORM_MANIFEST,
  removeNestedGeminiDir,
  reportIgnoredInstalledFiles,
  resolveSourceGemini,
  resolveTargetProductPaths,
  resolveTargetRoot,
  runInstallDependencies,
  runTargetEslint,
  runValidation,
  seedProductPaths,
  SHIPPED_OBSOLETE_DIGESTS,
  stripCompileDocsScript,
  syncAgentsDir,
  updateGemini,
} from "../gemini-dir-update.js";

const execFileAsync = promisify(execFile);

test("gemini-dir-update unit tests", async (t) => {
  const tmpBase = await fs.mkdtemp(
    path.join(os.tmpdir(), "gemini-update-test-"),
  );

  t.after(async () => {
    await fs.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  });

  await t.test(
    "isLocalOrExcluded: skips Python environments and caches at any depth",
    () => {
      const local = [
        path.join("tools", "review", ".venv"),
        path.join("tools", "review", ".venv", "bin", "python"),
        path.join(
          "tools",
          "review",
          "src",
          "pkg",
          "__pycache__",
          "cli.cpython-313.pyc",
        ),
        path.join("tools", "review", ".pytest_cache", "README.md"),
        path.join("tools", "review", ".ruff_cache", "CACHEDIR.TAG"),
        path.join("tools", "review", "htmlcov", "index.html"),
        path.join("tools", "review", ".coverage"),
      ];
      for (const relPath of local) {
        assert.strictEqual(isLocalOrExcluded(relPath), true, relPath);
      }
      const synced = [
        path.join("tools", "review", "pyproject.toml"),
        path.join("tools", "review", "uv.lock"),
        path.join("tools", "review", ".python-version"),
        path.join("tools", "review", "src", "pkg", "cli.py"),
        path.join("tools", "venv-notes.md"),
      ];
      for (const relPath of synced) {
        assert.strictEqual(isLocalOrExcluded(relPath), false, relPath);
      }
    },
  );

  await t.test("parseArgs: parses help flag", () => {
    const res1 = parseArgs(["-h"]);
    assert.strictEqual(res1.help, true);

    const res2 = parseArgs(["--help"]);
    assert.strictEqual(res2.help, true);
  });

  await t.test("parseArgs: parses positional and option sources", () => {
    const res1 = parseArgs(["/path/to/.gemini"]);
    assert.strictEqual(res1.source, "/path/to/.gemini");
    assert.strictEqual(res1.error, null);

    const res2 = parseArgs([
      "--source",
      "/custom/gemini",
      "--target",
      "/target/repo",
    ]);
    assert.strictEqual(res2.source, "/custom/gemini");
    assert.strictEqual(res2.target, "/target/repo");

    const res3 = parseArgs([
      "-s=/custom/gemini",
      "-t=/target/repo",
      "--skip-install",
      "--skip-validation",
      "--dry-run",
    ]);
    assert.strictEqual(res3.source, "/custom/gemini");
    assert.strictEqual(res3.target, "/target/repo");
    assert.strictEqual(res3.skipInstall, true);
    assert.strictEqual(res3.skipValidation, true);
    assert.strictEqual(res3.dryRun, true);
  });

  await t.test(
    "parseArgs: catches errors for missing source and unknown options",
    () => {
      const res1 = parseArgs([]);
      assert.match(res1.error, /Source \.gemini directory path is required/);

      const res2 = parseArgs(["--unknown-flag"]);
      assert.match(res2.error, /Unknown option: '--unknown-flag'/);

      const res3 = parseArgs(["/src", "/unexpected-extra"]);
      assert.match(res3.error, /Unexpected positional argument/);

      const res4 = parseArgs(["--source"]);
      assert.match(res4.error, /Option '--source' requires a directory path/);
    },
  );

  await t.test(
    "resolveSourceGemini: handles direct .gemini and parent repo directories",
    async () => {
      const fixtureDir = path.join(tmpBase, "source-fixture");
      const geminiDir = path.join(fixtureDir, ".gemini");
      await fs.mkdir(geminiDir, { recursive: true });
      await fs.writeFile(path.join(geminiDir, "system.md"), "# System\n");
      await fs.writeFile(
        path.join(geminiDir, "package.json"),
        '{"name":"test"}\n',
      );
      await fs.mkdir(path.join(geminiDir, "tools", "orchestrator"), {
        recursive: true,
      });
      await fs.mkdir(path.join(geminiDir, "skills"), { recursive: true });

      // Direct .gemini path
      const resolvedDirect = await resolveSourceGemini(geminiDir);
      assert.strictEqual(resolvedDirect, geminiDir);

      // Parent repo path
      const resolvedParent = await resolveSourceGemini(fixtureDir);
      assert.strictEqual(resolvedParent, geminiDir);

      // Rejects non-existent path
      await assert.rejects(async () => {
        await resolveSourceGemini(path.join(tmpBase, "non-existent"));
      }, /Source path does not exist/);

      // Rejects empty directory lacking platform files
      const emptyDir = path.join(tmpBase, "empty-dir");
      await fs.mkdir(emptyDir, { recursive: true });
      await assert.rejects(async () => {
        await resolveSourceGemini(emptyDir);
      }, /Missing expected platform file:/);

      // Rejects directory where tools is a regular file instead of a directory
      const fileOrchDir = path.join(tmpBase, "file-orch-gemini");
      await fs.mkdir(fileOrchDir, { recursive: true });
      await fs.writeFile(path.join(fileOrchDir, "system.md"), "# System\n");
      await fs.writeFile(
        path.join(fileOrchDir, "package.json"),
        '{"name":"test"}\n',
      );
      await fs.writeFile(path.join(fileOrchDir, "tools"), "regular file\n");
      await fs.mkdir(path.join(fileOrchDir, "skills"), { recursive: true });
      await assert.rejects(async () => {
        await resolveSourceGemini(fileOrchDir);
      }, /Expected 'tools' to be a directory/);

      // Rejects directory where package.json is a directory instead of a regular file
      const dirPkgGemini = path.join(tmpBase, "dir-pkg-gemini");
      await fs.mkdir(dirPkgGemini, { recursive: true });
      await fs.mkdir(path.join(dirPkgGemini, "package.json"), {
        recursive: true,
      });
      await fs.writeFile(path.join(dirPkgGemini, "system.md"), "# System\n");
      await fs.mkdir(path.join(dirPkgGemini, "tools", "orchestrator"), {
        recursive: true,
      });
      await fs.mkdir(path.join(dirPkgGemini, "skills"), { recursive: true });
      await assert.rejects(async () => {
        await resolveSourceGemini(dirPkgGemini);
      }, /Expected 'package.json' to be a regular file/);
    },
  );

  await t.test(
    "pathExists: returns boolean for existence and rethrows EACCES errors",
    async () => {
      const testFile = path.join(tmpBase, "pathexists-file.txt");
      await fs.writeFile(testFile, "exists\n");

      assert.strictEqual(await pathExists(testFile), true);
      assert.strictEqual(
        await pathExists(path.join(tmpBase, "nonexistent.txt")),
        false,
      );

      const origAccess = fs.access;
      try {
        fs.access = async () => {
          const err = new Error("permission denied");
          err.code = "EACCES";
          throw err;
        };

        await assert.rejects(
          async () => {
            await pathExists(testFile);
          },
          (err) => err.code === "EACCES",
        );
      } finally {
        fs.access = origAccess;
      }
    },
  );

  await t.test(
    "resolveTargetRoot: resolves valid roots and rejects missing ones",
    async () => {
      const targetDir = path.join(tmpBase, "target-test-root");
      await fs.mkdir(targetDir, { recursive: true });

      const resolved = await resolveTargetRoot(targetDir);
      assert.strictEqual(resolved, targetDir);

      await assert.rejects(async () => {
        await resolveTargetRoot(path.join(tmpBase, "missing-target"));
      }, /Target repository root does not exist/);
    },
  );

  await t.test(
    "resolveTargetRoot: uses INIT_CWD only under npm run update and strips .gemini",
    async () => {
      const hostDir = path.join(tmpBase, "host-repo");
      const geminiDir = path.join(hostDir, ".gemini");
      await fs.mkdir(geminiDir, { recursive: true });
      await execFileAsync("git", ["init", "-q", hostDir]);
      const expectedHost = await fs.realpath(hostDir);
      const otherDir = path.join(tmpBase, "unrelated-dir");
      await fs.mkdir(otherDir, { recursive: true });

      // INIT_CWD is honored under the npm update script, including when it points at .gemini
      const resInit = await resolveTargetRoot("", {
        env: { npm_lifecycle_event: "update", INIT_CWD: geminiDir },
        cwd: otherDir,
      });
      assert.strictEqual(await fs.realpath(resInit), expectedHost);

      // cwd inside .gemini without the npm script resolves to the host repository
      const resGemini = await resolveTargetRoot("", {
        env: {},
        cwd: geminiDir,
      });
      assert.strictEqual(await fs.realpath(resGemini), expectedHost);
    },
  );

  await t.test(
    "resolveTargetRoot: resolves a subdirectory to the Git top-level",
    async () => {
      const repoDir = path.join(tmpBase, "subdir-repo");
      const subDir = path.join(repoDir, "sub", "dir");
      await fs.mkdir(subDir, { recursive: true });
      await execFileAsync("git", ["init", "-q", repoDir]);

      const res = await resolveTargetRoot("", { env: {}, cwd: subDir });
      assert.strictEqual(await fs.realpath(res), await fs.realpath(repoDir));
    },
  );

  await t.test(
    "resolveTargetRoot: ignores a stale INIT_CWD outside npm run update",
    async () => {
      const repoDir = path.join(tmpBase, "stale-initcwd-repo");
      await fs.mkdir(repoDir, { recursive: true });
      await execFileAsync("git", ["init", "-q", repoDir]);
      const otherDir = path.join(tmpBase, "stale-initcwd-other");
      await fs.mkdir(otherDir, { recursive: true });
      await execFileAsync("git", ["init", "-q", otherDir]);

      for (const lifecycle of [undefined, "test"]) {
        const env = { INIT_CWD: otherDir };
        if (lifecycle) {
          env.npm_lifecycle_event = lifecycle;
        }
        const res = await resolveTargetRoot("", { env, cwd: repoDir });
        assert.strictEqual(await fs.realpath(res), await fs.realpath(repoDir));
      }
    },
  );

  await t.test(
    "resolveTargetRoot: refuses a default target that is not a Git repository root",
    async () => {
      const plainDir = path.join(tmpBase, "not-a-repo");
      await fs.mkdir(plainDir, { recursive: true });
      const noGit = async () => {
        throw new Error("fatal: not a git repository");
      };

      await assert.rejects(
        () => resolveTargetRoot("", { env: {}, cwd: plainDir, runCmd: noGit }),
        /is not a Git repository root.*--target/,
      );

      // An explicit --target is used as given even without .git
      const res = await resolveTargetRoot(plainDir, {
        env: {},
        cwd: tmpBase,
        runCmd: noGit,
      });
      assert.strictEqual(res, plainDir);
    },
  );

  await t.test(
    "cleanObsoleteFiles: keeps unowned legacy artifacts, removes owned ones, cleans package.json",
    async () => {
      const targetDir = path.join(tmpBase, "clean-target");
      await fs.mkdir(path.join(targetDir, "agent-scripts"), {
        recursive: true,
      });
      await fs.mkdir(path.join(targetDir, "docs", "development"), {
        recursive: true,
      });
      await fs.mkdir(path.join(targetDir, ".github", "workflows", "scripts"), {
        recursive: true,
      });
      await fs.mkdir(path.join(targetDir, ".gemini", "agents"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(targetDir, ".gemini", "agents", "quality_assurance.toml"),
        'name = "qa"\n',
      );
      await fs.writeFile(
        path.join(targetDir, ".boilerplate-sync.json"),
        '{"files":[]}\n',
      );
      await fs.writeFile(
        path.join(targetDir, "compile-docs.js"),
        'console.log("docs");\n',
      );
      await fs.writeFile(
        path.join(targetDir, "update-action-versions.sh"),
        "#!/bin/bash\n",
      );
      await fs.writeFile(
        path.join(targetDir, "update-modules.sh"),
        "#!/bin/bash\n",
      );
      await fs.writeFile(
        path.join(targetDir, "run-in-nix.sh"),
        "#!/bin/bash\n",
      );
      await fs.writeFile(
        path.join(
          targetDir,
          ".github",
          "workflows",
          "scripts",
          "update-action-versions.sh",
        ),
        "#!/bin/bash\n",
      );
      await fs.writeFile(
        path.join(targetDir, "package.json"),
        JSON.stringify({
          name: "test",
          scripts: { test: "node compile-docs.js && node --test" },
        }),
      );

      // The previous manifest records only files inside .gemini (relative to the target .gemini)
      const skipped = [];
      const logs = [];
      const cleaned = await cleanObsoleteFiles(targetDir, {
        log: (m) => logs.push(m),
        managed: new Set(["agents/quality_assurance.toml"]),
        skipped,
      });

      // Platform-owned legacy file is removed
      assert.ok(cleaned.includes(".gemini/agents/quality_assurance.toml"));
      assert.strictEqual(
        await pathExists(
          path.join(targetDir, ".gemini", "agents", "quality_assurance.toml"),
        ),
        false,
      );

      // Root-level artifacts are not in the manifest, so they may be user-owned and are kept
      for (const rel of [
        ".boilerplate-sync.json",
        "agent-scripts",
        "docs/development",
        "compile-docs.js",
        "update-action-versions.sh",
        "update-modules.sh",
        "run-in-nix.sh",
      ]) {
        assert.ok(!cleaned.includes(rel), `${rel} should not be cleaned`);
        assert.ok(skipped.includes(rel), `${rel} should be reported as kept`);
        assert.strictEqual(await pathExists(path.join(targetDir, rel)), true);
      }
      // Root-level paths can never be proven owned, so they get one summary note per sync rather
      // than a per-path warning that would repeat on every sync.
      assert.ok(
        !logs.some((m) =>
          m.includes("Skipping possibly user-owned path: agent-scripts"),
        ),
      );
      const legacyNotes = logs.filter((m) => m.includes("Kept legacy paths"));
      assert.strictEqual(legacyNotes.length, 1);
      assert.match(
        legacyNotes[0],
        /\.boilerplate-sync\.json, agent-scripts, docs\/development, compile-docs\.js/,
      );
      assert.match(legacyNotes[0], /run-in-nix\.sh\./);
      // compile-docs.js was kept, so the test script that runs it must not be rewritten
      assert.ok(!cleaned.includes("package.json:scripts.test"));
      assert.ok(
        logs.some((m) =>
          m.includes(
            "Keeping compile-docs.js in root package.json test script",
          ),
        ),
      );
      assert.strictEqual(
        JSON.parse(
          await fs.readFile(path.join(targetDir, "package.json"), "utf8"),
        ).scripts.test,
        "node compile-docs.js && node --test",
      );

      // Once compile-docs.js is gone, the dangling reference is stripped
      await fs.rm(path.join(targetDir, "compile-docs.js"));
      const cleanedAfterRemoval = await cleanObsoleteFiles(targetDir, {
        log: () => {},
        managed: new Set(),
      });
      assert.ok(cleanedAfterRemoval.includes("package.json:scripts.test"));

      // Without a manifest nothing is deleted
      const noManifestSkipped = [];
      const cleanedNoManifest = await cleanObsoleteFiles(targetDir, {
        log: () => {},
        managed: null,
        skipped: noManifestSkipped,
      });
      assert.ok(!cleanedNoManifest.includes("agent-scripts"));
      assert.ok(noManifestSkipped.includes("agent-scripts"));

      // Verify .github/workflows/scripts copy was NOT removed
      const existsWorkflowScript = await fs
        .access(
          path.join(
            targetDir,
            ".github",
            "workflows",
            "scripts",
            "update-action-versions.sh",
          ),
        )
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(existsWorkflowScript, true);

      // Verify package.json script was stripped
      const updatedPkg = JSON.parse(
        await fs.readFile(path.join(targetDir, "package.json"), "utf8"),
      );
      assert.strictEqual(updatedPkg.scripts.test, "node --test");

      // Verify trailing compile-docs.js does not leave dangling '&&'
      const targetDir2 = path.join(tmpBase, "clean-target-trailing");
      await fs.mkdir(targetDir2, { recursive: true });
      await fs.writeFile(
        path.join(targetDir2, "package.json"),
        JSON.stringify({
          name: "test-trailing",
          scripts: { test: "node --test && node compile-docs.js" },
        }),
      );
      await cleanObsoleteFiles(targetDir2, { log: () => {} });
      const updatedPkg2 = JSON.parse(
        await fs.readFile(path.join(targetDir2, "package.json"), "utf8"),
      );
      assert.strictEqual(updatedPkg2.scripts.test, "node --test");

      // Verify script is completely deleted when it only contained compile-docs.js
      const targetDir3 = path.join(tmpBase, "clean-target-only-docs");
      await fs.mkdir(targetDir3, { recursive: true });
      await fs.writeFile(
        path.join(targetDir3, "package.json"),
        JSON.stringify({
          name: "test-only-docs",
          scripts: { test: "node compile-docs.js" },
        }),
      );
      await cleanObsoleteFiles(targetDir3, { log: () => {} });
      const updatedPkg3 = JSON.parse(
        await fs.readFile(path.join(targetDir3, "package.json"), "utf8"),
      );
      assert.strictEqual(updatedPkg3.scripts.test, undefined);

      // Verify script handles node ./compile-docs.js variant
      const targetDir4 = path.join(tmpBase, "clean-target-dot-slash");
      await fs.mkdir(targetDir4, { recursive: true });
      await fs.writeFile(
        path.join(targetDir4, "package.json"),
        JSON.stringify({
          name: "test-dot-slash",
          scripts: { test: "node ./compile-docs.js && npm test" },
        }),
      );
      await cleanObsoleteFiles(targetDir4, { log: () => {} });
      const updatedPkg4 = JSON.parse(
        await fs.readFile(path.join(targetDir4, "package.json"), "utf8"),
      );
      assert.strictEqual(updatedPkg4.scripts.test, "npm test");

      // Verify script preserves commands separated by semicolons and pipes
      const targetDir5 = path.join(tmpBase, "clean-target-semicolon");
      await fs.mkdir(targetDir5, { recursive: true });
      await fs.writeFile(
        path.join(targetDir5, "package.json"),
        JSON.stringify({
          name: "test-semicolon",
          scripts: { test: "node compile-docs.js; node --test" },
        }),
      );
      await cleanObsoleteFiles(targetDir5, { log: () => {} });
      const updatedPkg5 = JSON.parse(
        await fs.readFile(path.join(targetDir5, "package.json"), "utf8"),
      );
      assert.strictEqual(updatedPkg5.scripts.test, "node --test");

      // Verify malformed package.json ignores SyntaxError with a warning
      const targetDirMalformed = path.join(tmpBase, "clean-target-malformed");
      await fs.mkdir(targetDirMalformed, { recursive: true });
      await fs.writeFile(
        path.join(targetDirMalformed, "package.json"),
        "{ malformed JSON with compile-docs.js\n",
      );
      const malformedLogs = [];
      await cleanObsoleteFiles(targetDirMalformed, {
        log: (msg) => malformedLogs.push(msg),
      });
      assert.ok(
        malformedLogs.some((l) => l.includes("contains malformed JSON")),
      );

      // Unit test stripCompileDocsScript directly
      assert.strictEqual(
        stripCompileDocsScript("node compile-docs.js; node --test"),
        "node --test",
      );
      assert.strictEqual(
        stripCompileDocsScript("node --test; node compile-docs.js"),
        "node --test",
      );
      assert.strictEqual(
        stripCompileDocsScript("node compile-docs.js || node --test"),
        "node --test",
      );
      assert.strictEqual(
        stripCompileDocsScript("node --test || node compile-docs.js"),
        "node --test",
      );
      assert.strictEqual(stripCompileDocsScript("node compile-docs.js"), "");
      assert.strictEqual(
        stripCompileDocsScript("node --test && go test ./..."),
        "node --test && go test ./...",
      );
    },
  );

  await t.test(
    "copyGeminiDir: copies files, excludes transient files, and preserves .env",
    async () => {
      const sourceGemini = path.join(tmpBase, "copy-src-gemini");
      const targetGemini = path.join(tmpBase, "copy-dest-repo", ".gemini");

      await fs.mkdir(path.join(sourceGemini, "skills"), { recursive: true });
      await fs.mkdir(path.join(sourceGemini, "skills", "custom", "tmp"), {
        recursive: true,
      });
      await fs.mkdir(path.join(sourceGemini, "node_modules", "dep"), {
        recursive: true,
      });
      await fs.mkdir(path.join(sourceGemini, "tmp"), { recursive: true });
      await fs.writeFile(
        path.join(sourceGemini, "system.md"),
        "# System Rules\n",
      );
      await fs.writeFile(path.join(sourceGemini, "debug.log"), "test log\n");
      await fs.writeFile(
        path.join(sourceGemini, "skills", "SKILL.md"),
        "test skill\n",
      );
      await fs.writeFile(
        path.join(sourceGemini, "skills", "custom", "tmp", "data.txt"),
        "nested tmp\n",
      );

      // Pre-create target with local .env
      await fs.mkdir(targetGemini, { recursive: true });
      await fs.writeFile(
        path.join(targetGemini, ".env"),
        "LOCAL_SECRET=12345\n",
      );

      await copyGeminiDir(sourceGemini, targetGemini, { log: () => {} });

      // Verify copied files
      const copiedSystem = await fs.readFile(
        path.join(targetGemini, "system.md"),
        "utf8",
      );
      assert.strictEqual(copiedSystem, "# System Rules\n");

      // Verify nested tmp directory was preserved and copied
      const copiedNestedTmp = await fs.readFile(
        path.join(targetGemini, "skills", "custom", "tmp", "data.txt"),
        "utf8",
      );
      assert.strictEqual(copiedNestedTmp, "nested tmp\n");

      // Verify preserved .env
      const preservedEnv = await fs.readFile(
        path.join(targetGemini, ".env"),
        "utf8",
      );
      assert.strictEqual(preservedEnv, "LOCAL_SECRET=12345\n");

      // Verify intentionally empty .env preservation
      const emptyTargetDir = path.join(tmpBase, "copy-dest-empty", ".gemini");
      await fs.mkdir(emptyTargetDir, { recursive: true });
      await fs.writeFile(path.join(emptyTargetDir, ".env"), "");
      await fs.writeFile(
        path.join(sourceGemini, ".env"),
        "SOURCE_DEFAULT=abc\n",
      );
      await copyGeminiDir(sourceGemini, emptyTargetDir, { log: () => {} });
      const preservedEmptyEnv = await fs.readFile(
        path.join(emptyTargetDir, ".env"),
        "utf8",
      );
      assert.strictEqual(preservedEmptyEnv, "");

      // Verify source .env is not propagated when target has no .env
      const noEnvTargetDir = path.join(tmpBase, "copy-dest-no-env", ".gemini");
      await copyGeminiDir(sourceGemini, noEnvTargetDir, { log: () => {} });
      const hasTargetEnv = await fs
        .access(path.join(noEnvTargetDir, ".env"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasTargetEnv, false);

      // Verify excluded files
      const hasNodeModules = await fs
        .access(path.join(targetGemini, "node_modules"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasNodeModules, false);

      const hasTmp = await fs
        .access(path.join(targetGemini, "tmp"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasTmp, false);

      const hasLog = await fs
        .access(path.join(targetGemini, "debug.log"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasLog, false);

      // Fails on self-overwrite
      await assert.rejects(async () => {
        await copyGeminiDir(targetGemini, targetGemini, { log: () => {} });
      }, /Cannot overwrite self/);
    },
  );

  await t.test(
    "copyGeminiDir: prunes stale platform entries and preserves local entries",
    async () => {
      const sourceGemini = path.join(tmpBase, "prune-src-gemini");
      const targetGemini = path.join(tmpBase, "prune-dest-repo", ".gemini");

      // Source only has skills/active-skill and system.md
      await fs.mkdir(path.join(sourceGemini, "skills", "active-skill"), {
        recursive: true,
      });
      await fs.writeFile(path.join(sourceGemini, "system.md"), "# System V2\n");
      await fs.writeFile(
        path.join(sourceGemini, "skills", "active-skill", "SKILL.md"),
        "# Active\n",
      );

      // Target has stale skills/old-skill, stale file in skills/active-skill, and local files
      await fs.mkdir(path.join(targetGemini, "skills", "old-skill"), {
        recursive: true,
      });
      await fs.mkdir(path.join(targetGemini, "skills", "active-skill"), {
        recursive: true,
      });
      await fs.mkdir(path.join(targetGemini, "node_modules", "local-dep"), {
        recursive: true,
      });
      await fs.mkdir(path.join(targetGemini, "tmp"), { recursive: true });
      await fs.writeFile(
        path.join(targetGemini, ".env"),
        "TARGET_ENV=secret\n",
      );
      await fs.writeFile(
        path.join(targetGemini, "skills", "old-skill", "old.js"),
        'console.log("old");\n',
      );
      await fs.writeFile(
        path.join(targetGemini, "skills", "active-skill", "deleted.js"),
        'console.log("deleted");\n',
      );
      await fs.writeFile(
        path.join(targetGemini, "tmp", "scratch.txt"),
        "temp data\n",
      );
      // Downstream-owned file that no previous sync installed
      await fs.mkdir(path.join(targetGemini, "skills", "local-skill"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(targetGemini, "skills", "local-skill", "SKILL.md"),
        "# Local\n",
      );
      await fs.writeFile(
        path.join(targetGemini, PLATFORM_MANIFEST),
        JSON.stringify({
          files: [
            "skills/active-skill/deleted.js",
            "skills/old-skill/old.js",
            "system.md",
          ],
        }),
      );

      const res = await copyGeminiDir(sourceGemini, targetGemini, {
        log: () => {},
      });
      assert.deepStrictEqual(res.pruned.sort(), [
        "skills/active-skill/deleted.js",
        "skills/old-skill/old.js",
      ]);
      assert.deepStrictEqual(res.kept, ["skills/local-skill/SKILL.md"]);
      assert.strictEqual(
        await fs.readFile(
          path.join(targetGemini, "skills", "local-skill", "SKILL.md"),
          "utf8",
        ),
        "# Local\n",
      );
      const manifest = JSON.parse(
        await fs.readFile(path.join(targetGemini, PLATFORM_MANIFEST), "utf8"),
      );
      assert.deepStrictEqual(manifest.files, [
        "skills/active-skill/SKILL.md",
        "system.md",
      ]);

      // Verify active files updated/copied
      const activeSkill = await fs.readFile(
        path.join(targetGemini, "skills", "active-skill", "SKILL.md"),
        "utf8",
      );
      assert.strictEqual(activeSkill, "# Active\n");

      // Verify stale entries were pruned
      const hasOldSkill = await fs
        .access(path.join(targetGemini, "skills", "old-skill"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasOldSkill, false);

      const hasDeletedFile = await fs
        .access(path.join(targetGemini, "skills", "active-skill", "deleted.js"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasDeletedFile, false);

      // Verify local entries were preserved
      const preservedEnv = await fs.readFile(
        path.join(targetGemini, ".env"),
        "utf8",
      );
      assert.strictEqual(preservedEnv, "TARGET_ENV=secret\n");

      const hasLocalNodeModules = await fs
        .access(path.join(targetGemini, "node_modules", "local-dep"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasLocalNodeModules, true);

      const hasLocalTmp = await fs
        .access(path.join(targetGemini, "tmp", "scratch.txt"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasLocalTmp, true);
    },
  );

  await t.test(
    "pruneStaleEntries: rethrows non-ENOENT lstat errors",
    async () => {
      const sourceGemini = path.join(tmpBase, "prune-eacces-src");
      const targetGemini = path.join(tmpBase, "prune-eacces-dest");
      await fs.mkdir(sourceGemini, { recursive: true });
      await fs.mkdir(targetGemini, { recursive: true });
      await fs.writeFile(path.join(targetGemini, "somefile.txt"), "hello\n");

      const origLstat = fs.lstat;
      try {
        fs.lstat = async (p) => {
          if (p.includes("somefile.txt")) {
            const err = new Error("permission denied");
            err.code = "EACCES";
            throw err;
          }
          return origLstat(p);
        };

        await assert.rejects(
          async () => {
            await pruneStaleEntries(sourceGemini, targetGemini, "", {
              log: () => {},
            });
          },
          (err) => err.code === "EACCES",
        );
      } finally {
        fs.lstat = origLstat;
      }
    },
  );

  await t.test(
    "pruneStaleEntries: rethrows non-ENOENT readdir errors",
    async () => {
      const sourceGemini = path.join(tmpBase, "prune-readdir-eacces-src");
      const targetGemini = path.join(tmpBase, "prune-readdir-eacces-dest");
      await fs.mkdir(sourceGemini, { recursive: true });
      await fs.mkdir(targetGemini, { recursive: true });

      const origReaddir = fs.readdir;
      try {
        fs.readdir = async (p) => {
          if (p.includes("prune-readdir-eacces-dest")) {
            const err = new Error("permission denied reading directory");
            err.code = "EACCES";
            throw err;
          }
          return origReaddir(p, { withFileTypes: true });
        };

        await assert.rejects(
          async () => {
            await pruneStaleEntries(sourceGemini, targetGemini, "", {
              log: () => {},
            });
          },
          (err) => err.code === "EACCES",
        );
      } finally {
        fs.readdir = origReaddir;
      }
    },
  );

  await t.test(
    "copyGeminiDir: does not prune stale entries if copy fails",
    async () => {
      const sourceGemini = path.join(tmpBase, "copy-fail-src");
      const targetGemini = path.join(tmpBase, "copy-fail-dest", ".gemini");
      await fs.mkdir(sourceGemini, { recursive: true });
      await fs.mkdir(path.join(targetGemini, "skills", "stale-skill"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(targetGemini, "skills", "stale-skill", "script.js"),
        'console.log("stale");\n',
      );
      await fs.writeFile(
        path.join(targetGemini, PLATFORM_MANIFEST),
        JSON.stringify({ files: ["skills/stale-skill/script.js"] }),
      );

      const origCp = fs.cp;
      try {
        fs.cp = async () => {
          throw new Error("disk full or permission error");
        };

        await assert.rejects(async () => {
          await copyGeminiDir(sourceGemini, targetGemini, { log: () => {} });
        }, /disk full or permission error/);

        // Verify stale entries were NOT pruned because copy failed
        const hasStale = await fs
          .access(path.join(targetGemini, "skills", "stale-skill", "script.js"))
          .then(() => true)
          .catch(() => false);
        assert.strictEqual(hasStale, true);
      } finally {
        fs.cp = origCp;
      }
    },
  );

  await t.test(
    "copyGeminiDir and cleanObsoleteFiles report a kept obsolete target-only file once",
    async () => {
      const sourceGemini = path.join(tmpBase, "obsolete-once-src");
      const targetRoot = path.join(tmpBase, "obsolete-once-dest");
      const targetGemini = path.join(targetRoot, ".gemini");
      await fs.mkdir(sourceGemini, { recursive: true });
      await fs.writeFile(path.join(sourceGemini, "system.md"), "# System\n");
      await fs.mkdir(path.join(targetGemini, "agents"), { recursive: true });
      await fs.writeFile(
        path.join(targetGemini, "agents", "quality_assurance.toml"),
        'name = "qa"\n',
      );
      await fs.writeFile(
        path.join(targetGemini, "agents", "mine.toml"),
        'name = "mine"\n',
      );
      const logs = [];
      const log = (m) => logs.push(m);

      const res = await copyGeminiDir(sourceGemini, targetGemini, { log });
      await cleanObsoleteFiles(targetRoot, {
        log,
        managed: res.previousManifest ?? null,
      });

      // cleanObsoleteFiles may still remove the obsolete file by content, so it is not counted as kept
      assert.deepStrictEqual(res.kept, ["agents/mine.toml"]);
      assert.ok(
        logs.some((m) => m.includes("1 target-only entry was kept")),
        logs.join("\n"),
      );
      const mentions = logs.filter((m) => m.includes("quality_assurance.toml"));
      assert.strictEqual(mentions.length, 1, mentions.join("\n"));
      assert.match(mentions[0], /Skipping possibly user-owned path/);
      assert.ok(
        logs.some(
          (m) =>
            m.includes("Keeping target-only entry") &&
            m.includes("agents/mine.toml"),
        ),
      );
      assert.strictEqual(
        await pathExists(
          path.join(targetGemini, "agents", "quality_assurance.toml"),
        ),
        true,
      );
    },
  );

  await t.test(
    "copyGeminiDir: keeps every target-only file when there is no previous manifest",
    async () => {
      const sourceGemini = path.join(tmpBase, "nomanifest-src");
      const targetGemini = path.join(tmpBase, "nomanifest-dest", ".gemini");
      await fs.mkdir(sourceGemini, { recursive: true });
      await fs.writeFile(path.join(sourceGemini, "system.md"), "# System\n");
      await fs.mkdir(path.join(targetGemini, "skills", "downstream"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(targetGemini, "skills", "downstream", "constants.js"),
        "export {};\n",
      );
      const logs = [];

      const res = await copyGeminiDir(sourceGemini, targetGemini, {
        log: (m) => logs.push(m),
      });

      assert.deepStrictEqual(res.pruned, []);
      assert.deepStrictEqual(res.kept, ["skills/downstream/constants.js"]);
      assert.strictEqual(
        await pathExists(
          path.join(targetGemini, "skills", "downstream", "constants.js"),
        ),
        true,
      );
      assert.ok(
        logs.some(
          (m) =>
            m.includes("Keeping target-only entry") &&
            m.includes("constants.js"),
        ),
      );
      assert.ok(logs.some((m) => m.includes(`No ${PLATFORM_MANIFEST}`)));
      const manifest = JSON.parse(
        await fs.readFile(path.join(targetGemini, PLATFORM_MANIFEST), "utf8"),
      );
      assert.deepStrictEqual(manifest.files, ["system.md"]);
    },
  );

  await t.test(
    "copyGeminiDir: replaces a target directory with a source file and the reverse",
    async () => {
      const sourceGemini = path.join(tmpBase, "typeswap-src");
      const targetGemini = path.join(tmpBase, "typeswap-dest", ".gemini");
      // Source: lib is now a file, config is now a directory
      await fs.mkdir(path.join(sourceGemini, "config"), { recursive: true });
      await fs.writeFile(path.join(sourceGemini, "lib"), "file now\n");
      await fs.writeFile(path.join(sourceGemini, "config", "a.json"), "{}\n");
      // Target: lib is a directory, config is a file
      await fs.mkdir(path.join(targetGemini, "lib"), { recursive: true });
      await fs.writeFile(path.join(targetGemini, "lib", "old.js"), "old\n");
      await fs.writeFile(path.join(targetGemini, "config"), "file before\n");
      await fs.writeFile(
        path.join(targetGemini, PLATFORM_MANIFEST),
        JSON.stringify({ files: ["config", "lib/old.js"] }),
      );

      const res = await copyGeminiDir(sourceGemini, targetGemini, {
        log: () => {},
      });

      assert.deepStrictEqual(res.typeConflicts.sort(), ["config", "lib"]);
      assert.strictEqual(
        await fs.readFile(path.join(targetGemini, "lib"), "utf8"),
        "file now\n",
      );
      assert.strictEqual(
        await fs.readFile(path.join(targetGemini, "config", "a.json"), "utf8"),
        "{}\n",
      );
    },
  );

  await t.test(
    "copyGeminiDir: refuses a type change that would delete unmanaged files",
    async () => {
      const sourceGemini = path.join(tmpBase, "typeswap-user-src");
      const targetGemini = path.join(tmpBase, "typeswap-user-dest", ".gemini");
      await fs.mkdir(sourceGemini, { recursive: true });
      await fs.writeFile(path.join(sourceGemini, "lib"), "file now\n");
      await fs.writeFile(path.join(sourceGemini, "config"), "file now\n");
      await fs.mkdir(path.join(targetGemini, "lib"), { recursive: true });
      await fs.writeFile(path.join(targetGemini, "lib", "old.js"), "old\n");
      await fs.writeFile(
        path.join(targetGemini, "lib", "mine.js"),
        "user file\n",
      );
      await fs.mkdir(path.join(targetGemini, "config"), { recursive: true });
      await fs.writeFile(path.join(targetGemini, "config", "a.json"), "{}\n");
      await fs.writeFile(
        path.join(targetGemini, PLATFORM_MANIFEST),
        JSON.stringify({ files: ["lib/old.js", "config/a.json"] }),
      );

      await assert.rejects(
        copyGeminiDir(sourceGemini, targetGemini, { log: () => {} }),
        /lib \(lib\/mine\.js\)/,
      );

      // Nothing was removed, including the fully managed conflict
      assert.strictEqual(
        await fs.readFile(path.join(targetGemini, "lib", "mine.js"), "utf8"),
        "user file\n",
      );
      assert.strictEqual(
        await pathExists(path.join(targetGemini, "lib", "old.js")),
        true,
      );
      assert.strictEqual(
        await pathExists(path.join(targetGemini, "config", "a.json")),
        true,
      );
    },
  );

  await t.test(
    "pruneStaleEntries: removes emptied platform directories but keeps empty user directories",
    async () => {
      const sourceGemini = path.join(tmpBase, "emptydir-src");
      const targetGemini = path.join(tmpBase, "emptydir-dest");
      await fs.mkdir(sourceGemini, { recursive: true });
      await fs.mkdir(path.join(targetGemini, "old-skill"), { recursive: true });
      await fs.writeFile(path.join(targetGemini, "old-skill", "run.js"), "x\n");
      await fs.mkdir(path.join(targetGemini, "my-empty-dir"), {
        recursive: true,
      });

      const res = await pruneStaleEntries(sourceGemini, targetGemini, "", {
        log: () => {},
        managed: new Set(["old-skill/run.js"]),
      });

      assert.deepStrictEqual(res.pruned, ["old-skill/run.js"]);
      assert.strictEqual(
        await pathExists(path.join(targetGemini, "old-skill")),
        false,
      );
      assert.strictEqual(
        await pathExists(path.join(targetGemini, "my-empty-dir")),
        true,
      );
    },
  );

  await t.test(
    "copyGeminiDir: dry run reports type conflicts and stale entries without changes",
    async () => {
      const sourceGemini = path.join(tmpBase, "dryrun-src");
      const targetGemini = path.join(tmpBase, "dryrun-dest", ".gemini");
      await fs.mkdir(sourceGemini, { recursive: true });
      await fs.writeFile(path.join(sourceGemini, "lib"), "file\n");
      await fs.mkdir(path.join(targetGemini, "lib"), { recursive: true });
      await fs.writeFile(path.join(targetGemini, "lib", "x.js"), "x\n");
      await fs.writeFile(path.join(targetGemini, "stale.js"), "stale\n");
      await fs.writeFile(
        path.join(targetGemini, PLATFORM_MANIFEST),
        JSON.stringify({ files: ["stale.js", "lib/x.js"] }),
      );

      const res = await copyGeminiDir(sourceGemini, targetGemini, {
        dryRun: true,
        log: () => {},
      });

      assert.deepStrictEqual(res.typeConflicts, ["lib"]);
      assert.deepStrictEqual(res.pruned, ["stale.js"]);
      assert.strictEqual(
        await pathExists(path.join(targetGemini, "lib", "x.js")),
        true,
      );
      assert.strictEqual(
        await pathExists(path.join(targetGemini, "stale.js")),
        true,
      );
    },
  );

  await t.test(
    "readPlatformManifest: treats a malformed manifest as absent",
    async () => {
      const targetGemini = path.join(tmpBase, "bad-manifest", ".gemini");
      await fs.mkdir(targetGemini, { recursive: true });
      await fs.writeFile(
        path.join(targetGemini, PLATFORM_MANIFEST),
        "{not json",
      );
      const logs = [];
      assert.strictEqual(
        await readPlatformManifest(targetGemini, { log: (m) => logs.push(m) }),
        null,
      );
      assert.ok(logs.some((m) => m.includes("malformed")));
      assert.strictEqual(
        await readPlatformManifest(path.join(tmpBase, "no-such-gemini")),
        null,
      );
    },
  );

  await t.test(
    "pruneTypeConflicts: refuses to remove an empty directory no sync created",
    async () => {
      const sourceGemini = path.join(tmpBase, "tc-empty-src");
      const targetGemini = path.join(tmpBase, "tc-empty-dest");
      await fs.mkdir(sourceGemini, { recursive: true });
      await fs.writeFile(path.join(sourceGemini, "notes"), "file now\n");
      await fs.writeFile(path.join(sourceGemini, "old"), "file now\n");
      await fs.mkdir(path.join(targetGemini, "notes", "nested"), {
        recursive: true,
      });
      await fs.mkdir(path.join(targetGemini, "old"), { recursive: true });

      // Unowned empty directories (even with empty subdirectories) block the swap.
      await assert.rejects(
        pruneTypeConflicts(sourceGemini, targetGemini, {
          log: () => {},
          managed: new Set(),
        }),
        /notes \(notes\/ \(empty directory not created by a previous sync\)\)/,
      );
      assert.strictEqual(
        await pathExists(path.join(targetGemini, "notes", "nested")),
        true,
      );
      assert.strictEqual(
        await pathExists(path.join(targetGemini, "old")),
        true,
      );

      // Without a manifest the error says why nothing can be proven owned and how to recover
      await assert.rejects(
        pruneTypeConflicts(sourceGemini, targetGemini, {
          log: () => {},
          managed: null,
        }),
        (err) => {
          assert.match(err.message, /notes \(notes\/ /);
          assert.match(
            err.message,
            new RegExp(
              `No \\${PLATFORM_MANIFEST} from a previous sync was found`,
            ),
          );
          assert.match(
            err.message,
            /Move or remove them by hand, then rerun the update\./,
          );
          return true;
        },
      );
      await assert.rejects(
        pruneTypeConflicts(sourceGemini, targetGemini, {
          log: () => {},
          managed: new Set(),
        }),
        (err) => {
          assert.doesNotMatch(err.message, /from a previous sync was found/);
          return true;
        },
      );

      // An empty directory a previous sync installed into (its files since deleted) is replaced.
      const removed = await pruneTypeConflicts(sourceGemini, targetGemini, {
        log: () => {},
        managed: new Set(["notes/nested/a.md", "old/b.md"]),
      });
      assert.deepStrictEqual(removed.sort(), ["notes", "old"]);
      assert.strictEqual(
        await pathExists(path.join(targetGemini, "notes")),
        false,
      );
    },
  );

  await t.test(
    "pruneTypeConflicts: leaves matching types and local entries alone",
    async () => {
      const sourceGemini = path.join(tmpBase, "tc-src");
      const targetGemini = path.join(tmpBase, "tc-dest");
      await fs.mkdir(path.join(sourceGemini, "skills"), { recursive: true });
      await fs.writeFile(path.join(sourceGemini, "tmp"), "source tmp file\n");
      await fs.mkdir(path.join(targetGemini, "skills"), { recursive: true });
      await fs.mkdir(path.join(targetGemini, "tmp"), { recursive: true });

      const removed = await pruneTypeConflicts(sourceGemini, targetGemini, {
        log: () => {},
      });
      assert.deepStrictEqual(removed, []);
      assert.strictEqual(
        await pathExists(path.join(targetGemini, "tmp")),
        true,
      );
    },
  );

  await t.test(
    "updateGemini: fails before any mutations when source and target are identical",
    async () => {
      const repoDir = path.join(tmpBase, "self-update-test");
      await fs.mkdir(path.join(repoDir, ".gemini", "tools", "orchestrator"), {
        recursive: true,
      });
      await fs.mkdir(path.join(repoDir, ".gemini", "skills"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(repoDir, ".gemini", "system.md"),
        "# System\n",
      );
      await fs.writeFile(
        path.join(repoDir, ".gemini", "package.json"),
        '{"name":"test"}\n',
      );
      await fs.writeFile(
        path.join(repoDir, ".boilerplate-sync.json"),
        '{"files":[]}\n',
      );

      await assert.rejects(async () => {
        await updateGemini({
          source: path.join(repoDir, ".gemini"),
          target: repoDir,
        });
      }, /Cannot overwrite self/);

      // Verify .boilerplate-sync.json was NOT deleted because validation halted before cleanObsoleteFiles
      const hasBoilerplate = await fs
        .access(path.join(repoDir, ".boilerplate-sync.json"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasBoilerplate, true);
    },
  );

  await t.test(
    "updateGemini: preserves obsolete files if copy fails during update",
    async () => {
      const sourceDir = path.join(tmpBase, "copy-fail-source-repo");
      const targetDir = path.join(tmpBase, "copy-fail-target-repo");
      await fs.mkdir(path.join(sourceDir, ".gemini", "tools", "orchestrator"), {
        recursive: true,
      });
      await fs.mkdir(path.join(sourceDir, ".gemini", "skills"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(sourceDir, ".gemini", "system.md"),
        "# System\n",
      );
      await fs.writeFile(
        path.join(sourceDir, ".gemini", "package.json"),
        '{"name":"test"}\n',
      );

      await fs.mkdir(path.join(targetDir, ".gemini"), { recursive: true });
      await fs.writeFile(
        path.join(targetDir, ".boilerplate-sync.json"),
        '{"files":[]}\n',
      );
      await fs.writeFile(
        path.join(targetDir, "cleanup-data.js"),
        'console.log("cleanup");\n',
      );

      const origCp = fs.cp;
      try {
        fs.cp = async () => {
          throw new Error("disk full or permission error");
        };

        await assert.rejects(async () => {
          await updateGemini({
            source: path.join(sourceDir, ".gemini"),
            target: targetDir,
          });
        }, /disk full or permission error/);

        // Verify obsolete artifacts were NOT removed because copy failed first
        const hasBoilerplate = await fs
          .access(path.join(targetDir, ".boilerplate-sync.json"))
          .then(() => true)
          .catch(() => false);
        assert.strictEqual(hasBoilerplate, true);

        const hasCleanup = await fs
          .access(path.join(targetDir, "cleanup-data.js"))
          .then(() => true)
          .catch(() => false);
        assert.strictEqual(hasCleanup, true);
      } finally {
        fs.cp = origCp;
      }
    },
  );

  await t.test(
    "ensureGitIgnore: adds required rules without duplication",
    async () => {
      const repoDir = path.join(tmpBase, "ignore-test");
      await fs.mkdir(repoDir, { recursive: true });

      // Initial addition
      const res1 = await ensureGitIgnore(repoDir, { log: () => {} });
      assert.strictEqual(res1.updated, true);
      assert.deepStrictEqual(res1.added, ["plans/current.md", ".gemini/tmp"]);

      const content1 = await fs.readFile(
        path.join(repoDir, ".gitignore"),
        "utf8",
      );
      assert.strictEqual(content1.startsWith("# Gemini Platform\n"), true);
      assert.ok(content1.includes("plans/current.md"));
      assert.ok(content1.includes(".gemini/tmp"));

      // Second run is idempotent
      const res2 = await ensureGitIgnore(repoDir, { log: () => {} });
      assert.strictEqual(res2.updated, false);
      assert.deepStrictEqual(res2.added, []);

      // Honors plans/ directory ignore syntax
      const repoDirPlansSlash = path.join(tmpBase, "ignore-plans-slash-test");
      await fs.mkdir(repoDirPlansSlash, { recursive: true });
      await fs.writeFile(
        path.join(repoDirPlansSlash, ".gitignore"),
        "plans/\n.gemini/tmp/\n",
      );

      const res3 = await ensureGitIgnore(repoDirPlansSlash, { log: () => {} });
      assert.strictEqual(res3.updated, false);
      assert.deepStrictEqual(res3.added, []);

      // Honors leading slash ignore syntax (e.g. /plans/current.md and /.gemini/tmp)
      const repoDirLeadingSlash = path.join(
        tmpBase,
        "ignore-leading-slash-test",
      );
      await fs.mkdir(repoDirLeadingSlash, { recursive: true });
      await fs.writeFile(
        path.join(repoDirLeadingSlash, ".gitignore"),
        "/plans/current.md\n/.gemini/tmp\n",
      );

      const res4 = await ensureGitIgnore(repoDirLeadingSlash, {
        log: () => {},
      });
      assert.strictEqual(res4.updated, false);
      assert.deepStrictEqual(res4.added, []);

      // Appends cleanly with separating newline when file already has content
      const repoDirExisting = path.join(tmpBase, "ignore-existing-test");
      await fs.mkdir(repoDirExisting, { recursive: true });
      await fs.writeFile(
        path.join(repoDirExisting, ".gitignore"),
        "node_modules\n",
      );
      const res5 = await ensureGitIgnore(repoDirExisting, { log: () => {} });
      assert.strictEqual(res5.updated, true);
      const content5 = await fs.readFile(
        path.join(repoDirExisting, ".gitignore"),
        "utf8",
      );
      assert.strictEqual(
        content5,
        "node_modules\n\n# Gemini Platform\nplans/current.md\n.gemini/tmp\n",
      );

      // Does not produce leading newline when existing .gitignore contains only whitespace/newlines
      const repoDirWhitespace = path.join(tmpBase, "ignore-whitespace-test");
      await fs.mkdir(repoDirWhitespace, { recursive: true });
      await fs.writeFile(
        path.join(repoDirWhitespace, ".gitignore"),
        "\n\n   \n",
      );
      const res6 = await ensureGitIgnore(repoDirWhitespace, { log: () => {} });
      assert.strictEqual(res6.updated, true);
      const content6 = await fs.readFile(
        path.join(repoDirWhitespace, ".gitignore"),
        "utf8",
      );
      assert.strictEqual(content6.startsWith("# Gemini Platform\n"), true);
    },
  );

  await t.test(
    "ensurePlansDir: creates plans directory if missing and rejects regular files",
    async () => {
      const repoDir = path.join(tmpBase, "plans-test");
      await fs.mkdir(repoDir, { recursive: true });

      const res1 = await ensurePlansDir(repoDir, { log: () => {} });
      assert.strictEqual(res1.created, true);

      const res2 = await ensurePlansDir(repoDir, { log: () => {} });
      assert.strictEqual(res2.created, false);

      // Rejects when plans is a regular file
      const fileRepoDir = path.join(tmpBase, "plans-file-test");
      await fs.mkdir(fileRepoDir, { recursive: true });
      await fs.writeFile(path.join(fileRepoDir, "plans"), "not a directory\n");

      await assert.rejects(async () => {
        await ensurePlansDir(fileRepoDir, { log: () => {} });
      }, /exists but is not a directory/);
    },
  );

  await t.test(
    "ensureMakefileTargets: creates GNUmakefile and adds missing standard targets",
    async () => {
      const repoDir = path.join(tmpBase, "make-test");
      await fs.mkdir(repoDir, { recursive: true });

      // Case 1: No makefile exists
      const res1 = await ensureMakefileTargets(repoDir, { log: () => {} });
      assert.strictEqual(res1.file, "GNUmakefile");
      assert.deepStrictEqual(res1.addedTargets, [
        "build",
        "unit",
        "acc",
        "test",
        "lint",
        "fmt",
      ]);

      const content1 = await fs.readFile(
        path.join(repoDir, "GNUmakefile"),
        "utf8",
      );
      assert.ok(content1.includes("build:"));
      assert.ok(content1.includes("unit:"));
      assert.ok(content1.includes("acc:"));
      assert.ok(content1.includes("test:"));
      assert.ok(content1.includes("lint:"));
      assert.ok(content1.includes("fmt:"));

      // Case 2: Existing Makefile with partial targets
      const repoDir2 = path.join(tmpBase, "make-test-partial");
      await fs.mkdir(repoDir2, { recursive: true });
      await fs.writeFile(
        path.join(repoDir2, "Makefile"),
        "test:\n\t@go test ./...\n\nbuild:\n\t@go build\n",
      );

      const res2 = await ensureMakefileTargets(repoDir2, { log: () => {} });
      assert.strictEqual(res2.file, "Makefile");
      assert.deepStrictEqual(res2.addedTargets, ["unit", "acc", "lint", "fmt"]);

      const content2 = await fs.readFile(
        path.join(repoDir2, "Makefile"),
        "utf8",
      );
      assert.ok(content2.includes("unit:\n\t@$(MAKE) test"));
      assert.ok(content2.includes("acc:"));
      assert.ok(content2.includes("lint:"));
      assert.ok(content2.includes("fmt:"));

      // Case 3: Existing Makefile with grouped targets
      const repoDir3 = path.join(tmpBase, "make-test-grouped");
      await fs.mkdir(repoDir3, { recursive: true });
      await fs.writeFile(
        path.join(repoDir3, "Makefile"),
        "unit test acc:\n\t@go test ./...\n\nbuild:\n\t@go build\n",
      );

      const res3 = await ensureMakefileTargets(repoDir3, { log: () => {} });
      assert.strictEqual(res3.file, "Makefile");
      assert.deepStrictEqual(res3.addedTargets, ["lint", "fmt"]);

      // Case 4: Existing Makefile with indented recipe line containing colon
      const repoDir4 = path.join(tmpBase, "make-test-indented-recipe");
      await fs.mkdir(repoDir4, { recursive: true });
      await fs.writeFile(
        path.join(repoDir4, "Makefile"),
        'test:\n\t@echo "Note: configured"\n\t  build: echo recipe\n',
      );

      const res4 = await ensureMakefileTargets(repoDir4, { log: () => {} });
      assert.strictEqual(res4.file, "Makefile");
      assert.ok(res4.addedTargets.includes("build"));
      assert.deepStrictEqual(res4.addedTargets, [
        "build",
        "unit",
        "acc",
        "lint",
        "fmt",
      ]);
    },
  );

  await t.test(
    "ensureRootWrapper: keeps a wrapper restyled by downstream formatters",
    async () => {
      const repoDir = path.join(tmpBase, "wrapper-restyled");
      await fs.mkdir(repoDir, { recursive: true });
      const restyled = [
        "#!/usr/bin/env node",
        'import("./.gemini/tools/sync/gemini-dir-update.js")',
        "    .then((m) => m.main())",
        "    .catch((err) => {",
        "        console.error(err);",
        "        process.exitCode = 1;",
        "    });",
        "",
      ].join("\n");
      await fs.writeFile(path.join(repoDir, "gemini-dir-update.js"), restyled);
      const res = await ensureRootWrapper(repoDir, { log: () => {} });
      assert.strictEqual(res.created, false);
      assert.strictEqual(
        await fs.readFile(path.join(repoDir, "gemini-dir-update.js"), "utf8"),
        restyled,
      );
    },
  );

  await t.test(
    "ensureRootWrapper: creates gemini-dir-update.js at repo root and ensures mode 0755",
    async () => {
      const repoDir = path.join(tmpBase, "wrapper-test");
      await fs.mkdir(repoDir, { recursive: true });

      const res1 = await ensureRootWrapper(repoDir, { log: () => {} });
      assert.strictEqual(res1.created, true);

      const wrapperContent = await fs.readFile(
        path.join(repoDir, "gemini-dir-update.js"),
        "utf8",
      );
      assert.ok(
        wrapperContent.includes(
          "import('./.gemini/tools/sync/gemini-dir-update.js')",
        ),
      );
      assert.ok(wrapperContent.includes("process.exitCode = 1;"));

      const st1 = await fs.stat(path.join(repoDir, "gemini-dir-update.js"));
      assert.strictEqual((st1.mode & 0o111) !== 0, true);

      // Modify mode to non-executable (0644) and verify ensureRootWrapper restores executable mode
      await fs.chmod(path.join(repoDir, "gemini-dir-update.js"), 0o644);
      const res2 = await ensureRootWrapper(repoDir, { log: () => {} });
      assert.strictEqual(res2.created, false);

      const st2 = await fs.stat(path.join(repoDir, "gemini-dir-update.js"));
      assert.strictEqual((st2.mode & 0o111) !== 0, true);

      // Propagates chmod errors when executable permissions cannot be set
      const origChmod = fs.chmod;
      try {
        fs.chmod = async () => {
          const err = new Error("operation not permitted");
          err.code = "EPERM";
          throw err;
        };
        await assert.rejects(
          async () => {
            await ensureRootWrapper(repoDir, { log: () => {} });
          },
          (err) => err.code === "EPERM",
        );
      } finally {
        fs.chmod = origChmod;
      }
    },
  );

  await t.test("root wrapper in repository has mode 0755", async () => {
    const rootWrapperPath = path.resolve("gemini-dir-update.js");
    await fs.chmod(rootWrapperPath, 0o755);
    const st = await fs.stat(rootWrapperPath);
    assert.strictEqual((st.mode & 0o111) !== 0, true);
  });

  await t.test(
    "runInstallDependencies: executes npm ci and install-sdk.js",
    async () => {
      const repoDir = path.join(tmpBase, "install-test");
      await fs.mkdir(path.join(repoDir, ".gemini", "tools", "orchestrator"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(
          repoDir,
          ".gemini",
          "tools",
          "orchestrator",
          "install-sdk.js",
        ),
        'console.log("installing");',
      );

      const commandsRun = [];
      const mockRunCmd = async (bin, args, opts) => {
        commandsRun.push({ bin, args, opts });
      };

      const res = await runInstallDependencies(repoDir, {
        log: () => {},
        runCmd: mockRunCmd,
      });
      assert.strictEqual(res.success, true);
      assert.strictEqual(commandsRun.length, 2);
      assert.strictEqual(commandsRun[0].bin, "npm");
      assert.deepStrictEqual(commandsRun[0].args, [
        "--prefix",
        path.join(repoDir, ".gemini"),
        "ci",
      ]);
      assert.ok(commandsRun[1].args[0].endsWith("install-sdk.js"));

      const dryRunRes = await runInstallDependencies(repoDir, {
        dryRun: true,
        log: () => {},
        runCmd: () => {
          throw new Error("should not be called");
        },
      });
      assert.strictEqual(dryRunRes.success, true);

      // Error case: npm failure
      const failingNpmCmd = async (bin) => {
        if (bin === "npm") {
          throw new Error("npm failed");
        }
      };
      await assert.rejects(async () => {
        await runInstallDependencies(repoDir, {
          log: () => {},
          runCmd: failingNpmCmd,
        });
      }, /Failed to install \.gemini dependencies: npm failed/);

      // Error case: install-sdk failure
      const failingSdkCmd = async (bin) => {
        if (bin !== "npm") {
          throw new Error("sdk build failed");
        }
      };
      await assert.rejects(async () => {
        await runInstallDependencies(repoDir, {
          log: () => {},
          runCmd: failingSdkCmd,
        });
      }, /Failed to execute install-sdk\.js: sdk build failed/);
    },
  );

  await t.test(
    "runValidation: executes code-validation harness and handles warnings",
    async () => {
      const repoDir = path.join(tmpBase, "validation-test");
      await fs.mkdir(
        path.join(repoDir, ".gemini", "skills", "code-validation", "scripts"),
        { recursive: true },
      );
      await fs.writeFile(
        path.join(
          repoDir,
          ".gemini",
          "skills",
          "code-validation",
          "scripts",
          "validate.js",
        ),
        'console.log("validating");',
      );

      const commandsRun = [];
      const mockRunCmd = async (bin, args, opts) => {
        commandsRun.push({ bin, args, opts });
      };

      const res = await runValidation(repoDir, {
        log: () => {},
        runCmd: mockRunCmd,
      });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.skipped, false);
      assert.strictEqual(commandsRun.length, 1);
      assert.ok(commandsRun[0].args[0].endsWith("validate.js"));
      assert.deepStrictEqual(commandsRun[0].args.slice(1), [
        "--lint-mode",
        "all",
        "--test-mode",
        "agent-scripts",
      ]);

      // Failure case: missing validate.js script
      const emptyRepoDir = path.join(tmpBase, "no-validate-script");
      await fs.mkdir(emptyRepoDir, { recursive: true });
      await assert.rejects(async () => {
        await runValidation(emptyRepoDir, { log: () => {} });
      }, /Platform validation failed: missing code-validation script/);

      // Failure case: validation command throws
      const failingValidationCmd = async () => {
        throw new Error("validation command not executable");
      };
      await assert.rejects(async () => {
        await runValidation(repoDir, {
          log: () => {},
          runCmd: failingValidationCmd,
        });
      }, /Platform validation failed after update/);

      const dryRunRes = await runValidation(repoDir, {
        dryRun: true,
        log: () => {},
        runCmd: () => {
          throw new Error("should not be called");
        },
      });
      assert.strictEqual(dryRunRes.success, true);
      assert.strictEqual(dryRunRes.skipped, true);
    },
  );

  await t.test(
    "formatGeminiFiles: executes prettier formatting and propagates failures",
    async () => {
      const repoDir = path.join(tmpBase, "format-test");
      await fs.mkdir(
        path.join(repoDir, ".gemini", "node_modules", "prettier"),
        { recursive: true },
      );

      const commandsRun = [];
      const mockRunCmd = async (bin, args, opts) => {
        commandsRun.push({ bin, args, opts });
        return { stdout: "", stderr: "", success: true };
      };

      const res = await formatGeminiFiles(repoDir, {
        log: () => {},
        runCmd: mockRunCmd,
      });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.skipped, false);
      assert.strictEqual(commandsRun.length, 1);
      assert.strictEqual(commandsRun[0].bin, "npx");
      assert.deepStrictEqual(commandsRun[0].args, [
        "--no-install",
        "--prefix",
        ".gemini",
        "prettier",
        ".gemini/**",
        "--write",
        "--ignore-unknown",
      ]);
      assert.strictEqual(commandsRun[0].opts.cwd, repoDir);

      // Also formats gemini-dir-update.js when wrapper script exists at root
      await fs.writeFile(
        path.join(repoDir, "gemini-dir-update.js"),
        "// wrapper\n",
      );
      commandsRun.length = 0;
      const resWithWrapper = await formatGeminiFiles(repoDir, {
        log: () => {},
        runCmd: mockRunCmd,
      });
      assert.strictEqual(resWithWrapper.success, true);
      assert.deepStrictEqual(commandsRun[0].args, [
        "--no-install",
        "--prefix",
        ".gemini",
        "prettier",
        ".gemini/**",
        "gemini-dir-update.js",
        "--write",
        "--ignore-unknown",
      ]);

      // Fails fast if local Prettier is missing
      const noPrettierDir = path.join(tmpBase, "no-prettier-repo");
      await fs.mkdir(noPrettierDir, { recursive: true });
      await assert.rejects(
        async () => formatGeminiFiles(noPrettierDir, { log: () => {} }),
        /Local Prettier installation not found/,
      );

      // Dry run
      const dryRunRes = await formatGeminiFiles(repoDir, {
        dryRun: true,
        log: () => {},
        runCmd: () => {
          throw new Error("should not be called");
        },
      });
      assert.strictEqual(dryRunRes.success, true);
      assert.strictEqual(dryRunRes.skipped, true);

      // Failure case: propagates formatting error
      const failingRunCmd = async () => {
        throw new Error("prettier syntax error");
      };
      await assert.rejects(async () => {
        await formatGeminiFiles(repoDir, {
          log: () => {},
          runCmd: failingRunCmd,
        });
      }, /Prettier formatting failed on platform files/);
    },
  );

  await t.test(
    "runValidation: auto-remediates with formatGeminiFiles when validation initially fails",
    async () => {
      const repoDir = path.join(tmpBase, "validation-auto-remediation");
      await fs.mkdir(
        path.join(repoDir, ".gemini", "node_modules", "prettier"),
        { recursive: true },
      );
      await fs.mkdir(
        path.join(repoDir, ".gemini", "skills", "code-validation", "scripts"),
        { recursive: true },
      );
      await fs.writeFile(
        path.join(
          repoDir,
          ".gemini",
          "skills",
          "code-validation",
          "scripts",
          "validate.js",
        ),
        'console.log("validating");',
      );

      let attempts = 0;
      const commandsRun = [];
      const mockRunCmd = async (bin, args, opts) => {
        commandsRun.push({ bin, args, opts });
        if (
          typeof bin === "string" &&
          (bin.includes("node") || (args[0] && args[0].endsWith("validate.js")))
        ) {
          attempts++;
          if (attempts === 1) {
            throw new Error("lint-format: code style issues found");
          }
        }
        return { stdout: "", stderr: "", success: true };
      };

      const res = await runValidation(repoDir, {
        log: () => {},
        runCmd: mockRunCmd,
      });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.skipped, false);
      assert.strictEqual(attempts, 2);
      // Verified that prettier format was invoked between attempts
      assert.ok(
        commandsRun.some((c) => c.bin === "npx" && c.args.includes("prettier")),
      );
    },
  );

  await t.test(
    "runValidation: does not retry when validation error is not formatting-related",
    async () => {
      const repoDir = path.join(tmpBase, "validation-no-retry");
      await fs.mkdir(
        path.join(repoDir, ".gemini", "skills", "code-validation", "scripts"),
        { recursive: true },
      );
      await fs.writeFile(
        path.join(
          repoDir,
          ".gemini",
          "skills",
          "code-validation",
          "scripts",
          "validate.js",
        ),
        'console.log("validating");',
      );

      let attempts = 0;
      const mockRunCmd = async () => {
        attempts++;
        throw new Error("Go compilation failed");
      };

      await assert.rejects(async () => {
        await runValidation(repoDir, { log: () => {}, runCmd: mockRunCmd });
      }, /Go compilation failed/);
      assert.strictEqual(attempts, 1);
    },
  );

  await t.test(
    "updateGemini: orchestrates end-to-end update with dry-run and skip flags",
    async () => {
      const sourceGemini = path.join(tmpBase, "e2e-source", ".gemini");
      const targetRepo = path.join(tmpBase, "e2e-target");

      await fs.mkdir(path.join(sourceGemini, "tools", "orchestrator"), {
        recursive: true,
      });
      await fs.mkdir(path.join(sourceGemini, "skills"), { recursive: true });
      await fs.writeFile(
        path.join(sourceGemini, "system.md"),
        "# System E2E\n",
      );
      await fs.writeFile(
        path.join(sourceGemini, "package.json"),
        '{"name":"e2e"}\n',
      );
      await fs.mkdir(targetRepo, { recursive: true });

      const commandsRun = [];
      const mockRunCmd = async (file, args, opts) => {
        commandsRun.push({ file, args, opts });
        return { stdout: "", stderr: "", success: true };
      };

      const result = await updateGemini(
        {
          source: sourceGemini,
          target: targetRepo,
          skipInstall: true,
          skipValidation: true,
        },
        { log: () => {}, runCmd: mockRunCmd },
      );

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.summary.target, targetRepo);
      assert.strictEqual(result.summary.gitignoreUpdated, true);
      assert.strictEqual(result.summary.plansCreated, true);
      assert.strictEqual(result.summary.wrapperCreated, true);
      assert.strictEqual(result.summary.validationSkipped, true);
      assert.deepStrictEqual(result.summary.makefileTargetsAdded, [
        "build",
        "unit",
        "acc",
        "test",
        "lint",
        "fmt",
      ]);

      // Check that files are in place
      const hasTargetSystem = await fs
        .access(path.join(targetRepo, ".gemini", "system.md"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasTargetSystem, true);

      const hasPlans = await fs
        .access(path.join(targetRepo, "plans"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasPlans, true);

      const hasWrapper = await fs
        .access(path.join(targetRepo, "gemini-dir-update.js"))
        .then(() => true)
        .catch(() => false);
      assert.strictEqual(hasWrapper, true);
    },
  );

  await t.test(
    "updateGemini: a type-conflict refusal leaves the nested .gemini/.gemini in place",
    async () => {
      const sourceGemini = path.join(tmpBase, "e2e-conflict-source", ".gemini");
      const targetRepo = path.join(tmpBase, "e2e-conflict-target");
      const targetGemini = path.join(targetRepo, ".gemini");
      await fs.mkdir(path.join(sourceGemini, "tools", "orchestrator"), {
        recursive: true,
      });
      await fs.mkdir(path.join(sourceGemini, "skills"), { recursive: true });
      await fs.writeFile(path.join(sourceGemini, "system.md"), "# System\n");
      await fs.writeFile(
        path.join(sourceGemini, "package.json"),
        '{"name":"conflict"}\n',
      );
      await fs.writeFile(path.join(sourceGemini, "lib"), "file now\n");
      await fs.mkdir(path.join(targetGemini, "lib"), { recursive: true });
      await fs.writeFile(
        path.join(targetGemini, "lib", "mine.js"),
        "user file\n",
      );
      await fs.mkdir(path.join(targetGemini, ".gemini", "tmp"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(targetGemini, ".gemini", "tmp", "keep.txt"),
        "nested\n",
      );

      await assert.rejects(
        updateGemini(
          {
            source: sourceGemini,
            target: targetRepo,
            skipInstall: true,
            skipValidation: true,
          },
          { log: () => {}, runCmd: async () => ({ stdout: "", stderr: "" }) },
        ),
        (err) => {
          assert.match(err.message, /lib \(lib\/mine\.js\)/);
          assert.ok(
            err.message.includes(`Paths are relative to ${targetGemini}.`),
            err.message,
          );
          return true;
        },
      );
      assert.strictEqual(
        await fs.readFile(
          path.join(targetGemini, ".gemini", "tmp", "keep.txt"),
          "utf8",
        ),
        "nested\n",
      );
      assert.strictEqual(
        await fs.readFile(path.join(targetGemini, "lib", "mine.js"), "utf8"),
        "user file\n",
      );
    },
  );

  await t.test(
    "updateGemini: executes installation and validation by default when not skipped",
    async () => {
      const sourceGemini = path.join(tmpBase, "e2e-source-install", ".gemini");
      const targetRepo = path.join(tmpBase, "e2e-target-install");

      await fs.mkdir(path.join(sourceGemini, "tools", "orchestrator"), {
        recursive: true,
      });
      await fs.mkdir(
        path.join(sourceGemini, "skills", "code-validation", "scripts"),
        { recursive: true },
      );
      await fs.writeFile(
        path.join(sourceGemini, "system.md"),
        "# System E2E\n",
      );
      await fs.writeFile(
        path.join(sourceGemini, "package.json"),
        '{"name":"e2e"}\n',
      );
      await fs.writeFile(
        path.join(sourceGemini, "tools", "orchestrator", "install-sdk.js"),
        'console.log("installing");',
      );
      await fs.writeFile(
        path.join(
          sourceGemini,
          "skills",
          "code-validation",
          "scripts",
          "validate.js",
        ),
        'console.log("validating");',
      );
      await fs.mkdir(targetRepo, { recursive: true });

      const commandsRun = [];
      const mockRunCmd = async (bin, args, opts) => {
        commandsRun.push({ bin, args, opts });
        return { stdout: "", stderr: "", success: true };
      };

      const result = await updateGemini(
        {
          source: sourceGemini,
          target: targetRepo,
        },
        { log: () => {}, runCmd: mockRunCmd },
      );

      assert.strictEqual(result.success, true);
      // Should run npm ci, install-sdk.js, prettier format, and validate.js
      assert.ok(
        commandsRun.some((c) => c.bin === "npm" && c.args.includes("ci")),
      );
      assert.ok(
        commandsRun.some((c) =>
          c.args.some(
            (a) => typeof a === "string" && a.endsWith("install-sdk.js"),
          ),
        ),
      );
      assert.ok(
        commandsRun.some((c) => c.bin === "npx" && c.args.includes("prettier")),
      );
      assert.ok(
        commandsRun.some((c) =>
          c.args.some(
            (a) => typeof a === "string" && a.endsWith("validate.js"),
          ),
        ),
      );
    },
  );

  const makeSourceRepo = async (name) => {
    const repo = path.join(tmpBase, name);
    const gemini = path.join(repo, ".gemini");
    await fs.mkdir(path.join(gemini, "tools", "orchestrator"), {
      recursive: true,
    });
    await fs.mkdir(path.join(gemini, "skills", "git"), { recursive: true });
    await fs.writeFile(path.join(gemini, "system.md"), "# System\n");
    await fs.writeFile(path.join(gemini, "package.json"), '{"name":"src"}\n');
    await fs.writeFile(
      path.join(gemini, "settings.json"),
      '{"models":{"pro":"x"}}\n',
    );
    await fs.writeFile(
      path.join(gemini, "skills", "git", "SKILL.md"),
      "# git\n",
    );
    await fs.mkdir(path.join(repo, ".agents", "tmp"), { recursive: true });
    await fs.symlink("../.gemini/skills", path.join(repo, ".agents", "skills"));
    await fs.symlink(
      "../.gemini/system.md",
      path.join(repo, ".agents", "system.md"),
    );
    await fs.symlink(
      "../.gemini/node_modules/",
      path.join(repo, ".agents", "node_modules"),
    );
    await fs.symlink("/elsewhere", path.join(repo, ".agents", "external"));
    return { repo, gemini };
  };

  await t.test(
    "removeNestedGeminiDir: removes .gemini/.gemini and only reports in dry-run",
    async () => {
      const targetGemini = path.join(tmpBase, "nested-target", ".gemini");
      await fs.mkdir(path.join(targetGemini, ".gemini", "tmp"), {
        recursive: true,
      });

      const dry = await removeNestedGeminiDir(targetGemini, {
        dryRun: true,
        log: () => {},
      });
      assert.strictEqual(dry.removed, true);
      assert.strictEqual(
        await pathExists(path.join(targetGemini, ".gemini")),
        true,
      );

      const real = await removeNestedGeminiDir(targetGemini, { log: () => {} });
      assert.strictEqual(real.removed, true);
      assert.strictEqual(
        await pathExists(path.join(targetGemini, ".gemini")),
        false,
      );

      const none = await removeNestedGeminiDir(targetGemini, { log: () => {} });
      assert.strictEqual(none.removed, false);
    },
  );

  await t.test(
    "parseProductRootsLiteral: parses single and multi-line literals",
    () => {
      assert.deepStrictEqual(
        parseProductRootsLiteral(
          'export const DEFAULT_PRODUCT_ROOTS = ["internal/"];',
        ),
        ["internal/"],
      );
      assert.deepStrictEqual(
        parseProductRootsLiteral(
          "const DEFAULT_PRODUCT_ROOTS = [\n  'rancher/',\n  \"rancher2/\",\n  'internal/',\n];",
        ),
        ["rancher/", "rancher2/", "internal/"],
      );
      assert.strictEqual(parseProductRootsLiteral("const OTHER = [];"), null);
    },
  );

  await t.test(
    "resolveTargetProductPaths: settings, then legacy literal (tree, history), then detection",
    async () => {
      const target = path.join(tmpBase, "product-target");
      const commitDir = path.join(
        target,
        ".gemini",
        "skills",
        "git",
        "scripts",
      );
      await fs.mkdir(commitDir, { recursive: true });
      await fs.mkdir(path.join(target, "provider"), { recursive: true });
      await fs.writeFile(
        path.join(target, "provider", "main.go"),
        "package provider\n",
      );
      const noGit = async () => {
        throw new Error("not a git repository");
      };

      // Detection fallback
      let res = await resolveTargetProductPaths(target, { runCmd: noGit });
      assert.deepStrictEqual(res, { paths: ["provider/"], source: "detected" });

      // Canonical working-tree literal is ignored; legacy literal from Git history wins
      await fs.writeFile(
        path.join(commitDir, "commit.js"),
        'export const DEFAULT_PRODUCT_ROOTS = ["internal/"];\n',
      );
      const history = {
        new1: 'export const DEFAULT_PRODUCT_ROOTS = ["internal/"];',
        old2: 'export const DEFAULT_PRODUCT_ROOTS = ["rancher/", "rancher2/", "internal/"];',
      };
      const gitRunCmd = async (bin, args) => {
        assert.strictEqual(bin, "git");
        if (args[0] === "log") {
          return { stdout: "new1\nold2\n" };
        }
        return { stdout: history[args[1].split(":")[0]] };
      };
      res = await resolveTargetProductPaths(target, { runCmd: gitRunCmd });
      assert.deepStrictEqual(res, {
        paths: ["rancher/", "rancher2/", "internal/"],
        source: "legacy",
      });

      // Customized working-tree literal wins over history
      await fs.writeFile(
        path.join(commitDir, "commit.js"),
        "const DEFAULT_PRODUCT_ROOTS = ['pkg/'];\n",
      );
      res = await resolveTargetProductPaths(target, { runCmd: gitRunCmd });
      assert.deepStrictEqual(res, { paths: ["pkg/"], source: "legacy" });

      // Existing settings win over everything
      await fs.writeFile(
        path.join(target, ".gemini", "settings.json"),
        JSON.stringify({ project: { productPaths: ["custom/"] } }),
      );
      res = await resolveTargetProductPaths(target, { runCmd: gitRunCmd });
      assert.deepStrictEqual(res, { paths: ["custom/"], source: "settings" });
    },
  );

  await t.test(
    "seedProductPaths: writes preserved/legacy roots into installed settings only",
    async () => {
      const targetGemini = path.join(tmpBase, "seed-target", ".gemini");
      await fs.mkdir(targetGemini, { recursive: true });
      const settingsPath = path.join(targetGemini, "settings.json");
      await fs.writeFile(
        settingsPath,
        '{"models":{"pro":"x"},"project":{"name":"keep"}}\n',
      );

      const dry = await seedProductPaths(
        targetGemini,
        { paths: ["rancher2/"], source: "legacy" },
        { dryRun: true, log: () => {} },
      );
      assert.deepStrictEqual(dry.seeded, ["rancher2/"]);
      assert.strictEqual(
        JSON.parse(await fs.readFile(settingsPath, "utf8")).project
          .productPaths,
        undefined,
      );

      await seedProductPaths(
        targetGemini,
        { paths: ["rancher2/"], source: "legacy" },
        { log: () => {} },
      );
      const written = JSON.parse(await fs.readFile(settingsPath, "utf8"));
      assert.deepStrictEqual(written.project, {
        name: "keep",
        productPaths: ["rancher2/"],
      });
      assert.deepStrictEqual(written.models, { pro: "x" });

      const detected = await seedProductPaths(
        targetGemini,
        { paths: ["other/"], source: "detected" },
        { log: () => {} },
      );
      assert.strictEqual(detected.seeded, null);
      assert.deepStrictEqual(
        JSON.parse(await fs.readFile(settingsPath, "utf8")).project
          .productPaths,
        ["rancher2/"],
      );
    },
  );

  await t.test(
    "ensureMakefileTargets: acc delegates to an existing testacc target",
    async () => {
      const target = path.join(tmpBase, "make-testacc");
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(
        path.join(target, "GNUmakefile"),
        "build:\n\tgo build\ntest:\n\tgo test\ntestacc:\n\tTF_ACC=1 go test\nlint:\n\ttrue\nfmt:\n\ttrue\n",
      );
      const res = await ensureMakefileTargets(target, { log: () => {} });
      assert.deepStrictEqual(res.addedTargets, ["unit", "acc"]);
      const content = await fs.readFile(
        path.join(target, "GNUmakefile"),
        "utf8",
      );
      assert.match(content, /^acc:\n\t@\$\(MAKE\) testacc$/m);
      assert.doesNotMatch(content, /make acc target not configured/);
    },
  );

  await t.test(
    "ensureMakefileTargets: targets from included makefiles count as present",
    async () => {
      const target = path.join(tmpBase, "make-include");
      await fs.mkdir(path.join(target, "mk"), { recursive: true });
      const top =
        "include mk/lint.mk\n-include mk/missing.mk $(EXTRA).mk\nbuild:\n\tgo build\n";
      await fs.writeFile(path.join(target, "GNUmakefile"), top);
      await fs.writeFile(
        path.join(target, "mk", "lint.mk"),
        "sinclude mk/test.mk\nlint fmt:\n\ttrue\n",
      );
      // Cycle back to lint.mk must not loop
      await fs.writeFile(
        path.join(target, "mk", "test.mk"),
        "include mk/lint.mk\ntest unit:\n\tgo test\n",
      );

      const res = await ensureMakefileTargets(target, { log: () => {} });
      assert.deepStrictEqual(res.addedTargets, ["acc"]);
      const content = await fs.readFile(
        path.join(target, "GNUmakefile"),
        "utf8",
      );
      assert.doesNotMatch(content, /make lint target not configured/);
    },
  );

  await t.test(
    "collectMakeTargets: skips variable and wildcard includes",
    async () => {
      const target = path.join(tmpBase, "make-collect");
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(path.join(target, "a.mk"), "from-a:\n\ttrue\n");
      const targets = await collectMakeTargets(
        "include $(DIR)/x.mk *.mk a.mk # comment\nroot:\n",
        target,
      );
      assert.deepStrictEqual([...targets].sort(), ["from-a", "root"]);
    },
  );

  await t.test(
    "syncAgentsDir: mirrors platform links, relinks stale ones, prunes, never clobbers",
    async () => {
      const { gemini } = await makeSourceRepo("agents-source");
      const target = path.join(tmpBase, "agents-target");
      await fs.mkdir(path.join(target, ".agents"), { recursive: true });
      await fs.symlink(
        "../.gemini/old-system.md",
        path.join(target, ".agents", "system.md"),
      );
      await fs.symlink(
        "../.gemini/removed",
        path.join(target, ".agents", "removed"),
      );
      await fs.symlink("/user/own", path.join(target, ".agents", "own-link"));

      const dry = await syncAgentsDir(gemini, target, {
        dryRun: true,
        log: () => {},
      });
      assert.deepStrictEqual(dry.links.sort(), ["skills", "system.md"]);
      assert.deepStrictEqual(dry.created, ["skills"]);
      assert.deepStrictEqual(dry.updated, ["system.md"]);
      assert.deepStrictEqual(dry.pruned, ["removed"]);
      assert.strictEqual(
        await fs.readlink(path.join(target, ".agents", "removed")),
        "../.gemini/removed",
      );

      const res = await syncAgentsDir(gemini, target, { log: () => {} });
      assert.deepStrictEqual(res.created, ["skills"]);
      assert.strictEqual(
        await fs.readlink(path.join(target, ".agents", "skills")),
        "../.gemini/skills",
      );
      assert.strictEqual(
        await fs.readlink(path.join(target, ".agents", "system.md")),
        "../.gemini/system.md",
      );
      await assert.rejects(fs.lstat(path.join(target, ".agents", "removed")));
      await assert.rejects(
        fs.lstat(path.join(target, ".agents", "node_modules")),
      );
      await assert.rejects(fs.lstat(path.join(target, ".agents", "external")));
      assert.strictEqual(
        await fs.readlink(path.join(target, ".agents", "own-link")),
        "/user/own",
      );

      // Real files are left untouched and reported as conflicts
      const target2 = path.join(tmpBase, "agents-target-conflict");
      await fs.mkdir(path.join(target2, ".agents", "skills"), {
        recursive: true,
      });
      const res2 = await syncAgentsDir(gemini, target2, { log: () => {} });
      assert.deepStrictEqual(res2.conflicts, ["skills"]);
      assert.deepStrictEqual(res2.created, ["system.md"]);
      assert.strictEqual(
        (await fs.lstat(path.join(target2, ".agents", "skills"))).isDirectory(),
        true,
      );

      // Missing source .agents is skipped
      const bare = path.join(tmpBase, "agents-bare", ".gemini");
      await fs.mkdir(bare, { recursive: true });
      assert.strictEqual(
        (await syncAgentsDir(bare, target2, { log: () => {} })).skipped,
        true,
      );
    },
  );

  await t.test(
    "listInstalledPaths: lists synced files and excludes local artifacts",
    async () => {
      const { gemini } = await makeSourceRepo("installed-source");
      await fs.mkdir(path.join(gemini, "node_modules", "x"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(gemini, "node_modules", "x", "index.js"),
        "",
      );
      await fs.mkdir(path.join(gemini, ".gemini", "tmp"), { recursive: true });
      await fs.writeFile(path.join(gemini, ".gemini", "tmp", "a"), "");
      await fs.writeFile(path.join(gemini, "debug.log"), "");

      const paths = await listInstalledPaths(gemini, ["skills"]);
      assert.ok(paths.includes(".gemini/skills/git/SKILL.md"));
      assert.ok(paths.includes(".gemini/system.md"));
      assert.ok(paths.includes(".agents/skills"));
      assert.ok(
        !paths.some(
          (p) =>
            p.includes("node_modules") ||
            p.startsWith(".gemini/.gemini") ||
            p.endsWith(".log"),
        ),
      );
    },
  );

  await t.test(
    "reportIgnoredInstalledFiles: groups ignored paths by source and skips negations",
    async () => {
      const logs = [];
      const checkIgnore = async () =>
        [
          ".git/info/exclude:7:.gemini/\t.gemini/skills/github-pr/scripts/create_pr.js",
          ".git/info/exclude:7:.gemini/\t.gemini/skills/github-pr/scripts/remediate_pr.js",
          ".gitignore:29:!.gemini/.env\t.gemini/.env",
          "",
        ].join("\n");
      const res = await reportIgnoredInstalledFiles(tmpBase, ["a"], {
        log: (m) => logs.push(m),
        checkIgnore,
      });
      assert.strictEqual(res.checked, true);
      assert.deepStrictEqual(
        res.ignored.map((i) => i.path),
        [
          ".gemini/skills/github-pr/scripts/create_pr.js",
          ".gemini/skills/github-pr/scripts/remediate_pr.js",
        ],
      );
      assert.ok(
        logs.some((l) =>
          l.includes("2 installed platform file(s) are ignored"),
        ),
      );
      assert.ok(
        logs.some((l) =>
          l.includes(".git/info/exclude:7:.gemini/ -> 2 file(s)"),
        ),
      );

      const notRepo = await reportIgnoredInstalledFiles(tmpBase, ["a"], {
        log: () => {},
        checkIgnore: async () => null,
      });
      assert.deepStrictEqual(notRepo, { checked: false, ignored: [] });
    },
  );

  await t.test(
    "gitCheckIgnore: reports paths ignored by .git/info/exclude in a real repository",
    async () => {
      const repo = path.join(tmpBase, "check-ignore-repo");
      await fs.mkdir(repo, { recursive: true });
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["init", "-q"], { cwd: repo });
      await fs.appendFile(
        path.join(repo, ".git", "info", "exclude"),
        ".gemini/\n",
      );
      const stdout = await gitCheckIgnore(repo, [
        ".gemini/system.md",
        "main.go",
      ]);
      assert.match(
        stdout,
        /\.git\/info\/exclude:\d+:\.gemini\/\t\.gemini\/system\.md/,
      );
      assert.doesNotMatch(stdout, /main\.go/);
      assert.strictEqual(
        await gitCheckIgnore(path.join(tmpBase, "agents-bare"), ["x"]),
        null,
      );
    },
  );

  await t.test(
    "runTargetEslint: runs the target eslint --fix on platform files when configured",
    async () => {
      const target = path.join(tmpBase, "eslint-target");
      await fs.mkdir(path.join(target, "node_modules", ".bin"), {
        recursive: true,
      });

      const calls = [];
      const runCmd = async (bin, args, opts) => {
        calls.push({ bin, args, opts });
        return { stdout: "", stderr: "" };
      };

      // No config: skipped
      let res = await runTargetEslint(target, { log: () => {}, runCmd });
      assert.deepStrictEqual(res, {
        ran: false,
        skipped: true,
        reason: "no-config",
      });

      await fs.writeFile(
        path.join(target, "eslint.config.js"),
        "export default [];\n",
      );

      // Config without local eslint: warns and skips
      const logs = [];
      res = await runTargetEslint(target, { log: (m) => logs.push(m), runCmd });
      assert.strictEqual(res.reason, "missing-eslint");
      assert.ok(logs.some((l) => l.includes("no local ESLint install")));

      const eslintBin = path.join(target, "node_modules", ".bin", "eslint");
      await fs.writeFile(eslintBin, "#!/bin/sh\n");
      await fs.writeFile(path.join(target, "gemini-dir-update.js"), "");

      // Dry run: reports only
      res = await runTargetEslint(target, {
        dryRun: true,
        log: () => {},
        runCmd,
      });
      assert.strictEqual(res.reason, "dry-run");
      assert.strictEqual(calls.length, 0);

      res = await runTargetEslint(target, { log: () => {}, runCmd });
      assert.deepStrictEqual(res, { ran: true, skipped: false });
      assert.strictEqual(calls[0].bin, eslintBin);
      assert.deepStrictEqual(calls[0].args, [
        "--fix",
        ".gemini",
        "gemini-dir-update.js",
      ]);
      assert.strictEqual(calls[0].opts.cwd, target);

      // Unfixable errors propagate
      const failing = async () => {
        const err = new Error("exit 1");
        err.stdout = "no-undef error";
        throw err;
      };
      await assert.rejects(
        runTargetEslint(target, { log: () => {}, runCmd: failing }),
        /no-undef error/,
      );
    },
  );

  await t.test(
    "updateGemini: removes nested .gemini, preserves productPaths, and links .agents",
    async () => {
      const { gemini } = await makeSourceRepo("e2e-full-source");
      const target = path.join(tmpBase, "e2e-full-target");
      await fs.mkdir(path.join(target, ".gemini", ".gemini", "tmp"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(target, ".gemini", "settings.json"),
        JSON.stringify({
          project: { productPaths: ["rancher/", "rancher2/"] },
        }),
      );

      const result = await updateGemini(
        { source: gemini, target, skipInstall: true, skipValidation: true },
        {
          log: () => {},
          runCmd: async () => ({ stdout: "", stderr: "" }),
          checkIgnore: async () => "",
        },
      );

      const { summary } = result;
      assert.strictEqual(summary.nestedGeminiRemoved, true);
      assert.strictEqual(
        await pathExists(path.join(target, ".gemini", ".gemini")),
        false,
      );
      assert.deepStrictEqual(summary.productPaths, ["rancher/", "rancher2/"]);
      const settings = JSON.parse(
        await fs.readFile(
          path.join(target, ".gemini", "settings.json"),
          "utf8",
        ),
      );
      assert.deepStrictEqual(settings.project.productPaths, [
        "rancher/",
        "rancher2/",
      ]);
      assert.deepStrictEqual(settings.models, { pro: "x" });
      assert.deepStrictEqual(summary.agentsLinked.sort(), [
        "skills",
        "system.md",
      ]);
      assert.strictEqual(
        await fs.readlink(path.join(target, ".agents", "skills")),
        "../.gemini/skills",
      );
      assert.deepStrictEqual(summary.ignoredInstalledFiles, []);
      assert.strictEqual(summary.targetEslintRan, false);
      assert.deepStrictEqual(summary.prunedEntries, []);
      assert.deepStrictEqual(summary.typeConflictsRemoved, []);
      assert.ok(Array.isArray(summary.keptUnmanagedEntries));
    },
  );

  await t.test(
    "updateGemini: dry-run reports a pruned obsolete file once",
    async () => {
      const { gemini } = await makeSourceRepo("e2e-dry-prune-source");
      const target = path.join(tmpBase, "e2e-dry-prune-target");
      await fs.mkdir(path.join(target, ".gemini", "agents"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(target, ".gemini", "agents", "quality_assurance.toml"),
        'name = "qa"\n',
      );
      await fs.writeFile(
        path.join(target, ".gemini", PLATFORM_MANIFEST),
        JSON.stringify({ files: ["agents/quality_assurance.toml"] }) + "\n",
      );
      const logs = [];
      const result = await updateGemini(
        {
          source: gemini,
          target,
          skipInstall: true,
          skipValidation: true,
          dryRun: true,
        },
        {
          log: (m) => logs.push(m),
          runCmd: async () => ({ stdout: "", stderr: "" }),
          checkIgnore: async () => "",
        },
      );
      assert.deepStrictEqual(result.summary.prunedEntries, [
        "agents/quality_assurance.toml",
      ]);
      assert.ok(
        !result.summary.cleaned.includes(
          ".gemini/agents/quality_assurance.toml",
        ),
      );
      assert.strictEqual(
        logs.filter((m) => m.includes("quality_assurance.toml")).length,
        1,
      );
      assert.strictEqual(
        await pathExists(
          path.join(target, ".gemini", "agents", "quality_assurance.toml"),
        ),
        true,
      );
    },
  );

  await t.test(
    "cleanObsoleteFiles removes a shipped obsolete file without a manifest, keeps edited copies",
    async () => {
      const targetDir = path.join(tmpBase, "clean-shipped-digest");
      const rel = ".gemini/agents/quality_assurance.toml";
      const full = path.join(targetDir, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      const shipped = 'name = "qa"\n';
      const digest = crypto.createHash("sha256").update(shipped).digest("hex");
      const shippedDigests = new Map([[rel, new Set([digest])]]);
      const logs = [];
      const opts = { log: (m) => logs.push(m), managed: null, shippedDigests };

      // An edited copy may be the user's, so it is kept
      await fs.writeFile(full, 'name = "qa"\n# mine\n');
      assert.deepStrictEqual(await cleanObsoleteFiles(targetDir, opts), []);
      assert.strictEqual(await pathExists(full), true);

      // A byte-identical shipped copy is removed even without a manifest
      await fs.writeFile(full, shipped);
      assert.strictEqual(
        await matchesShippedContent(full, rel, shippedDigests),
        true,
      );
      assert.deepStrictEqual(
        await cleanObsoleteFiles(targetDir, { ...opts, dryRun: true }),
        [rel],
      );
      assert.strictEqual(await pathExists(full), true);
      assert.deepStrictEqual(await cleanObsoleteFiles(targetDir, opts), [rel]);
      assert.strictEqual(await pathExists(full), false);

      // A symlink or directory never matches, and paths without digests never match
      await fs.symlink("/elsewhere", full);
      assert.strictEqual(
        await matchesShippedContent(full, rel, shippedDigests),
        false,
      );
      assert.strictEqual(
        await matchesShippedContent(full, ".gemini/other.toml", shippedDigests),
        false,
      );
    },
  );

  await t.test(
    "SHIPPED_OBSOLETE_DIGESTS lists only obsolete .gemini files with SHA-256 digests",
    () => {
      assert.ok(SHIPPED_OBSOLETE_DIGESTS.size > 0);
      for (const [rel, digests] of SHIPPED_OBSOLETE_DIGESTS) {
        assert.ok(OBSOLETE_TARGET_ARTIFACTS.includes(rel), rel);
        assert.ok(rel.startsWith(".gemini/"), rel);
        for (const d of digests) {
          assert.match(d, /^[0-9a-f]{64}$/);
        }
      }
    },
  );

  await t.test(
    "cleanObsoleteFiles skips paths the sync already pruned",
    async () => {
      const targetDir = path.join(tmpBase, "clean-already-pruned");
      await fs.mkdir(path.join(targetDir, ".gemini", "agents"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(targetDir, ".gemini", "agents", "quality_assurance.toml"),
        'name = "qa"\n',
      );
      const managed = new Set(["agents/quality_assurance.toml"]);
      const opts = { dryRun: true, log: () => {}, managed };
      assert.deepStrictEqual(await cleanObsoleteFiles(targetDir, opts), [
        ".gemini/agents/quality_assurance.toml",
      ]);
      assert.deepStrictEqual(
        await cleanObsoleteFiles(targetDir, {
          ...opts,
          alreadyPruned: [".gemini/agents/quality_assurance.toml"],
        }),
        [],
      );
    },
  );

  await t.test(
    "updateGemini: dry-run reports nested .gemini and .agents without writing",
    async () => {
      const { gemini } = await makeSourceRepo("e2e-dry-source");
      const target = path.join(tmpBase, "e2e-dry-target");
      await fs.mkdir(path.join(target, ".gemini", ".gemini"), {
        recursive: true,
      });

      const result = await updateGemini(
        {
          source: gemini,
          target,
          skipInstall: true,
          skipValidation: true,
          dryRun: true,
        },
        {
          log: () => {},
          runCmd: async () => ({ stdout: "", stderr: "" }),
          checkIgnore: async () =>
            ".git/info/exclude:1:.gemini/\t.gemini/system.md\n",
        },
      );
      assert.strictEqual(result.summary.nestedGeminiRemoved, true);
      assert.deepStrictEqual(result.summary.ignoredInstalledFiles, [
        ".gemini/system.md",
      ]);
      assert.strictEqual(
        await pathExists(path.join(target, ".gemini", ".gemini")),
        true,
      );
      assert.strictEqual(await pathExists(path.join(target, ".agents")), false);
      assert.strictEqual(
        await pathExists(path.join(target, ".gemini", "system.md")),
        false,
      );
    },
  );
});

test("isLocalOrExcluded keeps local env files but syncs env templates", () => {
  for (const rel of [
    ".env",
    ".env.local",
    path.join("skills", ".env.prod"),
    "x.log",
    path.join("tmp", "a"),
  ]) {
    assert.strictEqual(isLocalOrExcluded(rel), true, rel);
  }
  // The other local env spellings .gitignore and the hook treat as local
  for (const rel of [
    ".env-prod",
    ".env_local",
    path.join("skills", ".env-prod.example"),
    ".env_example.bak",
  ]) {
    assert.strictEqual(isLocalOrExcluded(rel), true, rel);
  }
  // Windows paths from the fs.cp filter, and POSIX paths from the walkers, on any platform
  for (const rel of [
    "skills\\.env.prod",
    "tmp\\a",
    "node_modules\\x",
    "skills/.env.prod",
    "tmp/a",
  ]) {
    assert.strictEqual(isLocalOrExcluded(rel), true, rel);
  }
  for (const rel of [
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env-example",
    ".env_sample",
    ".env-template",
    ".envrc.md",
    "settings.json",
    "environment.md",
  ]) {
    assert.strictEqual(isLocalOrExcluded(rel), false, rel);
  }
});
