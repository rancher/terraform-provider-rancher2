import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  PRODUCT_AUDIENCE,
  checkFeatures,
  checkUnused,
  featureCoverage,
} from "../lib/features.js";
import { parseFeature } from "../lib/gherkin.js";

const SUBJECTS = new Map([
  ["demo_thing", {}],
  ["data.demo_thing", {}],
]);

function collect(fn) {
  const findings = [];
  const result = fn((code, subject, message, where = {}) =>
    findings.push({ code, subject, message, ...where }),
  );
  return { result, findings };
}

function check(...texts) {
  const docs = texts.map((text, i) =>
    parseFeature(text, `features/f${i}.feature`),
  );
  return collect((add) => checkFeatures(docs, SUBJECTS, add));
}

const GOOD = `@audience:users @feature:make
Feature: Making
  I make things.

  @usecase:make-one @tier:medium @uses:demo_thing,data.demo_thing
  Rule: I make one thing

    Background:
      Given a workshop

    Scenario: It is made
      Then it exists

    @known-issue:KI-1
    Scenario: It is made twice
      Then it exists twice
`;

describe("checkFeatures", () => {
  test("builds features and use cases", () => {
    const { result, findings } = check(GOOD);
    assert.deepEqual(findings, []);
    assert.deepEqual(result, [
      {
        id: "make",
        name: "Making",
        description: "I make things.",
        audience: "users",
        file: "features/f0.feature",
        usecases: [
          {
            id: "make-one",
            name: "I make one thing",
            tier: "medium",
            uses: ["demo_thing", "data.demo_thing"],
            file: "features/f0.feature",
            line: 6,
            scenarios: [
              { name: "It is made", line: 11, knownIssue: false },
              { name: "It is made twice", line: 15, knownIssue: true },
            ],
          },
        ],
      },
    ]);
  });

  test("inherits known issues from the feature and rule", () => {
    const fromFeature = check(
      GOOD.replace("@audience:users", "@known-issue @audience:users"),
    ).result;
    const fromRule = check(
      GOOD.replace("@usecase:make-one", "@known-issue:KI-2 @usecase:make-one"),
    ).result;
    for (const features of [fromFeature, fromRule]) {
      assert.deepEqual(
        features[0].usecases[0].scenarios.map((s) => s.knownIssue),
        [true, true],
      );
    }
  });

  test("reports parse errors and skips files without a feature", () => {
    const { result, findings } = check("Given x\n");
    assert.deepEqual(result, []);
    assert.deepEqual(findings, [
      {
        code: "invalid-gherkin",
        subject: "features/f0.feature",
        message: 'expected "Feature:" before anything else',
        file: "features/f0.feature",
        line: 1,
      },
    ]);
  });

  test("reports invalid features", () => {
    const cases = [
      [
        "@audience:users\nFeature: F\n",
        [
          "invalid-feature features/f0.feature needs exactly one @feature:<id> tag",
        ],
      ],
      [
        "@audience:users @feature:\nFeature: F\n",
        ["invalid-feature feature. needs exactly one @feature:<id> tag"],
      ],
      [
        "@audience:users @feature:a @feature:b\nFeature: F\n",
        [
          "invalid-feature features/f0.feature needs exactly one @feature:<id> tag",
        ],
      ],
      [
        "@feature:a\nFeature: F\n",
        ["invalid-feature feature.a needs exactly one @audience:<who> tag"],
      ],
      [
        "@feature:a @audience:\nFeature: F\n",
        ["invalid-feature feature.a needs exactly one @audience:<who> tag"],
      ],
      [
        "@feature:a @audience:users\nFeature: F\n  Scenario: Loose\n    Given x\n",
        [
          'orphan-scenario feature.a "Loose" is not inside a Rule, so it belongs to no use case',
        ],
      ],
    ];
    for (const [text, expected] of cases) {
      const { findings } = check(text);
      assert.deepEqual(
        findings.map((f) => `${f.code} ${f.subject} ${f.message}`),
        expected,
        text,
      );
    }
  });

  test("reports a feature declared twice", () => {
    const { result, findings } = check(GOOD, GOOD);
    assert.equal(result.length, 1);
    assert.deepEqual(findings, [
      {
        code: "invalid-feature",
        subject: "feature.make",
        message: "is also declared in features/f0.feature",
        file: "features/f1.feature",
        line: 2,
      },
    ]);
  });

  test("reports a use case declared twice", () => {
    const other = GOOD.replace("@feature:make", "@feature:other");
    const { result, findings } = check(GOOD, other);
    assert.deepEqual(
      result.map((f) => f.usecases.length),
      [1, 0],
    );
    assert.deepEqual(findings, [
      {
        code: "invalid-usecase",
        subject: "usecase.make-one",
        message: "is also declared in features/f0.feature:6",
        file: "features/f1.feature",
        line: 6,
      },
    ]);
  });

  test("reports invalid use cases", () => {
    const rule = (tags, body = "    Scenario: S\n      Given x\n") =>
      `@feature:a @audience:users\nFeature: F\n  ${tags}\n  Rule: R\n${body}`;
    const cases = [
      [
        rule("@tier:medium"),
        [
          'invalid-usecase feature.a Rule "R" needs exactly one @usecase:<id> tag',
        ],
      ],
      [
        rule("@usecase: @tier:medium"),
        [
          'invalid-usecase feature.a Rule "R" needs exactly one @usecase:<id> tag',
        ],
      ],
      [
        rule("@usecase:u @uses:demo_thing"),
        [
          "invalid-usecase usecase.u needs exactly one @tier:<tier> tag, one of: small, medium, large",
        ],
      ],
      [
        rule("@usecase:u @tier:huge @uses:demo_thing"),
        [
          "invalid-usecase usecase.u needs exactly one @tier:<tier> tag, one of: small, medium, large",
        ],
      ],
      [
        rule("@usecase:u @tier:small"),
        [
          "invalid-usecase usecase.u must name the entry points it uses with @uses:<a>,<b>",
        ],
      ],
      [
        rule("@usecase:u @tier:small @uses:demo_thing,nope"),
        [
          'invalid-usecase usecase.u uses "nope", which is not a mapped entry point',
        ],
      ],
      [
        rule("@usecase:u @tier:small @uses:demo_thing", ""),
        ["invalid-usecase usecase.u has no scenarios"],
      ],
      [
        rule("@usecase:u @tier:small @uses:demo_thing", "    Scenario: S\n"),
        ['empty-scenario usecase.u "S" has no steps'],
      ],
      [
        rule(
          "@usecase:u @tier:small @uses:demo_thing",
          "    Scenario Outline: S\n      Given <x>\n",
        ),
        ['empty-scenario usecase.u "S" is an outline with no examples'],
      ],
    ];
    for (const [text, expected] of cases) {
      const { findings } = check(text);
      assert.deepEqual(
        findings.map((f) => `${f.code} ${f.subject} ${f.message}`),
        expected,
        text,
      );
    }
  });

  test("does not require other audiences to name entry points", () => {
    const text =
      "@feature:a @audience:contributors\nFeature: F\n  @usecase:u @tier:small @uses:make\n  Rule: R\n    Scenario: S\n      Given x\n";
    const { result, findings } = check(text);
    assert.deepEqual(findings, []);
    assert.deepEqual(result[0].usecases[0].uses, ["make"]);
  });

  test("counts background steps as steps", () => {
    const text =
      "@feature:a @audience:users\nFeature: F\n  Background:\n    Given x\n  @usecase:u @tier:small @uses:demo_thing\n  Rule: R\n    Scenario: S\n";
    assert.deepEqual(check(text).findings, []);
  });
});

/** A feature with one use case per tier entry, each with the given scenario known-issue flags. */
function feature(usecases) {
  return {
    id: "make",
    name: "Making",
    description: "",
    audience: PRODUCT_AUDIENCE,
    file: "features/make.feature",
    usecases: usecases.map(([id, tier, flags]) => ({
      id,
      name: id,
      tier,
      uses: ["demo_thing"],
      file: "features/make.feature",
      line: 1,
      scenarios: flags.map((knownIssue, i) => ({
        name: `s${i}`,
        line: 10 + i,
        knownIssue,
      })),
    })),
  };
}

function runner({
  knownDefect = false,
  tier = "medium",
  file = "test/bdd_test.go",
  line = 5,
} = {}) {
  return {
    file,
    line,
    tier,
    subject: "feature.make",
    permutations: [],
    knownDefect,
  };
}

describe("featureCoverage", () => {
  test("marks use cases covered, known-defect or missing", () => {
    const features = [
      feature([
        ["passing", "medium", [false, false]],
        ["partly", "medium", [false, true]],
        ["broken", "medium", [true, true]],
        ["empty", "medium", []],
      ]),
    ];
    const hits = new Map([
      ["feature.make ", [runner(), runner({ file: "test/a_test.go" })]],
    ]);
    const { result, findings } = collect((add) =>
      featureCoverage(features, hits, add),
    );
    assert.deepEqual(findings, []);
    const tests = ["test/a_test.go", "test/bdd_test.go"];
    assert.deepEqual(result, [
      {
        kind: "usecases",
        subject: "usecase.passing",
        permutation: "",
        status: "covered",
        tests,
        defects: [],
      },
      {
        kind: "usecases",
        subject: "usecase.partly",
        permutation: "",
        status: "covered",
        tests,
        defects: ["features/make.feature:11"],
      },
      {
        kind: "usecases",
        subject: "usecase.broken",
        permutation: "",
        status: "known-defect",
        tests,
        defects: ["features/make.feature:10", "features/make.feature:11"],
      },
      {
        kind: "usecases",
        subject: "usecase.empty",
        permutation: "",
        status: "covered",
        tests,
        defects: [],
      },
    ]);
  });

  test("treats a known-defect runner as a known defect", () => {
    const features = [feature([["passing", "medium", [false]]])];
    const hits = new Map([["feature.make ", [runner({ knownDefect: true })]]]);
    const { result } = collect((add) => featureCoverage(features, hits, add));
    assert.equal(result[0].status, "known-defect");
    assert.deepEqual(result[0].defects, ["test/bdd_test.go:5"]);
  });

  test("reports use cases no test of their tier runs", () => {
    const features = [feature([["big", "large", [false]]])];
    const hits = new Map([["feature.make ", [runner()]]]);
    const { result, findings } = collect((add) =>
      featureCoverage(features, hits, add),
    );
    assert.equal(result[0].status, "covered");
    assert.deepEqual(findings, [
      {
        code: "usecase-tier",
        subject: "usecase.big",
        message:
          "is declared large but feature.make is only run by other tiers",
      },
    ]);
  });

  test("leaves use cases of unrun features missing", () => {
    const { result } = collect((add) =>
      featureCoverage([feature([["u", "medium", [false]]])], new Map(), add),
    );
    assert.deepEqual(result, [
      {
        kind: "usecases",
        subject: "usecase.u",
        permutation: "",
        status: "missing",
        tests: [],
        defects: [],
      },
    ]);
  });
});

describe("checkUnused", () => {
  test("reports entry points no product use case or workflow uses", () => {
    const subjects = new Map([
      ["demo_thing", {}],
      ["data.demo_thing", {}],
      ["function.parse", {}],
      ["function.noop", {}],
    ]);
    const contributors = {
      ...feature([["tools", "small", [false]]]),
      audience: "contributors",
    };
    contributors.usecases[0].uses = ["function.noop"];
    const workflows = {
      basic: { uses: ["data.demo_thing"] },
      sketch: { uses: "x" },
      ghost: null,
    };
    const { findings } = collect((add) =>
      checkUnused(
        [feature([["u", "medium", []]]), contributors],
        workflows,
        subjects,
        add,
      ),
    );
    assert.deepEqual(findings, [
      {
        code: "unused-entry",
        subject: "function.parse",
        message: "is used by no use case or workflow",
      },
      {
        code: "unused-entry",
        subject: "function.noop",
        message: "is used by no use case or workflow",
      },
    ]);
  });
});
