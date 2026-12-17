import { isKnownIssue, tagValues } from "./gherkin.js";
import { TIERS } from "./tiers.js";

/**
 * Features describe what the product's audiences do with it, in Gherkin (features/**). Each Rule of
 * a feature is a use case. The tags carry the product map's metadata:
 *
 *   @audience:<who> @feature:<id>                   on the Feature
 *   @usecase:<id> @tier:<tier> @uses:<a>,<b>        on each Rule
 *   @known-issue or @known-issue:<id>               on a Scenario (or Rule) that documents a defect
 *
 * For the `users` audience, `@uses` names the provider entry points the use case relies on, so
 * every entry point can be traced to the use cases that need it. A use case is covered when a test
 * of its tier carries a `feature.<id>` annotation for its feature, meaning that test runs it.
 */

/** The audience whose use cases must name provider entry points. */
export const PRODUCT_AUDIENCE = "users";

/**
 * @typedef {object} UseCase
 * @property {string} id
 * @property {string} name
 * @property {string} tier
 * @property {string[]} uses
 * @property {string} file
 * @property {number} line
 * @property {{ name: string, line: number, knownIssue: boolean }[]} scenarios
 *
 * @typedef {object} ProductFeature
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {string} audience
 * @property {string} file
 * @property {UseCase[]} usecases
 */

/**
 * Validates parsed feature files and builds the features and use cases they declare.
 * @param {import('./gherkin.js').FeatureDocument[]} docs
 * @param {Map<string, unknown>} subjects - Mapped entry points by address
 * @param {(code: string, subject: string, message: string, where?: object) => void} add
 * @returns {ProductFeature[]}
 */
export function checkFeatures(docs, subjects, add) {
  const features = [];
  const featureIds = new Map();
  const usecaseIds = new Map();
  for (const doc of docs) {
    const at = (line) => ({ file: doc.file, line });
    for (const err of doc.errors) {
      add("invalid-gherkin", doc.file, err.message, at(err.line));
    }
    if (doc.line === 0) {
      continue;
    }
    const ids = tagValues(doc.tags, "feature");
    const audiences = tagValues(doc.tags, "audience");
    const subject = ids.length === 1 ? `feature.${ids[0]}` : doc.file;
    if (ids.length !== 1 || ids[0] === "") {
      add(
        "invalid-feature",
        subject,
        "needs exactly one @feature:<id> tag",
        at(doc.line),
      );
      continue;
    }
    if (featureIds.has(ids[0])) {
      add(
        "invalid-feature",
        subject,
        `is also declared in ${featureIds.get(ids[0])}`,
        at(doc.line),
      );
      continue;
    }
    featureIds.set(ids[0], doc.file);
    if (audiences.length !== 1 || audiences[0] === "") {
      add(
        "invalid-feature",
        subject,
        "needs exactly one @audience:<who> tag",
        at(doc.line),
      );
    }
    const feature = {
      id: ids[0],
      name: doc.name,
      description: doc.description,
      audience: audiences[0] ?? "",
      file: doc.file,
      usecases: [],
    };
    features.push(feature);
    for (const scenario of doc.scenarios) {
      add(
        "orphan-scenario",
        subject,
        `"${scenario.name}" is not inside a Rule, so it belongs to no use case`,
        at(scenario.line),
      );
    }
    for (const rule of doc.rules) {
      const usecase = checkRule(feature, doc, rule, subjects, add);
      if (!usecase) {
        continue;
      }
      if (usecaseIds.has(usecase.id)) {
        add(
          "invalid-usecase",
          `usecase.${usecase.id}`,
          `is also declared in ${usecaseIds.get(usecase.id)}`,
          at(rule.line),
        );
        continue;
      }
      usecaseIds.set(usecase.id, `${doc.file}:${rule.line}`);
      feature.usecases.push(usecase);
    }
  }
  return features;
}

function checkRule(feature, doc, rule, subjects, add) {
  const at = (line) => ({ file: doc.file, line });
  const ids = tagValues(rule.tags, "usecase");
  if (ids.length !== 1 || ids[0] === "") {
    add(
      "invalid-usecase",
      `feature.${feature.id}`,
      `Rule "${rule.name}" needs exactly one @usecase:<id> tag`,
      at(rule.line),
    );
    return undefined;
  }
  const subject = `usecase.${ids[0]}`;
  const tiers = tagValues(rule.tags, "tier");
  if (tiers.length !== 1 || !TIERS.includes(tiers[0])) {
    add(
      "invalid-usecase",
      subject,
      `needs exactly one @tier:<tier> tag, one of: ${TIERS.join(", ")}`,
      at(rule.line),
    );
  }
  const uses = tagValues(rule.tags, "uses").flatMap((value) =>
    value.split(",").filter(Boolean),
  );
  if (feature.audience === PRODUCT_AUDIENCE) {
    if (uses.length === 0) {
      add(
        "invalid-usecase",
        subject,
        "must name the entry points it uses with @uses:<a>,<b>",
        at(rule.line),
      );
    }
    for (const used of uses) {
      if (!subjects.has(used)) {
        add(
          "invalid-usecase",
          subject,
          `uses "${used}", which is not a mapped entry point`,
          at(rule.line),
        );
      }
    }
  }
  if (rule.scenarios.length === 0) {
    add("invalid-usecase", subject, "has no scenarios", at(rule.line));
  }
  const inherited = isKnownIssue([...doc.tags, ...rule.tags]);
  const scenarios = [];
  for (const scenario of rule.scenarios) {
    if (
      doc.background.length + rule.background.length + scenario.steps.length ===
      0
    ) {
      add(
        "empty-scenario",
        subject,
        `"${scenario.name}" has no steps`,
        at(scenario.line),
      );
    }
    if (scenario.outline && scenario.examples === 0) {
      add(
        "empty-scenario",
        subject,
        `"${scenario.name}" is an outline with no examples`,
        at(scenario.line),
      );
    }
    scenarios.push({
      name: scenario.name,
      line: scenario.line,
      knownIssue: inherited || isKnownIssue(scenario.tags),
    });
  }
  return {
    id: ids[0],
    name: rule.name,
    tier: tiers[0] ?? "",
    uses,
    file: doc.file,
    line: rule.line,
    scenarios,
  };
}

/**
 * Builds a coverage row for every use case from the `feature.<id>` annotations, reporting use
 * cases no test runs and features whose runners are not of a use case's tier.
 * @param {ProductFeature[]} features
 * @param {Map<string, import('./annotations.js').Annotation[]>} hits - By `feature.<id> `
 * @param {(code: string, subject: string, message: string, where?: object) => void} add
 * @returns {import('./map.js').CoverageRow[]}
 */
export function featureCoverage(features, hits, add) {
  const rows = [];
  for (const feature of features) {
    const runners = hits.get(`feature.${feature.id} `) ?? [];
    const tests = [...new Set(runners.map((a) => a.file))].sort();
    for (const usecase of feature.usecases) {
      const subject = `usecase.${usecase.id}`;
      const defects = [
        ...runners
          .filter((a) => a.knownDefect)
          .map((a) => `${a.file}:${a.line}`),
        ...usecase.scenarios
          .filter((s) => s.knownIssue)
          .map((s) => `${usecase.file}:${s.line}`),
      ];
      let status = "missing";
      if (runners.length > 0) {
        const passing =
          runners.some((a) => !a.knownDefect) &&
          (usecase.scenarios.length === 0 ||
            usecase.scenarios.some((s) => !s.knownIssue));
        status = passing ? "covered" : "known-defect";
        if (!runners.some((a) => a.tier === usecase.tier)) {
          add(
            "usecase-tier",
            subject,
            `is declared ${usecase.tier} but feature.${feature.id} is only run by other tiers`,
          );
        }
      }
      rows.push({
        kind: "usecases",
        subject,
        permutation: "",
        status,
        tests,
        defects,
      });
    }
  }
  return rows;
}

/**
 * Reports mapped entry points that no product use case or workflow uses: every part of the product
 * should serve something its users do.
 * @param {ProductFeature[]} features
 * @param {Record<string, { uses?: unknown }>} workflows
 * @param {Map<string, unknown>} subjects
 * @param {(code: string, subject: string, message: string) => void} add
 */
export function checkUnused(features, workflows, subjects, add) {
  const used = new Set();
  for (const feature of features.filter(
    (f) => f.audience === PRODUCT_AUDIENCE,
  )) {
    for (const usecase of feature.usecases) {
      usecase.uses.forEach((u) => used.add(u));
    }
  }
  for (const workflow of Object.values(workflows)) {
    (Array.isArray(workflow?.uses) ? workflow.uses : []).forEach((u) =>
      used.add(u),
    );
  }
  for (const subject of subjects.keys()) {
    if (!used.has(subject)) {
      add("unused-entry", subject, "is used by no use case or workflow");
    }
  }
}
