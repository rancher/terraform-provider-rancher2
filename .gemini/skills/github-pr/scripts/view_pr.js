#!/usr/bin/env node
// view_pr.js is find_pr.js under the name agents reach for when replacing `gh pr view`.
import { runCli } from "./find_pr.js";
import { isMainModule } from "./is-main-module.js";

export { runCli };

async function main() {
  const { exitCode } = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ ${err?.message || err}`);
    process.exitCode = 1;
  });
}
