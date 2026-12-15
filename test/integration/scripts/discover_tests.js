#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

/**
 * Checks whether a directory contains at least one .tf file.
 * @param {string} dirPath
 * @returns {Promise<boolean>}
 */
async function hasTerraformFiles(dirPath) {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries.some((entry) => entry.isFile() && entry.name.endsWith(".tf"));
  } catch {
    return false;
  }
}

/**
 * Discovers testable example directories across resources and data sources.
 * @returns {Promise<Array<{ name: string, path: string, type: string }>>}
 */
export async function discoverTests() {
  const searchDirs = [
    { base: path.join(repoRoot, "examples/resources"), type: "resource" },
    { base: path.join(repoRoot, "examples/data-sources"), type: "data-source" },
    { base: path.join(repoRoot, "examples/datasources"), type: "data-source" },
  ];

  const tests = [];

  for (const { base, type } of searchDirs) {
    let entries = [];
    try {
      entries = await fs.readdir(base, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const fullPath = path.join(base, entry.name);
      if (await hasTerraformFiles(fullPath)) {
        tests.push({
          name: entry.name,
          path: path.relative(repoRoot, fullPath),
          type,
        });
      }
    }
  }

  tests.sort((a, b) => a.name.localeCompare(b.name));
  return tests;
}

async function main() {
  const args = process.argv.slice(2);
  const jsonOnly = args.includes("--json");
  const namesOnly = args.includes("--names-only");

  const tests = await discoverTests();

  if (namesOnly) {
    for (const test of tests) {
      process.stdout.write(`${test.name}\n`);
    }
    return;
  }

  if (jsonOnly) {
    process.stdout.write(`${JSON.stringify(tests, null, 2)}\n`);
    return;
  }

  process.stdout.write(`Found ${tests.length} integration test target(s):\n`);
  for (const test of tests) {
    process.stdout.write(`  - [${test.type}] ${test.name} (${test.path})\n`);
  }

  // GitHub Actions output integration
  const githubOutput = process.env.GITHUB_OUTPUT;
  if (githubOutput) {
    try {
      const matrixPayload = JSON.stringify(tests);
      await fs.appendFile(githubOutput, `tests=${matrixPayload}\n`);
      await fs.appendFile(githubOutput, `has_tests=${tests.length > 0}\n`);
      process.stdout.write(`\nAppended matrix outputs to ${githubOutput}\n`);
    } catch {
      // In containers running as a non-root user, $GITHUB_OUTPUT might not be writable directly
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[ERROR] ${err.message}\n`);
    process.exit(1);
  });
}
