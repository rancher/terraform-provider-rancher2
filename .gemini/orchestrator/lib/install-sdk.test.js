import assert from "node:assert";
import path from "node:path";
import test from "node:test";
import { resolveSdkPaths } from "../install-sdk.js";

const geminiDir = path.join(path.sep, "host", "repo", ".gemini");

test("install-sdk - resolveSdkPaths", async (t) => {
  await t.test(
    "installs only into .gemini/node_modules when the host has no package.json",
    async () => {
      const accessed = [];
      const fsModule = {
        access: async (p) => {
          accessed.push(p);
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const res = await resolveSdkPaths(geminiDir, fsModule);
      assert.deepStrictEqual(res.destNodeModulesList, [
        path.join(geminiDir, "node_modules"),
      ]);
      assert.deepStrictEqual(accessed, [
        path.join(path.sep, "host", "repo", "package.json"),
      ]);
    },
  );

  await t.test(
    "also installs into the host node_modules when the host is a Node project",
    async () => {
      const res = await resolveSdkPaths(geminiDir, { access: async () => {} });
      assert.deepStrictEqual(res.destNodeModulesList, [
        path.join(geminiDir, "node_modules"),
        path.join(path.sep, "host", "repo", "node_modules"),
      ]);
    },
  );

  await t.test(
    "builds in the gitignored .gemini/tmp directory independent of cwd",
    async () => {
      const res = await resolveSdkPaths(geminiDir, { access: async () => {} });
      assert.strictEqual(
        res.tmpDir,
        path.join(geminiDir, "tmp", ".tmp-gemini-sdk"),
      );
    },
  );
});
