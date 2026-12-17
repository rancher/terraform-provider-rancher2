import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseFeature } from "../lib/gherkin.js";
import {
  DEFAULT_PERMUTATIONS,
  TIERS,
  evaluate,
  isConfigurable,
  validateMapShape,
} from "../lib/map.js";
import { SURFACE, fullMap } from "./fixtures.js";

/** Builds an annotation as scanAnnotations would. */
function ann(
  subject,
  permutations = [],
  {
    knownDefect = false,
    tier = "medium",
    file = "test/a_test.go",
    line = 1,
  } = {},
) {
  return { file, line, tier, subject, permutations, knownDefect };
}

const RESOURCE = DEFAULT_PERMUTATIONS.resources;
const THING_ATTRIBUTES = [
  "replace:name",
  "update:ports",
  "update:ports.number",
  "update:rule",
  "update:rule.cidr",
];

/** Annotations that cover everything fullMap() requires. */
function fullCoverage() {
  return [
    ann("demo_thing", [
      ...RESOURCE,
      ...THING_ATTRIBUTES,
      "update:secret",
      "update:size",
    ]),
    ann(
      "demo_empty",
      RESOURCE.filter((p) => p !== "import"),
    ),
    ann("data.demo_thing", ["read"]),
    ann("workflow.basic"),
  ];
}

function codes(findings) {
  return findings.map((f) => `${f.code} ${f.subject}`);
}

describe("validateMapShape", () => {
  test("accepts a complete map", () => {
    validateMapShape(fullMap());
  });

  test("accepts a map that describes a product through its features only", () => {
    validateMapShape({
      tests: { include: ["x"] },
      features: { include: ["f"] },
      regenerate: "npm run productmap",
    });
  });

  test("rejects maps it cannot evaluate", () => {
    const cases = [
      [null, /must be a JSON object/],
      [[], /must be a JSON object/],
      ["map", /must be a JSON object/],
      [{ surface: "s" }, /tests\.include/],
      [{ surface: "s", tests: { include: [] } }, /tests\.include/],
      [
        { tests: { include: ["x"] } },
        /"surface", features in features\.include, or both/,
      ],
      [{ tests: { include: ["x"] }, surface: "" }, /"surface"/],
      [
        {
          tests: { include: ["x"] },
          features: { include: ["f"] },
          regenerate: " ",
        },
        /"regenerate"/,
      ],
      [
        {
          tests: { include: ["x"] },
          features: { include: ["f"] },
          regenerate: 1,
        },
        /"regenerate"/,
      ],
    ];
    for (const [map, message] of cases) {
      assert.throws(() => validateMapShape(map), message);
    }
  });
});

describe("isConfigurable", () => {
  test("recognizes every configurable flag", () => {
    for (const flag of [
      "required",
      "optional",
      "parameter",
      "variadic",
      "block",
    ]) {
      assert.equal(isConfigurable([flag]), true, flag);
    }
    assert.equal(isConfigurable(["computed", "sensitive"]), false);
    assert.equal(isConfigurable([]), false);
  });
});

describe("evaluate", () => {
  test("passes a fully mapped and covered provider", () => {
    const { findings, coverage } = evaluate({
      map: fullMap(),
      surface: SURFACE,
      annotations: fullCoverage(),
    });
    assert.deepEqual(findings, []);
    assert.equal(TIERS.length, 3);
    const byStatus = Object.groupBy(coverage, (row) => row.status);
    assert.deepEqual(Object.keys(byStatus).sort(), ["covered", "exempt"]);
    assert.deepEqual(byStatus.exempt, [
      {
        kind: "resources",
        subject: "demo_empty",
        permutation: "import",
        status: "exempt",
        tests: [],
        defects: [],
        reason: "Nothing to import.",
      },
    ]);
    // Base permutations first, then one per update/replace attribute in attribute order.
    assert.deepEqual(
      coverage
        .filter((row) => row.subject === "demo_thing")
        .map((row) => row.permutation),
      [...RESOURCE, ...THING_ATTRIBUTES, "update:secret", "update:size"],
    );
    assert.deepEqual(coverage.at(-1), {
      kind: "workflows",
      subject: "workflow.basic",
      permutation: "",
      status: "covered",
      tests: ["test/a_test.go"],
      defects: [],
    });
  });

  test("derives the status of each permutation from its annotations", () => {
    const annotations = [
      ...fullCoverage().filter((a) => a.subject !== "demo_thing"),
      ann("demo_thing", ["create"], { file: "test/b_test.go" }),
      ann("demo_thing", ["create"], { file: "test/a_test.go" }),
      ann("demo_thing", ["create", "drift"], {
        knownDefect: true,
        file: "test/c_test.go",
        line: 7,
      }),
      ann("demo_thing", ["import"], { knownDefect: true, line: 9 }),
      ann("demo_empty", ["import"], { file: "test/d_test.go" }),
    ];
    const { findings, coverage } = evaluate({
      map: fullMap(),
      surface: SURFACE,
      annotations,
    });
    const row = (subject, permutation) =>
      coverage.find(
        (r) => r.subject === subject && r.permutation === permutation,
      );
    assert.deepEqual(row("demo_thing", "create"), {
      kind: "resources",
      subject: "demo_thing",
      permutation: "create",
      status: "covered",
      tests: ["test/a_test.go", "test/b_test.go", "test/c_test.go"],
      defects: ["test/c_test.go:7"],
    });
    assert.equal(row("demo_thing", "drift").status, "known-defect");
    assert.deepEqual(row("demo_thing", "import").defects, ["test/a_test.go:9"]);
    assert.equal(row("demo_thing", "replan").status, "missing");
    // Annotating an exempt permutation is allowed; the row stays exempt.
    assert.equal(row("demo_empty", "import").status, "exempt");
    assert.ok(codes(findings).includes("uncovered demo_thing"));
    assert.ok(!codes(findings).includes("uncovered demo_empty"));
  });

  test("reports schema entries and attributes that the map does not match", () => {
    const map = fullMap();
    map.resources.demo_stale = { description: "Gone.", attributes: {} };
    delete map.dataSources.demo_thing;
    delete map.resources.demo_thing.attributes.size;
    map.resources.demo_thing.attributes.weight = "update";
    map.resources.demo_thing.attributes.name = "input";
    map.resources.demo_thing.attributes.id = "update";
    map.resources.demo_thing.attributes.secret = "computed";
    map.functions.parse.attributes.rest = "update";
    map.workflows.basic.uses = ["demo_thing"];
    const { findings } = evaluate({ map, surface: SURFACE, annotations: [] });
    const byCode = (code) =>
      findings
        .filter((f) => f.code === code)
        .map((f) => [f.subject, f.message]);
    assert.deepEqual(byCode("unmapped"), [
      [
        "data.demo_thing",
        "is in the provider schema but not in the product map",
      ],
    ]);
    assert.deepEqual(byCode("stale"), [
      ["demo_stale", "is in the product map but not in the provider schema"],
    ]);
    assert.deepEqual(byCode("unmapped-attribute"), [
      [
        "demo_thing.size",
        "is in the provider schema but not in the product map (one of: update, replace, computed)",
      ],
    ]);
    assert.deepEqual(byCode("stale-attribute"), [
      [
        "demo_thing.weight",
        "is in the product map but not in the provider schema",
      ],
    ]);
    assert.deepEqual(byCode("invalid-behaviour"), [
      [
        "demo_thing.id",
        'is "update" but the schema marks it [computed]: it cannot be configured',
      ],
      [
        "demo_thing.name",
        'has behaviour "input"; expected one of: update, replace, computed',
      ],
      [
        "demo_thing.secret",
        'is "computed" but the schema marks it [optional, sensitive, write_only]: it can be configured',
      ],
      [
        "function.parse.rest",
        'has behaviour "update"; expected one of: input, output',
      ],
    ]);
  });

  test("reports invalid entries, exemptions and workflows", () => {
    const map = fullMap();
    map.resources.demo_empty = null;
    map.resources.demo_thing.description = " ";
    map.resources.demo_thing.exempt = {
      import: "",
      "update:weight": "Not a permutation.",
    };
    map.workflows = {
      nothing: null,
      typo: {
        description: "Uses an unknown entry.",
        tier: "huge",
        uses: ["demo_thing", "demo_missing"],
      },
      empty: { description: "Uses nothing.", tier: "small", uses: [] },
    };
    const { findings } = evaluate({ map, surface: SURFACE, annotations: [] });
    const byCode = (code) =>
      findings
        .filter((f) => f.code === code)
        .map((f) => [f.subject, f.message]);
    assert.deepEqual(byCode("invalid-entry"), [
      ["demo_empty", "needs a description"],
      ["demo_thing", "needs a description"],
      ["demo_thing", 'must give a reason for exempting "import"'],
    ]);
    assert.deepEqual(byCode("stale-exemption"), [
      ["demo_thing", 'exempts "update:weight", which it does not require'],
    ]);
    assert.deepEqual(byCode("invalid-workflow"), [
      ["workflow.nothing", "needs a description"],
      [
        "workflow.nothing",
        'has tier "undefined"; expected one of: small, medium, large',
      ],
      ["workflow.nothing", 'must list the entry points it uses in "uses"'],
      [
        "workflow.typo",
        'has tier "huge"; expected one of: small, medium, large',
      ],
      [
        "workflow.typo",
        'uses "demo_missing", which is not a mapped entry point',
      ],
      ["workflow.empty", 'must list the entry points it uses in "uses"'],
    ]);
    assert.deepEqual(
      byCode("uncovered-workflow").map(([subject]) => subject),
      ["workflow.nothing", "workflow.typo", "workflow.empty"],
    );
  });

  test("reports annotations that do not match the map", () => {
    const where = { file: "test/x_test.go", line: 4 };
    const annotations = [
      ...fullCoverage(),
      { ...ann("demo_thing", [], where), error: "names no permutation" },
      ann("workflow.unknown", [], where),
      ann("demo_missing", ["create"], where),
      ann("demo_thing", ["update:id"], where),
    ];
    const { findings } = evaluate({
      map: fullMap(),
      surface: SURFACE,
      annotations,
    });
    assert.deepEqual(findings, [
      {
        code: "malformed-annotation",
        subject: "demo_thing",
        message: "names no permutation",
        ...where,
      },
      {
        code: "unknown-subject",
        subject: "workflow.unknown",
        message: "is not a workflow in the product map",
        ...where,
      },
      {
        code: "unknown-subject",
        subject: "demo_missing",
        message: "is not a mapped entry point",
        ...where,
      },
      {
        code: "unknown-permutation",
        subject: "demo_thing",
        message: 'does not require "update:id"',
        ...where,
      },
    ]);
  });

  test("requires a workflow to be exercised at its declared tier", () => {
    const annotations = fullCoverage().map((a) =>
      a.subject === "workflow.basic" ? { ...a, tier: "small" } : a,
    );
    const { findings } = evaluate({
      map: fullMap(),
      surface: SURFACE,
      annotations,
    });
    assert.deepEqual(findings, [
      {
        code: "workflow-tier",
        subject: "workflow.basic",
        message: "is declared medium but is only exercised by other tiers",
      },
    ]);
  });

  test("honours per-kind permutation overrides and missing sections", () => {
    const map = {
      ...fullMap(),
      permutations: { resources: ["create"], functions: ["call"] },
    };
    delete map.workflows;
    const surface = { ...SURFACE };
    delete surface.actions;
    const annotations = [
      ann("demo_thing", [
        "create",
        ...THING_ATTRIBUTES,
        "update:secret",
        "update:size",
      ]),
      ann("demo_empty", ["create"]),
      ann("data.demo_thing", ["read"]),
      ann("function.noop", ["call"]),
    ];
    const { findings } = evaluate({ map, surface, annotations });
    assert.deepEqual(findings, [
      // demo_empty exempts import, which the override no longer requires.
      {
        code: "stale-exemption",
        subject: "demo_empty",
        message: 'exempts "import", which it does not require',
      },
      {
        code: "uncovered",
        subject: "function.parse",
        message: "call has no annotated test",
      },
    ]);
  });
});

describe("evaluate with features", () => {
  const FEATURE = parseFeature(
    [
      "@audience:users @feature:make",
      "Feature: Making",
      "  @usecase:make-one @tier:medium @uses:demo_thing,data.demo_thing",
      "  Rule: I make one thing",
      "    Scenario: It is made",
      "      Then it exists",
      "",
    ].join("\n"),
    "features/make.feature",
  );

  function featureMap() {
    return { ...fullMap(), features: { include: ["features/**/*.feature"] } };
  }

  test("covers use cases whose feature a test runs", () => {
    const annotations = [...fullCoverage(), ann("feature.make")];
    const { findings, coverage, features } = evaluate({
      map: featureMap(),
      surface: SURFACE,
      annotations,
      features: [FEATURE],
    });
    assert.deepEqual(codes(findings), [
      "unused-entry demo_empty",
      "unused-entry function.noop",
      "unused-entry function.parse",
    ]);
    assert.deepEqual(coverage.at(-1), {
      kind: "usecases",
      subject: "usecase.make-one",
      permutation: "",
      status: "covered",
      tests: ["test/a_test.go"],
      defects: [],
    });
    assert.deepEqual(
      features.map((f) => f.id),
      ["make"],
    );
  });

  test("reports use cases no test runs and unknown feature annotations", () => {
    const annotations = [
      ...fullCoverage(),
      ann("feature.ghost", [], { line: 4 }),
    ];
    const { findings } = evaluate({
      map: fullMap(),
      surface: SURFACE,
      annotations,
      features: [FEATURE],
    });
    assert.deepEqual(findings, [
      {
        code: "unknown-subject",
        subject: "feature.ghost",
        message: "is not a feature in the included feature files",
        file: "test/a_test.go",
        line: 4,
      },
      {
        code: "uncovered-usecase",
        subject: "usecase.make-one",
        message: "has no annotated test",
      },
    ]);
  });

  test("requires feature globs when the map includes features", () => {
    validateMapShape(featureMap());
    for (const features of [null, {}, { include: [] }, { include: "x" }]) {
      assert.throws(
        () => validateMapShape({ ...fullMap(), features }),
        /features\.include/,
      );
    }
  });
});
