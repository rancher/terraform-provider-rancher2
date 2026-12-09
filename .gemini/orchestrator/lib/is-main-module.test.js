import assert from "node:assert";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { isMainModule } from "./is-main-module.js";

test("isMainModule", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "is-main-module-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const real = path.join(tmp, "real");
  await fs.mkdir(real);
  const script = path.join(real, "orchestrator.js");
  await fs.writeFile(script, "");
  const other = path.join(tmp, "other", "orchestrator.js");
  await fs.mkdir(path.dirname(other));
  await fs.writeFile(other, "");
  await fs.symlink(real, path.join(tmp, "link"));
  const metaUrl = pathToFileURL(script).href;

  await t.test(
    "matches the same file, a symlinked path, and a path without .js",
    () => {
      assert.strictEqual(isMainModule(metaUrl, script), true);
      assert.strictEqual(
        isMainModule(metaUrl, path.join(tmp, "link", "orchestrator.js")),
        true,
      );
      assert.strictEqual(
        isMainModule(metaUrl, path.join(real, "orchestrator")),
        true,
      );
    },
  );

  await t.test(
    "rejects a different file with the same basename, a directory, and no argv",
    () => {
      assert.strictEqual(isMainModule(metaUrl, other), false);
      assert.strictEqual(isMainModule(metaUrl, `${real}/`), false);
      assert.strictEqual(isMainModule(metaUrl, ""), false);
      assert.strictEqual(isMainModule(metaUrl, undefined), false);
    },
  );
});
