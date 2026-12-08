import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { packageSkill, zipDirectory } from "./package-skill.js";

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
