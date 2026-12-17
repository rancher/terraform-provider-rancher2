#!/usr/bin/env node
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isMainModule } from "./lib/is-main-module.js";

const execFileAsync = promisify(execFile);

async function cleanDir(dirPath) {
  try {
    await fs.rm(dirPath, { recursive: true, force: true });
  } catch {
    // Ignore if doesn't exist
  }
}

async function runCommand(file, args, cwd, extraEnv = {}) {
  const cleanEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
  };

  const passthroughEnv = [
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NIX_SSL_CERT_FILE",
    "GIT_SSL_CAINFO",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
  ];
  for (const key of passthroughEnv) {
    if (process.env[key] !== undefined) {
      cleanEnv[key] = process.env[key];
    }
  }

  const mergedEnv = {
    ...cleanEnv,
    ...extraEnv,
  };

  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      cwd,
      env: mergedEnv,
    });
    return { stdout, stderr, success: true };
  } catch (err) {
    console.error(
      `❌ Command failed: "${file} ${args.join(" ")}" in ${cwd || process.cwd()}`,
    );
    console.error(err.stderr || err.message);
    return { error: err, success: false };
  }
}

/**
 * Resolves where the SDK is built and installed, independent of the caller's cwd.
 * The SDK always goes into the isolated .gemini/node_modules. The host repository's
 * node_modules is only populated when the host is itself a Node project (has a package.json).
 * The temporary build checkout lives under the gitignored .gemini/tmp directory.
 * @param {string} geminiDir - Absolute path to the .gemini directory
 * @param {{access: (p: string) => Promise<void>}} [fsModule] - fs/promises-compatible module
 * @returns {Promise<{tmpDir: string, destNodeModulesList: string[]}>}
 */
export async function resolveSdkPaths(geminiDir, fsModule = fs) {
  const repoRoot = path.resolve(geminiDir, "..");
  const tmpDir = path.join(geminiDir, "tmp", ".tmp-gemini-sdk");
  const geminiNodeModules = path.join(geminiDir, "node_modules");
  const destNodeModulesList = [geminiNodeModules];

  try {
    await fsModule.access(path.join(repoRoot, "package.json"));
    const rootNodeModules = path.join(repoRoot, "node_modules");
    if (rootNodeModules !== geminiNodeModules) {
      destNodeModulesList.push(rootNodeModules);
    }
  } catch {
    // Host is not a Node project, leave its node_modules untouched
  }

  return { tmpDir, destNodeModulesList };
}

async function main() {
  const repoUrl = "https://github.com/google-gemini/gemini-cli.git";
  const tag = "6a466a7e2fe2b1255752c1e74f69b31f0216084d";

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const geminiDir = path.resolve(scriptDir, "../..");
  const { tmpDir, destNodeModulesList } = await resolveSdkPaths(geminiDir);

  // Prepend local bin directories to ensure tools like tsc are directly in PATH
  const localBin = path.join(tmpDir, "node_modules", ".bin");
  const pathWithLocalBin = `${localBin}:${process.env.PATH}`;
  const runEnv = {
    PATH: pathWithLocalBin,
  };

  console.log(
    `🤖 [Programmatic SDK Installer] Starting setup for @google/gemini-cli-sdk...`,
  );

  try {
    // 1. Clean up stale directories
    await cleanDir(tmpDir);
    // .gemini/tmp is gitignored and may not exist on a fresh checkout
    await fs.mkdir(path.dirname(tmpDir), { recursive: true });

    // 2. Fetch only the pinned commit (shallow) instead of cloning the full history
    console.log(`Fetching gemini-cli repository at commit ${tag}...`);
    await fs.mkdir(tmpDir, { recursive: true });
    const initRes = await runCommand(
      "git",
      ["init", "--quiet"],
      tmpDir,
      runEnv,
    );
    if (!initRes.success) {
      throw new Error("Failed to initialize the temporary repository");
    }
    const fetchRes = await runCommand(
      "git",
      ["fetch", "--quiet", "--depth", "1", repoUrl, tag],
      tmpDir,
      runEnv,
    );
    if (!fetchRes.success) {
      throw new Error(`Failed to fetch commit ${tag}`);
    }

    const resetRes = await runCommand(
      "git",
      ["reset", "--hard", "FETCH_HEAD", "--quiet"],
      tmpDir,
      runEnv,
    );
    if (!resetRes.success) {
      throw new Error("Failed to reset repository to correct commit");
    }

    // 3. Install repository dependencies and build SDK workspace
    console.log(`Installing repository workspace dependencies...`);
    const installRes = await runCommand(
      "npm",
      ["install", "--silent"],
      tmpDir,
      runEnv,
    );
    if (!installRes.success) {
      throw new Error("Failed to install repo workspace dependencies");
    }

    console.log(`Compiling workspaces and building @google/gemini-cli-sdk...`);
    const buildRes = await runCommand(
      "npm",
      ["run", "build", "--workspace=@google/gemini-cli-sdk"],
      tmpDir,
      runEnv,
    );
    if (!buildRes.success) {
      throw new Error("Failed to build gemini-cli-sdk");
    }

    // Asset copy failures are collected so the run cannot report success with a partial install
    const copyFailures = [];

    // Helper to copy non-typescript files from src to dist/src
    async function copyNonTsFiles(src, dest) {
      try {
        await fs.cp(src, dest, {
          recursive: true,
          filter: (fileSrc) => {
            const isTs = fileSrc.endsWith(".ts") || fileSrc.endsWith(".tsx");
            return !isTs;
          },
        });
      } catch (err) {
        console.error(
          `❌ Could not copy assets from ${src} to ${dest}: ${err.message}`,
        );
        copyFailures.push(src);
      }
    }

    // 4. Copy built outputs into node_modules destinations
    console.log(`Installing built assets to local node_modules...`);

    for (const nodeModulesDir of destNodeModulesList) {
      const destSdk = path.join(nodeModulesDir, "@google", "gemini-cli-sdk");
      const destCore = path.join(nodeModulesDir, "@google", "gemini-cli-core");

      await cleanDir(destSdk);
      await cleanDir(destCore);
      await fs.mkdir(destSdk, { recursive: true });
      await fs.mkdir(destCore, { recursive: true });

      // Copy SDK
      await fs.cp(
        path.join(tmpDir, "packages", "sdk", "package.json"),
        path.join(destSdk, "package.json"),
      );
      await fs.cp(
        path.join(tmpDir, "packages", "sdk", "dist"),
        path.join(destSdk, "dist"),
        { recursive: true },
      );
      await copyNonTsFiles(
        path.join(tmpDir, "packages", "sdk", "src"),
        path.join(destSdk, "dist", "src"),
      );

      // Copy Core
      await fs.cp(
        path.join(tmpDir, "packages", "core", "package.json"),
        path.join(destCore, "package.json"),
      );
      await fs.cp(
        path.join(tmpDir, "packages", "core", "dist"),
        path.join(destCore, "dist"),
        { recursive: true },
      );
      await copyNonTsFiles(
        path.join(tmpDir, "packages", "core", "src"),
        path.join(destCore, "dist", "src"),
      );
    }

    if (copyFailures.length > 0) {
      throw new Error(
        `${copyFailures.length} asset copy step(s) failed; the SDK install is incomplete`,
      );
    }

    console.log(`✅ Programs successfully installed!`);
  } catch (error) {
    console.error(`❌ Setup failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    // 6. Clean up temporary checkout directory
    console.log(`Cleaning up temporary files...`);
    try {
      await cleanDir(tmpDir);
    } catch (cleanupError) {
      console.error(`⚠️ Warning during cleanup: ${cleanupError.message}`);
    }
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ Setup failed: ${err.message}`);
    process.exitCode = 1;
  });
}
