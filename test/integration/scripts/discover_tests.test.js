import assert from "node:assert";
import test from "node:test";
import { discoverTests } from "./discover_tests.js";

test("discoverTests finds existing resource examples", async () => {
  const tests = await discoverTests();
  assert.ok(Array.isArray(tests));
  assert.ok(tests.length >= 1);

  const machineConfig = tests.find((t) => t.name === "rancher2_machine_config_v2");
  assert.ok(machineConfig, "rancher2_machine_config_v2 should be discovered");
  assert.strictEqual(machineConfig.type, "resource");
  assert.strictEqual(machineConfig.path, "examples/resources/rancher2_machine_config_v2");
});
