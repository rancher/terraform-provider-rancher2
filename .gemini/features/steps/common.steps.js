import { Given, Then } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Steps shared by every .gemini feature: scenario repositories and command results.

Given("an empty Git repository", function () {
  this.initRepo();
});

Given("a repository with the committed file {string}", function (rel) {
  this.initRepo();
  this.commitFile(rel, `// ${rel}\n`);
});

Given("the untracked file {string}", function (rel) {
  this.writeFile(rel, `${rel}\n`);
});

Then("the command succeeds", function () {
  assert.equal(this.result?.code, 0, this.describeResult());
});

Then("the output contains {string}", function (text) {
  assert.ok(
    this.result?.stdout.includes(text),
    `expected stdout to contain ${JSON.stringify(text)}\n${this.describeResult()}`,
  );
});

Then("the error output contains {string}", function (text) {
  assert.ok(
    this.result?.stderr.includes(text),
    `expected stderr to contain ${JSON.stringify(text)}\n${this.describeResult()}`,
  );
});

Then("the repository has the file {string}", function (rel) {
  assert.ok(
    fs.statSync(path.join(this.repo, rel), { throwIfNoEntry: false })?.isFile(),
    `${rel} is missing`,
  );
});

Then("the repository has no {string} directory", function (rel) {
  assert.equal(
    fs.existsSync(path.join(this.repo, rel)),
    false,
    `${rel} exists`,
  );
});
