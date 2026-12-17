// product-map-tier: medium
// product-map: feature.downstream-sync
import { When } from "@cucumber/cucumber";
import path from "node:path";
import { PLATFORM_DIR, SOURCE_REPO } from "../support/world.js";

// Drives the downstream sync script against a fresh target repository.

When("I sync the platform into it with {string}", function (flags) {
  this.run("node", [
    path.join(PLATFORM_DIR, "tools/sync/gemini-dir-update.js"),
    "--source",
    SOURCE_REPO,
    "--target",
    this.repo,
    ...flags.split(" ").filter(Boolean),
  ]);
});
