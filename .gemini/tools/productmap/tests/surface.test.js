import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  KINDS,
  blockAttributes,
  buildSurface,
  diffSurfaces,
  findProvider,
  functionAttributes,
  serializeSurface,
} from "../lib/surface.js";
import { ADDRESS, SCHEMA, SOURCE, SURFACE } from "./fixtures.js";

describe("buildSurface", () => {
  test("normalizes every kind of entry point", () => {
    assert.deepEqual(buildSurface(SCHEMA, SOURCE), SURFACE);
    assert.deepEqual(buildSurface(SCHEMA, ADDRESS), SURFACE);
  });

  test("lists every kind, with its address prefix", () => {
    assert.deepEqual(
      KINDS.map((kind) => [kind.key, kind.prefix]),
      [
        ["resources", ""],
        ["dataSources", "data."],
        ["ephemeralResources", "ephemeral."],
        ["listResources", "list."],
        ["actions", "action."],
        ["functions", "function."],
      ],
    );
  });

  test("rejects output without provider schemas", () => {
    for (const schema of [undefined, {}, { provider_schemas: "nope" }]) {
      assert.throws(
        () => buildSurface(schema, SOURCE),
        /no provider_schemas object/,
      );
    }
  });
});

describe("findProvider", () => {
  test("matches the full address or a source suffix", () => {
    assert.equal(findProvider(["a/b", ADDRESS], ADDRESS), ADDRESS);
    assert.equal(findProvider(["a/b", ADDRESS], SOURCE), ADDRESS);
  });

  test("names the providers it found when there is no match", () => {
    assert.throws(
      () => findProvider(["a/b", "c/d"], SOURCE),
      /provider "acme\/demo" is not in the schema \(found: a\/b, c\/d\)/,
    );
    assert.throws(() => findProvider([], SOURCE), /\(found: none\)/);
  });
});

describe("attributes", () => {
  test("a missing block has no attributes", () => {
    assert.deepEqual(blockAttributes(undefined), {});
  });

  test("a function without parameters has no attributes", () => {
    assert.deepEqual(functionAttributes(undefined), {});
    assert.deepEqual(
      functionAttributes({ parameters: [{ name: "b" }, { name: "a" }] }),
      {
        a: ["parameter"],
        b: ["parameter"],
      },
    );
  });
});

describe("serializeSurface", () => {
  test("lays JSON out the way Prettier does", () => {
    const text = serializeSurface({
      provider: "p",
      resources: {
        r: { attributes: { short: ["optional", "computed"], none: [] } },
      },
      dataSources: {},
      mixed: [1, null, { a: true }],
      long: Array.from({ length: 12 }, (_, i) => `flag-number-${i}`),
    });
    assert.equal(
      text,
      [
        "{",
        '  "provider": "p",',
        '  "resources": {',
        '    "r": {',
        '      "attributes": {',
        '        "short": ["optional", "computed"],',
        '        "none": []',
        "      }",
        "    }",
        "  },",
        '  "dataSources": {},',
        '  "mixed": [',
        "    1,",
        "    null,",
        "    {",
        '      "a": true',
        "    }",
        "  ],",
        '  "long": [',
        ...Array.from(
          { length: 12 },
          (_, i) => `    "flag-number-${i}"${i < 11 ? "," : ""}`,
        ),
        "  ]",
        "}",
        "",
      ].join("\n"),
    );
    assert.deepEqual(JSON.parse(text).long.length, 12);
  });

  test("counts the trailing comma against the line width", () => {
    // `  "a": ["<109 characters>"]` is exactly 120 columns, so it fits only without a comma.
    const item = "x".repeat(109);
    const lines = serializeSurface({ a: [item], b: [item] }).split("\n");
    assert.deepEqual(lines, [
      "{",
      '  "a": [',
      `    "${item}"`,
      "  ],",
      `  "b": ["${item}"]`,
      "}",
      "",
    ]);
    assert.equal(lines[4].length, 120);
  });

  test("round-trips a surface", () => {
    assert.deepEqual(JSON.parse(serializeSurface(SURFACE)), SURFACE);
  });
});

describe("diffSurfaces", () => {
  test("is empty for equivalent surfaces", () => {
    assert.deepEqual(
      diffSurfaces(SURFACE, JSON.parse(JSON.stringify(SURFACE))),
      [],
    );
  });

  test("describes every kind of change", () => {
    const before = {
      provider: "old",
      resources: {
        gone: { attributes: {} },
        kept: {
          attributes: {
            removed: ["optional"],
            changed: ["optional"],
            same: ["required"],
          },
        },
      },
    };
    const after = {
      provider: "new",
      resources: {
        kept: {
          attributes: {
            added: ["computed"],
            changed: ["required"],
            same: ["required"],
          },
        },
      },
      dataSources: { fresh: { attributes: {} } },
    };
    assert.deepEqual(diffSurfaces(before, after), [
      "provider: old -> new",
      "removed gone",
      "added kept.added",
      "changed kept.changed: [optional] -> [required]",
      "removed kept.removed",
      "added data.fresh",
    ]);
  });
});
