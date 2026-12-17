import assert from "node:assert";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { chunkPaths } from "../scripts/chunk-paths.js";
import {
  findAIExcludedPaths,
  isExcludedByAIExclude,
  isOutsideRoot,
} from "../scripts/path-policy.js";

const execFileAsync = promisify(execFile);

test("git skill - path-policy", async (t) => {
  const repo = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "git-path-policy-")),
  );
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  await execFileAsync("git", ["init", "-q", repo]);
  await fs.mkdir(path.join(repo, "secrets"), { recursive: true });
  await fs.mkdir(path.join(repo, "..cache"), { recursive: true });
  await fs.writeFile(path.join(repo, "secrets", "key.pem"), "k\n");
  await fs.writeFile(path.join(repo, "notes.env"), "x\n");
  await fs.writeFile(path.join(repo, "ok.txt"), "ok\n");
  await fs.writeFile(path.join(repo, "..cache", "file"), "c\n");

  await t.test("returns nothing when .aiexclude is absent", async () => {
    assert.deepStrictEqual(
      await findAIExcludedPaths([path.join(repo, "notes.env")], repo),
      [],
    );
  });

  await t.test(
    "rejects paths outside the repository even when .aiexclude is absent",
    async () => {
      await assert.rejects(
        findAIExcludedPaths(
          ["ok.txt", path.join(repo, "..", "elsewhere")],
          repo,
        ),
        /outside the repository root/,
      );
      await assert.rejects(
        isExcludedByAIExclude(path.join(repo, "..", "elsewhere"), repo),
        /outside the repository root/,
      );
    },
  );

  await t.test(
    "blocks excluded files and directories that contain them in one batch",
    async () => {
      await fs.writeFile(path.join(repo, ".aiexclude"), "*.env\nsecrets/\n");
      const input = [
        "ok.txt",
        "notes.env",
        "secrets/key.pem",
        "secrets",
        "..cache/file",
        ".",
      ];
      const blocked = await findAIExcludedPaths(input, repo);
      assert.deepStrictEqual(blocked, [
        "notes.env",
        "secrets/key.pem",
        "secrets",
        ".",
      ]);
      assert.strictEqual(
        await isExcludedByAIExclude(path.join(repo, "ok.txt"), repo),
        false,
      );
      assert.strictEqual(
        await isExcludedByAIExclude(path.join(repo, "notes.env"), repo),
        true,
      );
    },
  );

  await t.test("rejects paths outside the repository", async () => {
    await assert.rejects(
      findAIExcludedPaths([path.join(repo, "..", "elsewhere")], repo),
      /outside the repository root/,
    );
  });

  await t.test(
    "accepts repository paths spelled through a symlinked directory",
    async (st) => {
      const alias = `${repo}-alias`;
      await fs.symlink(repo, alias);
      st.after(() => fs.rm(alias, { force: true }));
      const viaAlias = path.join(alias, "notes.env");
      assert.deepStrictEqual(
        await findAIExcludedPaths([viaAlias, path.join(alias, "ok.txt")], repo),
        [viaAlias],
      );
      assert.deepStrictEqual(
        await findAIExcludedPaths([path.join(repo, "notes.env")], alias),
        [path.join(repo, "notes.env")],
      );
      // Directories that do not exist yet are kept as written after the nearest existing ancestor.
      assert.deepStrictEqual(
        await findAIExcludedPaths(
          [path.join(alias, "new", "dir", "x.txt")],
          repo,
        ),
        [],
      );
      await assert.rejects(
        findAIExcludedPaths([path.join(alias, "..", "elsewhere")], repo),
        /outside the repository root/,
      );
    },
  );

  await t.test("isOutsideRoot accepts names that only start with ..", () => {
    assert.strictEqual(isOutsideRoot("..cache/file"), false);
    assert.strictEqual(isOutsideRoot(".."), true);
    assert.strictEqual(isOutsideRoot(`..${path.sep}x`), true);
    assert.strictEqual(isOutsideRoot("/abs"), true);
  });

  await t.test("chunkPaths bounds chunks by count and bytes", () => {
    const paths = Array.from({ length: 250 }, (_, i) => `f${i}`);
    assert.deepStrictEqual(
      chunkPaths(paths).map((c) => c.length),
      [100, 100, 50],
    );
    const big = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
    assert.deepStrictEqual(
      chunkPaths(big, { maxBytes: 100 }).map((c) => c.length),
      [2, 1],
    );
  });
});
