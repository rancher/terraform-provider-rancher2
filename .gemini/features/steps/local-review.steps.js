// product-map-tier: medium
// product-map: feature.local-review
import { Given, Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PLATFORM_DIR } from "../support/world.js";

// Drives the Python local review orchestrator through uv, the way contributors run it.

const ORCHESTRATOR = path.join(PLATFORM_DIR, "tools/review");

function orchestrator(world, script, args) {
  return world.run("uv", [
    "run",
    "--quiet",
    "--project",
    ORCHESTRATOR,
    script,
    ...args,
  ]);
}

When(
  "I run the local review dry run on the directory {string}",
  function (dir) {
    orchestrator(this, "review", [
      "--dry-run",
      "--no-gate",
      "--dir",
      dir,
      "--repo",
      this.repo,
    ]);
  },
);

Then("the repository has a review report under {string}", function (rel) {
  const reports = fs.globSync(`${rel}/*/report.md`, { cwd: this.repo });
  assert.equal(
    reports.length,
    1,
    `expected one report under ${rel}, found ${JSON.stringify(reports)}`,
  );
});

Given("an empty model reliability ledger", function () {
  this.ledger = path.join(
    this.tempDir("gemini-spec-ledger-"),
    "model-reliability.jsonl",
  );
});

Given(
  "a model reliability ledger with {int} {string} probes of {string}",
  function (count, kind, model) {
    this.ledger = path.join(
      this.tempDir("gemini-spec-ledger-"),
      "model-reliability.jsonl",
    );
    const lines = Array.from({ length: count }, (_, i) =>
      JSON.stringify({
        at: `2026-01-01T00:00:0${i}+00:00`,
        error: `${kind} by the spec`,
        kind,
        model,
        ok: kind === "ok",
        seconds: 1,
      }),
    );
    fs.writeFileSync(this.ledger, `${lines.join("\n")}\n`);
  },
);

When("I print the model reliability summary", function () {
  orchestrator(this, "model-reliability", [
    "--summary",
    "--ledger",
    this.ledger,
  ]);
});
