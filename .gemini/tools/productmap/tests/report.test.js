import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { URL } from "node:url";
import {
  countStatuses,
  formatFindings,
  formatSummary,
  renderMatrix,
  table,
} from "../lib/report.js";

function row(subject, permutation, status, extra = {}) {
  return {
    kind: "resources",
    subject,
    permutation,
    status,
    tests: [],
    defects: [],
    ...extra,
  };
}

const COVERAGE = [
  row("thing", "create", "covered", {
    tests: ["test/a_test.go", "test/b_test.go"],
  }),
  row("thing", "drift", "covered", {
    tests: ["test/a_test.go"],
    defects: ["test/a_test.go:9"],
  }),
  row("thing", "import", "known-defect", {
    tests: ["test/a_test.go"],
    defects: ["test/a_test.go:12", "test/a_test.go:20"],
  }),
  row("thing", "destroy", "missing"),
  row("thing", "replan", "exempt", { reason: "Planned | never" }),
];

describe("formatFindings", () => {
  test("prints one finding per line, with its location when known", () => {
    assert.equal(
      formatFindings([
        { code: "unmapped", subject: "thing", message: "is not mapped" },
        {
          code: "unknown-subject",
          subject: "other",
          message: "is unknown",
          file: "test/a_test.go",
          line: 3,
        },
      ]),
      "unmapped  thing: is not mapped\nunknown-subject  other: is unknown (test/a_test.go:3)\n",
    );
    assert.equal(formatFindings([]), "");
  });
});

describe("formatSummary", () => {
  test("counts statuses and lists every known defect", () => {
    assert.deepEqual(countStatuses(COVERAGE), {
      covered: 2,
      "known-defect": 1,
      missing: 1,
      exempt: 1,
    });
    assert.equal(
      formatSummary(COVERAGE),
      [
        "product-map: 5 permutation(s): 2 covered, 1 known defect, 1 missing, 1 exempt",
        "  KNOWN DEFECT  thing drift: test/a_test.go:9 (other scenarios pass)",
        "  KNOWN DEFECT  thing import: test/a_test.go:12, test/a_test.go:20",
        "",
      ].join("\n"),
    );
  });

  test("labels workflow rows by subject alone", () => {
    const workflow = {
      ...row("workflow.basic", "", "known-defect"),
      kind: "workflows",
      defects: ["t.go:1"],
    };
    assert.match(
      formatSummary([workflow]),
      /^ {2}KNOWN DEFECT {2}workflow\.basic: t\.go:1$/m,
    );
  });
});

describe("table", () => {
  test("pads every column to its widest cell, at least three wide", () => {
    assert.equal(
      table(
        ["A", "Long header"],
        [
          ["x", "y"],
          ["wider", ""],
        ],
      ),
      [
        "| A     | Long header |",
        "| ----- | ----------- |",
        "| x     | y           |",
        "| wider |             |",
      ].join("\n"),
    );
  });
});

describe("renderMatrix", () => {
  test("renders entries, statuses and workflows", () => {
    const map = {
      resources: { thing: { description: "A thing." } },
      functions: { parse: null },
      workflows: {
        basic: {
          description: "Use a thing.",
          tier: "medium",
          uses: ["thing", "function.parse"],
        },
        sketch: { description: " ", uses: "thing" },
        ghost: null,
      },
    };
    const coverage = [
      ...COVERAGE,
      {
        ...row("function.parse", "call", "covered", {
          tests: ["test/f_test.go"],
        }),
        kind: "functions",
      },
      {
        ...row("workflow.basic", "", "covered", { tests: ["test/w_test.go"] }),
        kind: "workflows",
      },
      { ...row("workflow.sketch", "", "missing"), kind: "workflows" },
      { ...row("workflow.ghost", "", "missing"), kind: "workflows" },
    ];
    const text = renderMatrix({
      map,
      surface: { provider: "registry.terraform.io/acme/demo" },
      coverage,
      mapPath: "product-map/map.json",
      readmeLink: "../tools/productmap/README.md",
    });
    // The fixture is also checked by Prettier and markdownlint, which proves the output is stable
    // under the repository's formatters.
    assert.equal(
      text,
      fs.readFileSync(
        new URL("../testdata/matrix.md", import.meta.url),
        "utf8",
      ),
    );
  });

  test("omits the workflow section when there are none", () => {
    const text = renderMatrix({
      map: {},
      surface: { provider: "p" },
      coverage: [],
      mapPath: "m.json",
      readmeLink: "r.md",
    });
    assert.ok(!text.includes("## Workflows"));
    assert.ok(text.endsWith("| exempt       | 0     |\n"));
  });
});

describe("renderMatrix features", () => {
  test("renders a use-case table per feature", () => {
    const usecase = (id, name, scenarios) => ({
      id,
      name,
      tier: "medium",
      uses: ["thing"],
      scenarios,
    });
    const features = [
      {
        id: "make",
        name: "Making",
        description: "I make things.",
        audience: "users",
        file: "features/make.feature",
        usecases: [
          usecase("one", "I make one | thing", [{}]),
          usecase("two", "I make two", [{}, {}]),
        ],
      },
      {
        id: "bare",
        name: "Bare",
        description: "",
        audience: "users",
        file: "features/bare.feature",
        usecases: [],
      },
    ];
    const coverage = [
      {
        ...row("usecase.one", "", "covered", { tests: ["test/bdd_test.go"] }),
        kind: "usecases",
      },
      {
        ...row("usecase.two", "", "known-defect", {
          defects: ["features/make.feature:9"],
        }),
        kind: "usecases",
      },
    ];
    const text = renderMatrix({
      map: {},
      surface: { provider: "p" },
      coverage,
      features,
      mapPath: "m.json",
      readmeLink: "r.md",
    });
    const section = text.slice(text.indexOf("## Features"));
    assert.equal(
      section,
      [
        "## Features",
        "",
        "What each audience does with the product, from the Gherkin feature files. Every Rule is a use case; a use case is covered when a test of its tier runs its feature.",
        "",
        "### Making (`make`)",
        "",
        "I make things.",
        "",
        "Audience: users. Scenarios: `features/make.feature`.",
        "",
        "| Use case                   | Tier   | Uses    | Scenarios | Status       | Tests              |",
        "| -------------------------- | ------ | ------- | --------- | ------------ | ------------------ |",
        "| `one`: I make one \\| thing | medium | `thing` | 1         | covered      | `test/bdd_test.go` |",
        "| `two`: I make two          | medium | `thing` | 2         | KNOWN DEFECT |                    |",
        "",
        "### Bare (`bare`)",
        "",
        "Audience: users. Scenarios: `features/bare.feature`.",
        "",
      ].join("\n"),
    );
  });
});
