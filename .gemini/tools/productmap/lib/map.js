import { checkFeatures, checkUnused, featureCoverage } from "./features.js";
import { KINDS } from "./surface.js";
import { TIERS } from "./tiers.js";

/**
 * The curated product map (`product-map/map.json`) names every entry point of the provider,
 * classifies how each attribute behaves when it changes, lists curated user workflows, and from
 * that derives the lifecycle permutations that must each have an annotated test. Use cases come
 * from the Gherkin features the map includes (see features.js). A map without a `surface` describes
 * a product that is not a terraform provider (such as contributor tooling) through its features only.
 */

export { TIERS };

/** Permutations every entry of a kind needs, unless the map overrides them per kind. */
export const DEFAULT_PERMUTATIONS = Object.freeze({
  resources: Object.freeze([
    "create",
    "targeted-apply",
    "replan",
    "forced-replace",
    "drift",
    "targeted-destroy",
    "import",
    "destroy",
  ]),
  dataSources: Object.freeze(["read"]),
});

/**
 * Attribute behaviours. `update` and `replace` (resources) each require a permutation named after
 * the attribute (`update:contents`, `replace:path`) so that every configurable attribute's change
 * path is exercised. `computed`, `input` and `output` only record the attribute's role.
 */
const BEHAVIOURS = Object.freeze({
  update: { configurable: true, permutation: "update" },
  replace: { configurable: true, permutation: "replace" },
  input: { configurable: true },
  computed: { configurable: false },
  output: { configurable: false },
});

const KIND_BEHAVIOURS = Object.freeze({
  resources: Object.freeze(["update", "replace", "computed"]),
  dataSources: Object.freeze(["input", "output"]),
});
const OTHER_BEHAVIOURS = Object.freeze(["input", "output"]);

const CONFIGURABLE_FLAGS = Object.freeze([
  "required",
  "optional",
  "parameter",
  "variadic",
  "block",
]);

/**
 * @typedef {object} Finding
 * @property {string} code - Stable finding category, e.g. `unmapped` or `uncovered`
 * @property {string} subject - Address of the entry, attribute or workflow concerned
 * @property {string} message
 * @property {string} [file]
 * @property {number} [line]
 *
 * @typedef {object} CoverageRow
 * @property {string} kind - Kind key (`resources`, ...), `workflows` or `usecases`
 * @property {string} subject
 * @property {string} permutation - Empty for workflows and use cases
 * @property {'covered' | 'known-defect' | 'missing' | 'exempt'} status - `covered` when at least
 *   one annotating test passes; `known-defect` when every annotating test documents a defect
 * @property {string[]} tests - Annotating files, sorted
 * @property {string[]} defects - `file:line` of each known-defect annotation (and, for use cases,
 *   each known-issue scenario), which a covered row can also have when some scenarios of the
 *   permutation pass and others document a defect
 * @property {string} [reason] - Exemption reason
 */

/**
 * Checks the map's top-level structure, throwing on configuration errors that make evaluation
 * meaningless.
 * @param {any} map
 */
export function validateMapShape(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    throw new Error("the product map must be a JSON object");
  }
  if (!Array.isArray(map.tests?.include) || map.tests.include.length === 0) {
    throw new Error("the product map must list test globs in tests.include");
  }
  if (
    map.surface !== undefined &&
    (typeof map.surface !== "string" || map.surface === "")
  ) {
    throw new Error('the product map must name its surface file in "surface"');
  }
  if (
    map.features !== undefined &&
    (!Array.isArray(map.features?.include) || map.features.include.length === 0)
  ) {
    throw new Error(
      "the product map must list feature globs in features.include",
    );
  }
  if (map.surface === undefined && map.features === undefined) {
    throw new Error(
      'the product map must name a provider surface file in "surface", features in features.include, or both',
    );
  }
  if (
    map.regenerate !== undefined &&
    (typeof map.regenerate !== "string" || map.regenerate.trim() === "")
  ) {
    throw new Error('the product map must give "regenerate" as a command line');
  }
}

/**
 * Reports whether an attribute with these schema flags can be set in configuration.
 * @param {string[]} flags
 * @returns {boolean}
 */
export function isConfigurable(flags) {
  return flags.some((flag) => CONFIGURABLE_FLAGS.includes(flag));
}

/**
 * Evaluates the map against the provider surface, the feature files and the test annotations.
 * Entry points no use case or workflow uses are reported only when the map includes features.
 * @param {{ map: any, surface: any, annotations: import('./annotations.js').Annotation[], features?: import('./gherkin.js').FeatureDocument[] }} input
 * @returns {{ findings: Finding[], coverage: CoverageRow[], features: import('./features.js').ProductFeature[] }}
 */
export function evaluate({ map, surface, annotations, features: docs = [] }) {
  const findings = [];
  const add = (code, subject, message, where = {}) =>
    findings.push({ code, subject, message, ...where });

  /** subject -> { kind, permutations: string[], exempt: Record<string, string> } */
  const subjects = new Map();
  for (const kind of KINDS) {
    const mapped = map[kind.key] ?? {};
    const actual = surface[kind.key] ?? {};
    for (const name of [
      ...new Set([...Object.keys(actual), ...Object.keys(mapped)]),
    ].sort()) {
      const subject = kind.prefix + name;
      if (!(name in mapped)) {
        add(
          "unmapped",
          subject,
          "is in the provider schema but not in the product map",
        );
      } else if (!(name in actual)) {
        add(
          "stale",
          subject,
          "is in the product map but not in the provider schema",
        );
      } else {
        subjects.set(
          subject,
          checkEntry(
            kind,
            subject,
            mapped[name],
            actual[name].attributes,
            map,
            add,
          ),
        );
      }
    }
  }

  const workflows = map.workflows ?? {};
  for (const [id, workflow] of Object.entries(workflows)) {
    checkWorkflow(`workflow.${id}`, workflow, subjects, add);
  }
  const features = checkFeatures(docs, subjects, add);
  if (map.features !== undefined) {
    checkUnused(features, workflows, subjects, add);
  }

  const hits = collectHits(
    annotations,
    subjects,
    workflows,
    new Set(features.map((f) => f.id)),
    add,
  );
  const coverage = [];
  for (const [subject, entry] of subjects) {
    for (const permutation of entry.permutations) {
      coverage.push(
        coverageRow(
          entry.kind,
          subject,
          permutation,
          hits.get(`${subject} ${permutation}`),
        ),
      );
    }
    for (const [permutation, reason] of Object.entries(entry.exempt)) {
      coverage.push({
        kind: entry.kind,
        subject,
        permutation,
        status: "exempt",
        tests: [],
        defects: [],
        reason,
      });
    }
  }
  for (const [id, workflow] of Object.entries(workflows)) {
    const subject = `workflow.${id}`;
    const workflowHits = hits.get(`${subject} `) ?? [];
    coverage.push(coverageRow("workflows", subject, "", workflowHits));
    if (
      workflowHits.length > 0 &&
      !workflowHits.some((hit) => hit.tier === workflow.tier)
    ) {
      add(
        "workflow-tier",
        subject,
        `is declared ${workflow.tier} but is only exercised by other tiers`,
      );
    }
  }
  coverage.push(...featureCoverage(features, hits, add));

  for (const row of coverage) {
    if (row.status === "missing") {
      add(
        UNCOVERED[row.kind] ?? "uncovered",
        row.subject,
        row.permutation
          ? `${row.permutation} has no annotated test`
          : "has no annotated test",
      );
    }
  }
  return { findings, coverage, features };
}

/** Finding codes for missing coverage rows, by row kind. */
const UNCOVERED = Object.freeze({
  workflows: "uncovered-workflow",
  usecases: "uncovered-usecase",
});

function checkEntry(kind, subject, entry, schemaAttributes, map, add) {
  if (
    typeof entry?.description !== "string" ||
    entry.description.trim() === ""
  ) {
    add("invalid-entry", subject, "needs a description");
  }
  const allowed = KIND_BEHAVIOURS[kind.key] ?? OTHER_BEHAVIOURS;
  const mappedAttributes = entry?.attributes ?? {};
  const derived = [];
  for (const attribute of [
    ...new Set([
      ...Object.keys(schemaAttributes),
      ...Object.keys(mappedAttributes),
    ]),
  ].sort()) {
    const address = `${subject}.${attribute}`;
    const behaviour = mappedAttributes[attribute];
    if (!(attribute in mappedAttributes)) {
      add(
        "unmapped-attribute",
        address,
        `is in the provider schema but not in the product map (one of: ${allowed.join(", ")})`,
      );
      continue;
    }
    if (!(attribute in schemaAttributes)) {
      add(
        "stale-attribute",
        address,
        "is in the product map but not in the provider schema",
      );
      continue;
    }
    if (!allowed.includes(behaviour)) {
      add(
        "invalid-behaviour",
        address,
        `has behaviour "${behaviour}"; expected one of: ${allowed.join(", ")}`,
      );
      continue;
    }
    const flags = schemaAttributes[attribute];
    if (BEHAVIOURS[behaviour].configurable !== isConfigurable(flags)) {
      add(
        "invalid-behaviour",
        address,
        `is "${behaviour}" but the schema marks it [${flags.join(", ")}]: ` +
          (BEHAVIOURS[behaviour].configurable
            ? "it cannot be configured"
            : "it can be configured"),
      );
      continue;
    }
    if (BEHAVIOURS[behaviour].permutation) {
      derived.push(`${BEHAVIOURS[behaviour].permutation}:${attribute}`);
    }
  }

  const base =
    map.permutations?.[kind.key] ?? DEFAULT_PERMUTATIONS[kind.key] ?? [];
  const required = [...base, ...derived];
  const exempt = {};
  for (const [permutation, reason] of Object.entries(entry?.exempt ?? {})) {
    if (!required.includes(permutation)) {
      add(
        "stale-exemption",
        subject,
        `exempts "${permutation}", which it does not require`,
      );
    } else if (typeof reason !== "string" || reason.trim() === "") {
      add(
        "invalid-entry",
        subject,
        `must give a reason for exempting "${permutation}"`,
      );
    } else {
      exempt[permutation] = reason;
    }
  }
  return {
    kind: kind.key,
    permutations: required.filter((p) => !(p in exempt)),
    exempt,
  };
}

function checkWorkflow(subject, workflow, subjects, add) {
  if (
    typeof workflow?.description !== "string" ||
    workflow.description.trim() === ""
  ) {
    add("invalid-workflow", subject, "needs a description");
  }
  if (!TIERS.includes(workflow?.tier)) {
    add(
      "invalid-workflow",
      subject,
      `has tier "${workflow?.tier}"; expected one of: ${TIERS.join(", ")}`,
    );
  }
  if (!Array.isArray(workflow?.uses) || workflow.uses.length === 0) {
    add(
      "invalid-workflow",
      subject,
      'must list the entry points it uses in "uses"',
    );
    return;
  }
  for (const used of workflow.uses) {
    if (!subjects.has(used)) {
      add(
        "invalid-workflow",
        subject,
        `uses "${used}", which is not a mapped entry point`,
      );
    }
  }
}

/**
 * Indexes annotations by `"<subject> <permutation>"` (workflows and features use an empty
 * permutation), reporting malformed annotations and ones that name unknown subjects or permutations.
 */
function collectHits(annotations, subjects, workflows, featureIds, add) {
  const hits = new Map();
  const hit = (key, annotation) => {
    if (!hits.has(key)) {
      hits.set(key, []);
    }
    hits.get(key).push(annotation);
  };
  for (const annotation of annotations) {
    const where = { file: annotation.file, line: annotation.line };
    if (annotation.error) {
      add("malformed-annotation", annotation.subject, annotation.error, where);
      continue;
    }
    if (annotation.subject.startsWith("workflow.")) {
      if (annotation.subject.slice("workflow.".length) in workflows) {
        hit(`${annotation.subject} `, annotation);
      } else {
        add(
          "unknown-subject",
          annotation.subject,
          "is not a workflow in the product map",
          where,
        );
      }
      continue;
    }
    if (annotation.subject.startsWith("feature.")) {
      if (featureIds.has(annotation.subject.slice("feature.".length))) {
        hit(`${annotation.subject} `, annotation);
      } else {
        add(
          "unknown-subject",
          annotation.subject,
          "is not a feature in the included feature files",
          where,
        );
      }
      continue;
    }
    const entry = subjects.get(annotation.subject);
    if (!entry) {
      add(
        "unknown-subject",
        annotation.subject,
        "is not a mapped entry point",
        where,
      );
      continue;
    }
    for (const permutation of annotation.permutations) {
      if (
        entry.permutations.includes(permutation) ||
        permutation in entry.exempt
      ) {
        hit(`${annotation.subject} ${permutation}`, annotation);
      } else {
        add(
          "unknown-permutation",
          annotation.subject,
          `does not require "${permutation}"`,
          where,
        );
      }
    }
  }
  return hits;
}

function coverageRow(kind, subject, permutation, annotations = []) {
  const tests = [...new Set(annotations.map((a) => a.file))].sort();
  const defects = annotations
    .filter((a) => a.knownDefect)
    .map((a) => `${a.file}:${a.line}`);
  let status = "missing";
  if (annotations.some((a) => !a.knownDefect)) {
    status = "covered";
  } else if (annotations.length > 0) {
    status = "known-defect";
  }
  return { kind, subject, permutation, status, tests, defects };
}
