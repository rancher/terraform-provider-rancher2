// product-map-tier: medium
// product-map: feature.repository-skills
import { Given, When } from "@cucumber/cucumber";
import fs from "node:fs";
import path from "node:path";
import { PLATFORM_DIR } from "../support/world.js";

// Installs the platform's skills into a scenario repository, as a sync would, and runs their
// scripts there. The scripts find the repository from their own location, so they must live in it.

Given(
  "a repository with the platform skills and the committed file {string} containing {string}",
  function (rel, content) {
    const repo = this.initRepo();
    fs.cpSync(
      path.join(PLATFORM_DIR, "skills"),
      path.join(repo, ".gemini/skills"),
      { recursive: true },
    );
    fs.symlinkSync(
      path.join(PLATFORM_DIR, "node_modules"),
      path.join(repo, ".gemini/node_modules"),
      "dir",
    );
    fs.appendFileSync(path.join(repo, ".git/info/exclude"), ".gemini/\n");
    this.commitFile(rel, `${content}\n`);
  },
);

When(
  "I run the codebase-search script {string} with {string}",
  function (script, pattern) {
    this.run("node", [
      path.join(this.repo, ".gemini/skills/codebase-search/scripts", script),
      pattern,
    ]);
  },
);

When("I run the git script {string}", function (script) {
  this.run("node", [
    path.join(this.repo, ".gemini/skills/git/scripts", script),
  ]);
});
