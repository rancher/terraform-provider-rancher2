import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Runs a command without a shell and collects its output. Resolves with the exit status for any
 * exit code; rejects only if the process cannot be started.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (err) =>
      reject(
        new Error(`failed to start ${command}: ${err.message}`, { cause: err }),
      ),
    );
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

/**
 * Reads a locally built provider's schema by pointing terraform at it with a `dev_overrides` CLI
 * configuration in a throwaway working directory. No `terraform init` or registry access is needed.
 * @param {object} options
 * @param {string} options.source - Provider source, e.g. `rancher/file`
 * @param {string} options.providerDir - Absolute directory that holds the built provider binary
 * @param {string} [options.terraform] - Terraform executable
 * @param {typeof runCommand} [options.run] - Command runner (injected by tests)
 * @param {string} [options.tmpRoot] - Parent of the throwaway directory
 * @returns {Promise<any>} Parsed `terraform providers schema -json` output
 */
export async function readProviderSchema({
  source,
  providerDir,
  terraform = "terraform",
  run = runCommand,
  tmpRoot = os.tmpdir(),
}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "productmap-"));
  try {
    const rc = path.join(dir, "terraformrc");
    fs.writeFileSync(rc, cliConfig(source, providerDir));
    fs.writeFileSync(path.join(dir, "main.tf"), requiredProviders(source));
    const result = await run(terraform, ["providers", "schema", "-json"], {
      cwd: dir,
      env: { ...process.env, TF_CLI_CONFIG_FILE: rc, TF_IN_AUTOMATION: "1" },
    });
    if (result.code !== 0) {
      throw new Error(
        `terraform providers schema exited ${result.code}:\n${result.stderr.trim()}`,
      );
    }
    return JSON.parse(result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @param {string} source
 * @param {string} providerDir
 * @returns {string} A terraform CLI configuration that overrides `source` with `providerDir`
 */
export function cliConfig(source, providerDir) {
  return `provider_installation {
  dev_overrides {
    ${JSON.stringify(source)} = ${JSON.stringify(providerDir)}
  }
  direct {}
}
`;
}

/**
 * @param {string} source
 * @returns {string} A root module that requires the provider under its type name
 */
export function requiredProviders(source) {
  const localName = source.split("/").pop();
  return `terraform {
  required_providers {
    ${localName} = {
      source = ${JSON.stringify(source)}
    }
  }
}
`;
}
