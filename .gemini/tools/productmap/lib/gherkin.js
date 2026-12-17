/**
 * A small Gherkin parser for the product map's feature files. It reads the structure the map needs
 * (tags, the Feature, its Rules, their Scenarios and steps) and reports what it cannot read; it
 * does not interpret steps. godog remains the authority on whether a file runs.
 *
 * Supported: tags (`@a @b`), `Feature:`, `Rule:`, `Background:`, `Scenario:`/`Example:`,
 * `Scenario Outline:`/`Scenario Template:` with `Examples:`/`Scenarios:` tables, steps
 * (`Given`, `When`, `Then`, `And`, `But`, `*`), data tables, doc strings and `#` comments. Tags on
 * Examples are accepted but not recorded, so mark known issues on the Scenario Outline itself.
 */

import fs from "node:fs";
import path from "node:path";

const STEP = /^(Given|When|Then|And|But|\*)\s/;
const SCENARIO =
  /^(Scenario|Example|Scenario Outline|Scenario Template):\s*(.*)$/;
const EXAMPLES = /^(Examples|Scenarios):\s*(.*)$/;
const DOC_STRING = /^("""|```)/;

/**
 * @typedef {object} Tag
 * @property {string} name - Including the leading `@`
 * @property {number} line
 *
 * @typedef {object} Step
 * @property {string} keyword
 * @property {string} text
 * @property {number} line
 *
 * @typedef {object} Scenario
 * @property {string} name
 * @property {number} line
 * @property {Tag[]} tags
 * @property {boolean} outline
 * @property {Step[]} steps
 * @property {number} examples - Example rows of an outline (0 for a plain scenario)
 *
 * @typedef {object} Rule
 * @property {string} name
 * @property {number} line
 * @property {Tag[]} tags
 * @property {string} description
 * @property {Step[]} background
 * @property {Scenario[]} scenarios
 *
 * @typedef {object} FeatureDocument
 * @property {string} file
 * @property {string} name - Empty when the file has no Feature
 * @property {number} line
 * @property {Tag[]} tags
 * @property {string} description
 * @property {Step[]} background
 * @property {Scenario[]} scenarios - Scenarios outside any Rule
 * @property {Rule[]} rules
 * @property {{ line: number, message: string }[]} errors
 */

/**
 * Parses one feature file.
 * @param {string} text
 * @param {string} file - Path relative to the repository root, for reporting
 * @returns {FeatureDocument}
 */
export function parseFeature(text, file) {
  /** @type {FeatureDocument} */
  const doc = {
    file,
    name: "",
    line: 0,
    tags: [],
    description: "",
    background: [],
    scenarios: [],
    rules: [],
    errors: [],
  };
  const error = (line, message) => doc.errors.push({ line, message });

  let pending = [];
  let pendingLine = 0;
  /** The block whose description or steps the next lines belong to. */
  let block = null;
  /** Where the current block's Scenarios go: the document or the current Rule. */
  let container = null;
  let examples = null;
  let docString = null;

  const takeTags = () => {
    const tags = pending;
    pending = [];
    return tags;
  };

  const lines = text.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (docString) {
      if (trimmed.startsWith(docString.fence)) {
        docString = null;
      }
      return;
    }
    if (trimmed === "" || trimmed.startsWith("#")) {
      return;
    }
    if (trimmed.startsWith("@")) {
      const words = trimmed
        .replace(/\s#.*$/, "")
        .trim()
        .split(/\s+/);
      for (const name of words) {
        if (!name.startsWith("@") || name.length === 1) {
          error(line, `"${name}" is not a tag`);
        } else {
          pending.push({ name, line });
        }
      }
      pendingLine = line;
      return;
    }

    if (trimmed.startsWith("Feature:")) {
      if (doc.line !== 0) {
        error(line, "a file can hold only one Feature");
        return;
      }
      doc.name = trimmed.slice("Feature:".length).trim();
      doc.line = line;
      doc.tags = takeTags();
      block = { kind: "feature", target: doc };
      container = doc;
      return;
    }
    if (doc.line === 0) {
      error(line, 'expected "Feature:" before anything else');
      return;
    }
    if (trimmed.startsWith("Rule:")) {
      const rule = {
        name: trimmed.slice("Rule:".length).trim(),
        line,
        tags: takeTags(),
        description: "",
        background: [],
        scenarios: [],
      };
      doc.rules.push(rule);
      block = { kind: "rule", target: rule };
      container = rule;
      examples = null;
      return;
    }
    if (trimmed.startsWith("Background:")) {
      if (pending.length > 0) {
        error(pendingLine, "a Background cannot be tagged");
        pending = [];
      }
      if (
        container.background.length > 0 ||
        container.scenarios.length > 0 ||
        block.kind === "background"
      ) {
        error(
          line,
          "only one Background is allowed here, before the first Scenario",
        );
      }
      block = { kind: "background", target: container };
      examples = null;
      return;
    }
    const scenario = SCENARIO.exec(trimmed);
    if (scenario) {
      const outline = scenario[1].startsWith("Scenario ");
      const parsed = {
        name: scenario[2].trim(),
        line,
        tags: takeTags(),
        outline,
        steps: [],
        examples: 0,
      };
      container.scenarios.push(parsed);
      block = { kind: "scenario", target: parsed };
      examples = null;
      return;
    }
    if (EXAMPLES.test(trimmed)) {
      pending = [];
      if (block.kind !== "scenario" || !block.target.outline) {
        error(line, "Examples belong to a Scenario Outline");
        return;
      }
      examples = { header: false };
      return;
    }
    if (pending.length > 0) {
      error(
        pendingLine,
        "tags must be followed by a Feature, Rule, Scenario or Examples",
      );
      pending = [];
    }
    if (trimmed.startsWith("|")) {
      if (examples) {
        if (examples.header) {
          block.target.examples += 1;
        }
        examples.header = true;
      } else if (lastStep(block) === undefined) {
        error(line, "a table must follow a step or Examples");
      }
      return;
    }
    if (DOC_STRING.test(trimmed)) {
      if (lastStep(block) === undefined) {
        error(line, "a doc string must follow a step");
      }
      docString = { fence: trimmed.slice(0, 3), line };
      return;
    }
    if (STEP.test(trimmed)) {
      if (block.kind !== "scenario" && block.kind !== "background") {
        error(line, "a step must be inside a Scenario or Background");
        return;
      }
      if (examples) {
        error(line, "a step cannot follow Examples");
        return;
      }
      const [keyword] = STEP.exec(trimmed);
      steps(block).push({
        keyword: keyword.trim(),
        text: trimmed.slice(keyword.length).trim(),
        line,
      });
      return;
    }
    if (lastStep(block) !== undefined || examples) {
      error(line, `unexpected text "${trimmed}"`);
      return;
    }
    if (block.kind === "feature" || block.kind === "rule") {
      block.target.description = block.target.description
        ? `${block.target.description} ${trimmed}`
        : trimmed;
    }
  });
  if (docString) {
    error(docString.line, "the doc string is never closed");
  }
  if (pending.length > 0) {
    error(
      pendingLine,
      "tags must be followed by a Feature, Rule, Scenario or Examples",
    );
  }
  if (doc.line === 0 && doc.errors.length === 0) {
    error(1, "the file has no Feature");
  }
  return doc;
}

function steps(block) {
  return block.kind === "background"
    ? block.target.background
    : block.target.steps;
}

function lastStep(block) {
  if (!block || (block.kind !== "scenario" && block.kind !== "background")) {
    return undefined;
  }
  return steps(block).at(-1);
}

/**
 * Returns the values of every tag named `@<prefix>:<value>`.
 * @param {Tag[]} tags
 * @param {string} prefix
 * @returns {string[]}
 */
export function tagValues(tags, prefix) {
  return tags
    .filter((tag) => tag.name.startsWith(`@${prefix}:`))
    .map((tag) => tag.name.slice(prefix.length + 2));
}

/**
 * Reports whether the tags mark a known issue (`@known-issue` or `@known-issue:<id>`).
 * @param {Tag[]} tags
 * @returns {boolean}
 */
export function isKnownIssue(tags) {
  return tags.some(
    (tag) =>
      tag.name === "@known-issue" || tag.name.startsWith("@known-issue:"),
  );
}

/**
 * Parses every listed feature file.
 * @param {string} root
 * @param {string[]} files - Paths relative to `root`
 * @returns {FeatureDocument[]}
 */
export function scanFeatures(root, files) {
  return files.map((file) =>
    parseFeature(fs.readFileSync(path.join(root, file), "utf8"), file),
  );
}
