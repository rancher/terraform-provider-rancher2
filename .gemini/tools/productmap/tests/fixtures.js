/**
 * Shared fixtures for the productmap tests: a small provider schema, the surface it produces and a
 * product map that fully covers it.
 */

export const SOURCE = "acme/demo";
export const ADDRESS = "registry.terraform.io/acme/demo";

/** `terraform providers schema -json` output for a provider with one of each interesting shape. */
export const SCHEMA = Object.freeze({
  format_version: "1.0",
  provider_schemas: {
    "registry.terraform.io/hashicorp/other": {},
    [ADDRESS]: {
      provider: { block: {} },
      resource_schemas: {
        demo_thing: {
          block: {
            attributes: {
              name: { type: "string", required: true },
              size: { type: "number", optional: true, computed: true },
              id: { type: "string", computed: true },
              secret: {
                type: "string",
                optional: true,
                sensitive: true,
                write_only: true,
              },
              ports: {
                optional: true,
                nested_type: {
                  nesting_mode: "list",
                  attributes: { number: { type: "number", required: true } },
                },
              },
            },
            block_types: {
              rule: {
                nesting_mode: "list",
                block: {
                  attributes: { cidr: { type: "string", required: true } },
                },
              },
            },
          },
        },
        demo_empty: { block: {} },
      },
      data_source_schemas: {
        demo_thing: {
          block: {
            attributes: {
              name: { type: "string", required: true },
              value: { type: "string", computed: true },
            },
          },
        },
      },
      functions: {
        parse: {
          parameters: [{ name: "input" }],
          variadic_parameter: { name: "rest" },
        },
        noop: {},
      },
    },
  },
});

/** The surface `buildSurface(SCHEMA, SOURCE)` produces. */
export const SURFACE = Object.freeze({
  provider: ADDRESS,
  resources: {
    demo_empty: { attributes: {} },
    demo_thing: {
      attributes: {
        id: ["computed"],
        name: ["required"],
        ports: ["optional", "nested"],
        "ports.number": ["required"],
        rule: ["block"],
        "rule.cidr": ["required"],
        secret: ["optional", "sensitive", "write_only"],
        size: ["optional", "computed"],
      },
    },
  },
  dataSources: {
    demo_thing: { attributes: { name: ["required"], value: ["computed"] } },
  },
  ephemeralResources: {},
  listResources: {},
  actions: {},
  functions: {
    noop: { attributes: {} },
    parse: { attributes: { input: ["parameter"], rest: ["variadic"] } },
  },
});

/** A product map that maps every entry and attribute of SURFACE. */
export function fullMap() {
  return {
    provider: { source: SOURCE },
    surface: "surface.json",
    tests: { include: ["test/**/*_test.go"] },
    resources: {
      demo_empty: {
        description: "Has no attributes.",
        attributes: {},
        exempt: { import: "Nothing to import." },
      },
      demo_thing: {
        description: "A demo thing.",
        attributes: {
          id: "computed",
          name: "replace",
          ports: "update",
          "ports.number": "update",
          rule: "update",
          "rule.cidr": "update",
          secret: "update",
          size: "update",
        },
      },
    },
    dataSources: {
      demo_thing: {
        description: "Reads a demo thing.",
        attributes: { name: "input", value: "output" },
      },
    },
    functions: {
      noop: { description: "Does nothing.", attributes: {} },
      parse: {
        description: "Parses input.",
        attributes: { input: "input", rest: "input" },
      },
    },
    workflows: {
      basic: {
        description: "Create and read a thing.",
        tier: "medium",
        uses: ["demo_thing", "data.demo_thing"],
      },
    },
  };
}

const RESOURCE_PERMUTATIONS = [
  "create",
  "targeted-apply",
  "replan",
  "forced-replace",
  "drift",
  "targeted-destroy",
  "import",
  "destroy",
];

/** Annotation comments (Go syntax) that cover everything `fullMap()` requires. */
export function fullAnnotations() {
  return [
    `// product-map: demo_thing ${RESOURCE_PERMUTATIONS.join(" ")}`,
    "// product-map: demo_thing replace:name update:ports update:ports.number update:rule update:rule.cidr",
    "// product-map: demo_thing update:secret update:size",
    `// product-map: demo_empty ${RESOURCE_PERMUTATIONS.filter((p) => p !== "import").join(" ")}`,
    "// product-map: data.demo_thing read",
    "// product-map: workflow.basic",
  ].join("\n");
}
