/**
 * The product surface: every user-facing entry point a terraform provider exposes, normalized from
 * `terraform providers schema -json` into a stable, sorted, diff-friendly shape.
 */

/**
 * Kinds of provider entry points, the schema key each comes from, and the address prefix terraform
 * uses for it (resources have none: `file_local`, `data.file_local`, `ephemeral.x`, ...).
 */
export const KINDS = Object.freeze([
  Object.freeze({
    key: "resources",
    schemaKey: "resource_schemas",
    prefix: "",
  }),
  Object.freeze({
    key: "dataSources",
    schemaKey: "data_source_schemas",
    prefix: "data.",
  }),
  Object.freeze({
    key: "ephemeralResources",
    schemaKey: "ephemeral_resource_schemas",
    prefix: "ephemeral.",
  }),
  Object.freeze({
    key: "listResources",
    schemaKey: "list_resource_schemas",
    prefix: "list.",
  }),
  Object.freeze({
    key: "actions",
    schemaKey: "action_schemas",
    prefix: "action.",
  }),
  Object.freeze({
    key: "functions",
    schemaKey: "functions",
    prefix: "function.",
  }),
]);

const ATTRIBUTE_FLAGS = Object.freeze([
  "required",
  "optional",
  "computed",
  "sensitive",
  "write_only",
]);

/**
 * @typedef {{ attributes: Record<string, string[]> }} SurfaceEntry
 * @typedef {{ provider: string } & Record<string, Record<string, SurfaceEntry> | string>} Surface
 */

/**
 * Builds the surface of one provider from the output of `terraform providers schema -json`.
 * @param {any} schemaJson - Parsed schema JSON
 * @param {string} source - Provider source, e.g. `rancher/file` or `registry.terraform.io/rancher/file`
 * @returns {Surface}
 */
export function buildSurface(schemaJson, source) {
  const schemas = schemaJson?.provider_schemas;
  if (!schemas || typeof schemas !== "object") {
    throw new Error("the schema JSON has no provider_schemas object");
  }
  const address = findProvider(Object.keys(schemas), source);
  const provider = schemas[address];
  const surface = { provider: address };
  for (const kind of KINDS) {
    const entries = provider[kind.schemaKey] ?? {};
    surface[kind.key] = Object.fromEntries(
      Object.keys(entries)
        .sort()
        .map((name) => [
          name,
          {
            attributes:
              kind.key === "functions"
                ? functionAttributes(entries[name])
                : blockAttributes(entries[name].block),
          },
        ]),
    );
  }
  return surface;
}

/**
 * Finds the schema key for a provider source. `rancher/file` matches `registry.terraform.io/rancher/file`.
 * @param {string[]} addresses
 * @param {string} source
 * @returns {string}
 */
export function findProvider(addresses, source) {
  const match = addresses.find(
    (address) => address === source || address.endsWith(`/${source}`),
  );
  if (!match) {
    throw new Error(
      `provider "${source}" is not in the schema (found: ${addresses.join(", ") || "none"})`,
    );
  }
  return match;
}

/**
 * Flattens a schema block into `name -> flags`. Nested blocks and nested attribute types are
 * flattened with dotted names (`rule.port`), and the container itself is listed with a `block` or
 * `nested` flag so that adding or removing it is visible.
 * @param {any} block
 * @param {string} [prefix]
 * @returns {Record<string, string[]>}
 */
export function blockAttributes(block, prefix = "") {
  const out = {};
  for (const [name, attribute] of Object.entries(block?.attributes ?? {})) {
    const flags = ATTRIBUTE_FLAGS.filter((flag) => attribute[flag] === true);
    if (attribute.nested_type) {
      out[prefix + name] = [...flags, "nested"];
      Object.assign(
        out,
        blockAttributes(attribute.nested_type, `${prefix}${name}.`),
      );
    } else {
      out[prefix + name] = flags;
    }
  }
  for (const [name, nested] of Object.entries(block?.block_types ?? {})) {
    out[prefix + name] = ["block"];
    Object.assign(out, blockAttributes(nested.block, `${prefix}${name}.`));
  }
  return sortObject(out);
}

/**
 * Lists a provider function's parameters as attributes.
 * @param {any} fn
 * @returns {Record<string, string[]>}
 */
export function functionAttributes(fn) {
  const out = {};
  for (const parameter of fn?.parameters ?? []) {
    out[parameter.name] = ["parameter"];
  }
  if (fn?.variadic_parameter) {
    out[fn.variadic_parameter.name] = ["variadic"];
  }
  return sortObject(out);
}

/** Line width of the repository's Prettier configuration. */
const PRINT_WIDTH = 120;

/**
 * Serializes a surface for committing: two-space JSON with a trailing newline, laid out the way
 * Prettier lays it out (arrays of scalars that fit on their line are printed inline) so the
 * committed file is stable under `prettier --check`.
 * @param {Surface} surface
 * @returns {string}
 */
export function serializeSurface(surface) {
  return `${toJson(surface, 0, 0, 0)}\n`;
}

/**
 * @param {any} value
 * @param {number} indent - Indentation of the line the value starts on
 * @param {number} column - Column the value starts at
 * @param {number} trailing - Characters that follow the value on its line
 * @returns {string}
 */
function toJson(value, indent, column, trailing) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  const entries = Array.isArray(value)
    ? value.map((item) => ["", item])
    : Object.entries(value);
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  if (entries.length === 0) {
    return open + close;
  }
  if (
    Array.isArray(value) &&
    value.every((item) => item === null || typeof item !== "object")
  ) {
    const inline = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
    if (column + inline.length + trailing <= PRINT_WIDTH) {
      return inline;
    }
  }
  const pad = " ".repeat(indent + 2);
  const lines = entries.map(([key, item], i) => {
    const head = `${pad}${Array.isArray(value) ? "" : `${JSON.stringify(key)}: `}`;
    const comma = i < entries.length - 1 ? "," : "";
    return `${head}${toJson(item, indent + 2, head.length, comma.length)}${comma}`;
  });
  return `${open}\n${lines.join("\n")}\n${" ".repeat(indent)}${close}`;
}

/**
 * Describes how two surfaces differ, one line per added, removed or changed entry or attribute.
 * @param {Surface} committed
 * @param {Surface} current
 * @returns {string[]} Empty when the surfaces are equivalent
 */
export function diffSurfaces(committed, current) {
  const lines = [];
  if (committed.provider !== current.provider) {
    lines.push(`provider: ${committed.provider} -> ${current.provider}`);
  }
  for (const kind of KINDS) {
    const before = committed[kind.key] ?? {};
    const after = current[kind.key] ?? {};
    for (const name of unionKeys(before, after)) {
      const subject = kind.prefix + name;
      if (!(name in after)) {
        lines.push(`removed ${subject}`);
        continue;
      }
      if (!(name in before)) {
        lines.push(`added ${subject}`);
        continue;
      }
      const a = before[name].attributes;
      const b = after[name].attributes;
      for (const attribute of unionKeys(a, b)) {
        if (!(attribute in b)) {
          lines.push(`removed ${subject}.${attribute}`);
        } else if (!(attribute in a)) {
          lines.push(`added ${subject}.${attribute}`);
        } else if (a[attribute].join(",") !== b[attribute].join(",")) {
          lines.push(
            `changed ${subject}.${attribute}: [${a[attribute].join(", ")}] -> [${b[attribute].join(", ")}]`,
          );
        }
      }
    }
  }
  return lines;
}

function unionKeys(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
}

function sortObject(object) {
  return Object.fromEntries(
    Object.keys(object)
      .sort()
      .map((key) => [key, object[key]]),
  );
}
