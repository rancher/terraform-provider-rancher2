import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  packageSkill,
  parsePackageArgs,
  zipDirectory,
} from "./package-skill.js";

/**
 * Reads the central directory records of a ZIP buffer produced by zipDirectory.
 * @param {Buffer} buf
 * @returns {Array<{name: string, madeBy: number, mode: number}>}
 */
function readCentralEntries(buf) {
  const entries = [];
  for (let i = 0; i <= buf.length - 46; i++) {
    if (buf.readUInt32LE(i) !== 0x02014b50) {
      continue;
    }
    const nameLen = buf.readUInt16LE(i + 28);
    entries.push({
      name: buf.toString("utf8", i + 46, i + 46 + nameLen),
      madeBy: buf.readUInt16LE(i + 4),
      mode: buf.readUInt32LE(i + 38) >>> 16,
    });
    i += 45 + nameLen;
  }
  return entries;
}

test("package-skill unit tests", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-test-"));

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test("zipDirectory creates a valid zip buffer", async () => {
    const testDir = path.join(tmpDir, "test-skill");
    fs.mkdirSync(path.join(testDir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(testDir, "SKILL.md"),
      "---\nname: test\ndescription: Test skill\n---\n# Test\n",
    );
    fs.writeFileSync(
      path.join(testDir, "scripts", "test.js"),
      'console.log("hello");\n',
    );

    const zipBuf = await zipDirectory(testDir);
    assert.ok(zipBuf.length > 0);
    // Standard ZIP magic signature 0x04034b50 (PK\x03\x04)
    assert.strictEqual(zipBuf.readUInt32LE(0), 0x04034b50);
  });

  await t.test(
    "zipDirectory orders entries by code unit and records Unix modes",
    async () => {
      // localeCompare would put 'alpha.md' before 'Zeta.md'; code unit order puts uppercase first.
      const dir = path.join(tmpDir, "mode-skill");
      fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
      fs.writeFileSync(path.join(dir, "alpha.md"), "a\n");
      fs.writeFileSync(path.join(dir, "Zeta.md"), "Z\n");
      fs.writeFileSync(path.join(dir, "scripts", "run.js"), "x\n");
      fs.chmodSync(path.join(dir, "scripts", "run.js"), 0o755);
      fs.chmodSync(path.join(dir, "alpha.md"), 0o644);

      const entries = readCentralEntries(await zipDirectory(dir));
      assert.deepStrictEqual(
        entries.map((e) => e.name),
        ["Zeta.md", "alpha.md", "scripts/run.js"],
      );
      for (const e of entries) {
        assert.strictEqual(
          e.madeBy >> 8,
          3,
          `${e.name} should be marked as made on Unix`,
        );
      }
      assert.strictEqual(
        entries.find((e) => e.name === "scripts/run.js").mode,
        0o100755,
      );
      assert.strictEqual(
        entries.find((e) => e.name === "alpha.md").mode,
        0o100644,
      );
    },
  );

  await t.test(
    "parsePackageArgs handles help, unknown flags, and extra arguments",
    () => {
      assert.strictEqual(parsePackageArgs(["--help"]).help, true);
      assert.strictEqual(parsePackageArgs(["-h"]).help, true);
      assert.strictEqual(
        parsePackageArgs(["--force", "dir"]).error,
        "Unknown option: --force",
      );
      assert.strictEqual(
        parsePackageArgs(["a", "b", "c"]).error,
        "Unexpected argument: 'c'",
      );
      assert.strictEqual(
        parsePackageArgs([]).error,
        "A skill directory is required.",
      );

      const ok = parsePackageArgs(["skills/x", "out"]);
      assert.strictEqual(ok.error, undefined);
      assert.strictEqual(ok.skillDir, "skills/x");
      assert.strictEqual(ok.outputDir, "out");

      const dashed = parsePackageArgs(["--", "-odd"]);
      assert.strictEqual(dashed.skillDir, "-odd");
      assert.strictEqual(dashed.outputDir, "");
    },
  );

  await t.test("packageSkill throws when SKILL.md is missing", async () => {
    const emptyDir = path.join(tmpDir, "empty-skill");
    fs.mkdirSync(emptyDir, { recursive: true });

    await assert.rejects(async () => {
      await packageSkill(emptyDir, tmpDir);
    }, /SKILL\.md not found/);
  });

  await t.test("packageSkill throws when SKILL.md contains TODO", async () => {
    const todoDir = path.join(tmpDir, "todo-skill");
    fs.mkdirSync(todoDir, { recursive: true });
    fs.writeFileSync(
      path.join(todoDir, "SKILL.md"),
      "---\nname: todo\ndescription: TODO description\n---\n",
    );

    await assert.rejects(async () => {
      await packageSkill(todoDir, tmpDir);
    }, /Unresolved TODO found/);
  });

  await t.test("packageSkill successfully creates .skill file", async () => {
    const validDir = path.join(tmpDir, "valid-skill");
    fs.mkdirSync(validDir, { recursive: true });
    fs.writeFileSync(
      path.join(validDir, "SKILL.md"),
      "---\nname: valid\ndescription: Valid description\n---\n",
    );

    const out = await packageSkill(validDir, tmpDir);
    assert.strictEqual(out, path.join(tmpDir, "valid-skill.skill"));
    assert.ok(fs.existsSync(out));
    const stat = fs.statSync(out);
    assert.ok(stat.size > 0);
  });
});
