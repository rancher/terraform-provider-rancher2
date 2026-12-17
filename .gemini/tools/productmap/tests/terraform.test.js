import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  cliConfig,
  readProviderSchema,
  requiredProviders,
  runCommand,
} from "../lib/terraform.js";

const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "productmap-tf-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Writes a Node script and returns its path, so tests can run it without a shell. */
function script(source) {
  const file = path.join(tempDir(), "script.mjs");
  fs.writeFileSync(file, source);
  return file;
}

describe("runCommand", () => {
  test("collects output and the exit code", async () => {
    const file = script(
      "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3;\n",
    );
    assert.deepEqual(await runCommand(process.execPath, [file]), {
      code: 3,
      stdout: "out",
      stderr: "err",
    });
  });

  test("passes the working directory and environment", async () => {
    const cwd = tempDir();
    const file = script(
      "process.stdout.write(process.cwd() + '|' + process.env.PRODUCTMAP_TEST);\n",
    );
    const result = await runCommand(process.execPath, [file], {
      cwd,
      env: { PRODUCTMAP_TEST: "yes" },
    });
    assert.equal(result.stdout, `${fs.realpathSync(cwd)}|yes`);
  });

  test("reports a signal death as exit code 1", async () => {
    const file = script("process.kill(process.pid, 'SIGKILL');\n");
    assert.equal((await runCommand(process.execPath, [file])).code, 1);
  });

  test("rejects when the command cannot start", async () => {
    await assert.rejects(
      runCommand(path.join(tempDir(), "missing"), []),
      /failed to start .*missing/,
    );
  });
});

describe("readProviderSchema", () => {
  test("runs terraform against a dev_overrides configuration and parses its output", async () => {
    const tmpRoot = tempDir();
    const calls = [];
    const run = async (command, args, options) => {
      calls.push({
        command,
        args,
        cwd: options.cwd,
        rc: fs.readFileSync(options.env.TF_CLI_CONFIG_FILE, "utf8"),
        main: fs.readFileSync(path.join(options.cwd, "main.tf"), "utf8"),
        automation: options.env.TF_IN_AUTOMATION,
      });
      return { code: 0, stdout: '{"format_version":"1.0"}', stderr: "" };
    };
    const schema = await readProviderSchema({
      source: "acme/demo",
      providerDir: "/opt/bin",
      run,
      tmpRoot,
    });
    assert.deepEqual(schema, { format_version: "1.0" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, "terraform");
    assert.deepEqual(calls[0].args, ["providers", "schema", "-json"]);
    assert.equal(path.dirname(calls[0].cwd), tmpRoot);
    assert.equal(calls[0].rc, cliConfig("acme/demo", "/opt/bin"));
    assert.equal(calls[0].main, requiredProviders("acme/demo"));
    assert.equal(calls[0].automation, "1");
    assert.deepEqual(
      fs.readdirSync(tmpRoot),
      [],
      "the working directory is removed",
    );
  });

  test("reports a terraform failure and still cleans up", async () => {
    const tmpRoot = tempDir();
    const run = async () => ({
      code: 1,
      stdout: "",
      stderr: "  Error: no provider\n",
    });
    await assert.rejects(
      readProviderSchema({
        source: "acme/demo",
        providerDir: "/opt/bin",
        terraform: "tf",
        run,
        tmpRoot,
      }),
      /terraform providers schema exited 1:\nError: no provider$/,
    );
    assert.deepEqual(fs.readdirSync(tmpRoot), []);
  });

  test("uses the real command runner by default", async () => {
    await assert.rejects(
      readProviderSchema({
        source: "acme/demo",
        providerDir: "/opt/bin",
        terraform: path.join(tempDir(), "missing"),
      }),
      /failed to start/,
    );
  });
});

describe("configuration files", () => {
  test("override the provider source with the local directory", () => {
    assert.equal(
      cliConfig("acme/demo", "/opt/bin"),
      'provider_installation {\n  dev_overrides {\n    "acme/demo" = "/opt/bin"\n  }\n  direct {}\n}\n',
    );
    assert.equal(
      requiredProviders("registry.terraform.io/acme/demo"),
      'terraform {\n  required_providers {\n    demo = {\n      source = "registry.terraform.io/acme/demo"\n    }\n  }\n}\n',
    );
  });
});
