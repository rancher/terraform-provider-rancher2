import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  isKnownIssue,
  parseFeature,
  scanFeatures,
  tagValues,
} from "../lib/gherkin.js";

const FEATURE = `# A comment before the tags
@audience:users @feature:demo  # trailing comment
Feature: Demo things
  I use demo things
  every day.

  Background:
    Given a thing

  @usecase:make @tier:medium @uses:demo_thing
  Rule: I make things
    They are good.

    Background:
      Given a workshop

    @known-issue:KI-1
    Scenario: A thing is made
      When I make it
        """
        Not a step: Given nothing
        @not-a-tag
        """
      Then it exists
        | name |
        | a    |

    Example: Another thing is made
      * I make another

  @usecase:many @tier:small @uses:demo_thing
  Rule: I make many things

    Scenario Outline: <n> things are made
      This outline has a description.
      When I make <n> things
      Then I have <n> things

      @slow
      Examples:
        | n |
        | 1 |
        | 2 |

    Scenario Template: Templates count as outlines
      When I make things

      Scenarios:
        | n |
        | 3 |
`;

describe("parseFeature", () => {
  test("reads tags, the feature, its rules, scenarios and steps", () => {
    const doc = parseFeature(FEATURE, "features/demo.feature");
    assert.deepEqual(doc.errors, []);
    assert.equal(doc.file, "features/demo.feature");
    assert.equal(doc.name, "Demo things");
    assert.equal(doc.line, 3);
    assert.deepEqual(
      doc.tags.map((t) => [t.name, t.line]),
      [
        ["@audience:users", 2],
        ["@feature:demo", 2],
      ],
    );
    assert.equal(doc.description, "I use demo things every day.");
    assert.deepEqual(doc.background, [
      { keyword: "Given", text: "a thing", line: 8 },
    ]);
    assert.deepEqual(doc.scenarios, []);
    assert.equal(doc.rules.length, 2);

    const [make, many] = doc.rules;
    assert.equal(make.name, "I make things");
    assert.equal(make.line, 11);
    assert.equal(make.description, "They are good.");
    assert.deepEqual(
      make.tags.map((t) => t.name),
      ["@usecase:make", "@tier:medium", "@uses:demo_thing"],
    );
    assert.deepEqual(make.background, [
      { keyword: "Given", text: "a workshop", line: 15 },
    ]);
    assert.deepEqual(make.scenarios, [
      {
        name: "A thing is made",
        line: 18,
        tags: [{ name: "@known-issue:KI-1", line: 17 }],
        outline: false,
        steps: [
          { keyword: "When", text: "I make it", line: 19 },
          { keyword: "Then", text: "it exists", line: 24 },
        ],
        examples: 0,
      },
      {
        name: "Another thing is made",
        line: 28,
        tags: [],
        outline: false,
        steps: [{ keyword: "*", text: "I make another", line: 29 }],
        examples: 0,
      },
    ]);
    assert.equal(many.description, "");
    assert.deepEqual(
      many.scenarios.map((s) => [
        s.name,
        s.outline,
        s.steps.length,
        s.examples,
      ]),
      [
        ["<n> things are made", true, 2, 2],
        ["Templates count as outlines", true, 1, 1],
      ],
    );
  });

  test("keeps scenarios outside rules on the document", () => {
    const doc = parseFeature(
      "Feature: F\n  Scenario: S\n    Given x\n",
      "f.feature",
    );
    assert.deepEqual(doc.errors, []);
    assert.deepEqual(
      doc.scenarios.map((s) => s.name),
      ["S"],
    );
  });

  test("accepts CRLF line endings", () => {
    const doc = parseFeature(
      "Feature: F\r\n  Rule: R\r\n    Scenario: S\r\n      Given x\r\n",
      "f.feature",
    );
    assert.deepEqual(doc.errors, []);
    assert.equal(doc.rules[0].scenarios[0].steps[0].text, "x");
  });

  test("reports what it cannot read", () => {
    const cases = [
      ["", [[1, "the file has no Feature"]]],
      [
        "Given x\nFeature: F\n",
        [[1, 'expected "Feature:" before anything else']],
      ],
      ["Feature: F\nFeature: G\n", [[2, "a file can hold only one Feature"]]],
      ["@ok bad\nFeature: F\n", [[1, '"bad" is not a tag']]],
      ["@\nFeature: F\n", [[1, '"@" is not a tag']]],
      [
        "Feature: F\n@tag\nBackground:\n",
        [[2, "a Background cannot be tagged"]],
      ],
      [
        "Feature: F\nBackground:\n  Given x\nBackground:\n",
        [[4, "only one Background is allowed here, before the first Scenario"]],
      ],
      [
        "Feature: F\nBackground:\nBackground:\n",
        [[3, "only one Background is allowed here, before the first Scenario"]],
      ],
      [
        "Feature: F\nScenario: S\n  Given x\nBackground:\n",
        [[4, "only one Background is allowed here, before the first Scenario"]],
      ],
      [
        "Feature: F\nScenario: S\nExamples:\n",
        [[3, "Examples belong to a Scenario Outline"]],
      ],
      [
        "Feature: F\nExamples:\n",
        [[2, "Examples belong to a Scenario Outline"]],
      ],
      [
        "Feature: F\n@tag\nsome text\n",
        [[2, "tags must be followed by a Feature, Rule, Scenario or Examples"]],
      ],
      [
        "Feature: F\n@tag\n",
        [[2, "tags must be followed by a Feature, Rule, Scenario or Examples"]],
      ],
      ["Feature: F\n| a |\n", [[2, "a table must follow a step or Examples"]]],
      [
        "Feature: F\nScenario: S\n| a |\n",
        [[3, "a table must follow a step or Examples"]],
      ],
      ['Feature: F\n"""\n"""\n', [[2, "a doc string must follow a step"]]],
      [
        "Feature: F\nScenario: S\n  Given x\n  ```\n  text\n",
        [[4, "the doc string is never closed"]],
      ],
      [
        "Feature: F\nGiven x\n",
        [[2, "a step must be inside a Scenario or Background"]],
      ],
      [
        "Feature: F\nRule: R\nGiven x\n",
        [[3, "a step must be inside a Scenario or Background"]],
      ],
      [
        "Feature: F\nScenario Outline: S\n  Given <x>\n  Examples:\n    | x |\n  Given y\n",
        [[6, "a step cannot follow Examples"]],
      ],
      [
        "Feature: F\nScenario: S\n  Given x\n  stray text\n",
        [[4, 'unexpected text "stray text"']],
      ],
      [
        "Feature: F\nScenario Outline: S\n  Given <x>\n  Examples:\n  stray text\n",
        [[5, 'unexpected text "stray text"']],
      ],
    ];
    for (const [text, errors] of cases) {
      const doc = parseFeature(text, "f.feature");
      assert.deepEqual(
        doc.errors.map((e) => [e.line, e.message]),
        errors,
        JSON.stringify(text),
      );
    }
  });

  test("ignores descriptions under scenarios and backgrounds", () => {
    const doc = parseFeature(
      "Feature: F\nBackground: B\n  set up\nScenario: S\n  about S\n  Given x\n",
      "f.feature",
    );
    assert.deepEqual(doc.errors, []);
    assert.equal(doc.description, "");
    assert.equal(doc.scenarios[0].steps.length, 1);
  });
});

describe("tagValues", () => {
  test("returns the values of the prefixed tags", () => {
    const tags = [
      { name: "@uses:a,b" },
      { name: "@usecase:x" },
      { name: "@uses:c" },
      { name: "@uses" },
    ];
    assert.deepEqual(tagValues(tags, "uses"), ["a,b", "c"]);
    assert.deepEqual(tagValues(tags, "tier"), []);
  });
});

describe("isKnownIssue", () => {
  test("recognizes bare and numbered known-issue tags", () => {
    assert.equal(isKnownIssue([{ name: "@known-issue" }]), true);
    assert.equal(
      isKnownIssue([{ name: "@x" }, { name: "@known-issue:KI-3" }]),
      true,
    );
    assert.equal(
      isKnownIssue([{ name: "@known-issues" }, { name: "@known" }]),
      false,
    );
    assert.equal(isKnownIssue([]), false);
  });
});

describe("scanFeatures", () => {
  const dirs = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses every listed file", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "productmap-gherkin-"));
    dirs.push(root);
    fs.mkdirSync(path.join(root, "features"));
    fs.writeFileSync(path.join(root, "features/a.feature"), "Feature: A\n");
    fs.writeFileSync(path.join(root, "features/b.feature"), "Feature: B\n");
    assert.deepEqual(
      scanFeatures(root, ["features/a.feature", "features/b.feature"]).map(
        (d) => [d.file, d.name],
      ),
      [
        ["features/a.feature", "A"],
        ["features/b.feature", "B"],
      ],
    );
  });
});
