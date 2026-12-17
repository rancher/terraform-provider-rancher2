#!/usr/bin/env node
import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  getGhCliOctokit,
  getRepoDetails,
  isMainModule,
  parseRepoSpec,
  parseScopeMessage,
  sys,
} from "./auth.js";

const READ_ONLY_ERROR =
  "Only read-only queries are allowed; mutations and subscriptions are rejected. " +
  "Use the dedicated skill scripts for changes, or ask the user.";

const PUNCTUATORS = new Set([
  "!",
  "$",
  "&",
  "(",
  ")",
  ":",
  "=",
  "@",
  "[",
  "]",
  "{",
  "}",
  "|",
]);
const OPENERS = { "(": ")", "[": "]", "{": "}" };
const CLOSERS = new Set([")", "]", "}"]);
const NAME_RE = /[_A-Za-z][_0-9A-Za-z]*/y;
const NUMBER_RE = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const FIELD_KEY_RE = /^[_A-Za-z][_0-9A-Za-z]*(\[\])?$/;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Splits a GraphQL document into tokens. Comments, whitespace, and commas are
 * skipped; string and block-string contents are reduced to a single `string`
 * token so keywords inside them are never mistaken for operations.
 * @param {string} source
 * @param {{quoteTokens?: boolean}} [options] - quoteTokens: false reports an unexpected
 *   character by position instead of quoting it
 * @returns {Array<{type: 'name'|'punct'|'number'|'string', value?: string}>}
 */
export function tokenizeGraphql(source, { quoteTokens = true } = {}) {
  const tokens = [];
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i];
    if (ch === "#") {
      while (i < n && source[i] !== "\n" && source[i] !== "\r") {
        i++;
      }
      continue;
    }
    if (ch === "," || ch === "\uFEFF" || /\s/.test(ch)) {
      i++;
      continue;
    }
    if (source.startsWith('"""', i)) {
      let j = i + 3;
      let closed = false;
      while (j < n) {
        if (source.startsWith('\\"""', j)) {
          j += 4;
        } else if (source.startsWith('"""', j)) {
          closed = true;
          j += 3;
          break;
        } else {
          j++;
        }
      }
      if (!closed) {
        throw new Error("Unterminated block string in the query.");
      }
      tokens.push({ type: "string" });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const c = source[j];
        if (c === "\\") {
          j += 2;
        } else if (c === '"') {
          closed = true;
          j++;
          break;
        } else if (c === "\n" || c === "\r") {
          break;
        } else {
          j++;
        }
      }
      if (!closed) {
        throw new Error("Unterminated string in the query.");
      }
      tokens.push({ type: "string" });
      i = j;
      continue;
    }
    if (source.startsWith("...", i)) {
      tokens.push({ type: "punct", value: "..." });
      i += 3;
      continue;
    }
    if (PUNCTUATORS.has(ch)) {
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }
    NAME_RE.lastIndex = i;
    const name = NAME_RE.exec(source);
    if (name) {
      tokens.push({ type: "name", value: name[0] });
      i += name[0].length;
      continue;
    }
    NUMBER_RE.lastIndex = i;
    const number = NUMBER_RE.exec(source);
    if (number) {
      tokens.push({ type: "number", value: number[0] });
      i += number[0].length;
      continue;
    }
    throw new Error(
      quoteTokens
        ? `Unexpected character '${ch}' in the query.`
        : `Unexpected character at offset ${i} in the query.`,
    );
  }
  return tokens;
}

/**
 * Throws unless every top-level definition in the document is a query (named
 * or shorthand `{ ... }`) or a fragment. Mutations, subscriptions, and
 * anything else at the top level are rejected before the request is sent.
 * @param {string} query
 * @param {{quoteTokens?: boolean}} [options] - quoteTokens: false keeps names and numbers out of
 *   error messages, so a query file that holds a secret instead of a query is not printed
 */
export function assertReadOnly(query, { quoteTokens = true } = {}) {
  const tokens = tokenizeGraphql(String(query ?? ""), { quoteTokens });
  if (tokens.length === 0) {
    throw new Error("The query is empty.");
  }

  let i = 0;
  while (i < tokens.length) {
    const first = tokens[i];
    if (
      first.type === "name" &&
      (first.value === "mutation" || first.value === "subscription")
    ) {
      throw new Error(READ_ONLY_ERROR);
    }
    const isShorthand = first.type === "punct" && first.value === "{";
    const isQueryOrFragment =
      first.type === "name" &&
      (first.value === "query" || first.value === "fragment");
    if (!isShorthand && !isQueryOrFragment) {
      const shown =
        first.type === "punct" || quoteTokens
          ? (first.value ?? first.type)
          : first.type;
      throw new Error(
        `Unexpected '${shown}' at the top level of the query; expected 'query', 'fragment', or '{'.`,
      );
    }

    // Consume the definition up to the end of its top-level selection set. Brackets in
    // variable definitions, default values, and directive arguments are balanced too.
    const stack = [];
    let inSelection = false;
    let done = false;
    for (; i < tokens.length; i++) {
      const value = tokens[i].type === "punct" ? tokens[i].value : null;
      if (value && OPENERS[value]) {
        if (value === "{" && stack.length === 0) {
          inSelection = true;
        }
        stack.push(value);
      } else if (value && CLOSERS.has(value)) {
        const opener = stack.pop();
        if (!opener || OPENERS[opener] !== value) {
          throw new Error(`Unbalanced '${value}' in the query.`);
        }
        if (inSelection && stack.length === 0) {
          i++;
          done = true;
          break;
        }
      }
    }
    if (!done) {
      throw new Error(
        "Incomplete query: a selection set is missing or a bracket is not closed.",
      );
    }
  }
}

/**
 * A placeholder that `gh api graphql` fills in from the current repository anywhere in a `-F`
 * value (`{owner}`, or `repo:{owner}/{repo}`). Global: use it only with matchAll/replace.
 */
export const PLACEHOLDER_RE = /\{(owner|repo|branch)\}/g;

/**
 * Lists the gh placeholders (`{owner}`, `{repo}`, `{branch}`) used in `-F` values. The
 * `query` and `operationName` values are skipped: buildVariables never fills placeholders in
 * them, so a `{repo}` inside query text must not trigger repository detection.
 * @param {string[]} [fields] - The `-F key=value` pairs
 * @returns {string[]} Placeholder names, without duplicates
 */
export function usedPlaceholders(fields = []) {
  const names = new Set();
  for (const pair of fields) {
    const eq = pair.indexOf("=");
    const key = pair.slice(0, Math.max(eq, 0));
    // A pair without a key is left for buildVariables to reject with the key=value error
    if (eq <= 0 || key === "query" || key === "operationName") {
      continue;
    }
    for (const match of pair
      .slice(pair.indexOf("=") + 1)
      .matchAll(PLACEHOLDER_RE)) {
      names.add(match[1]);
    }
  }
  return [...names];
}

/**
 * Finds the values for gh placeholders: owner and repo from the same repository detection the
 * other scripts use (-R/--repo, then GH_REPO, then the upstream, directory, and origin
 * remotes), and branch from the checked-out branch.
 * @param {string[]} names - Placeholder names to resolve
 * @param {{getRepo?: Function, repo?: string}} [deps] - `repo` is the -R/--repo value; getRepo is injected for tests
 * @returns {Promise<Record<string, string>>}
 */
export async function resolvePlaceholders(
  names,
  { getRepo = getRepoDetails, repo: repoOption } = {},
) {
  const values = {};
  if (names.includes("owner") || names.includes("repo")) {
    const { owner, repo } = await getRepo(repoOption);
    values.owner = owner;
    values.repo = repo;
  }
  if (names.includes("branch")) {
    const { stdout } = await sys.execFileAsync("git", [
      "branch",
      "--show-current",
    ]);
    values.branch = stdout.trim();
    if (!values.branch) {
      throw new Error(
        "The {branch} placeholder needs a checked-out branch. Pass -F branch=<name> instead.",
      );
    }
  }
  return values;
}

/**
 * Converts a `-F key=value` value like `gh api graphql` does: true, false,
 * null, and integers become typed values. A value containing `{owner}`, `{repo}`,
 * or `{branch}` is a string with each placeholder replaced from `placeholders`. Other values
 * that are valid JSON arrays or objects are parsed (for list and input-object variables); a
 * value such as `[WIP] fix` that starts with `[` or `{` but is not valid JSON stays a string,
 * as `gh api -F` sends it. Everything else stays a string.
 * @param {string} value
 * @param {string} [key] - Field name used in error messages
 * @param {Record<string, string>} [placeholders] - Values for gh placeholders
 * @returns {unknown}
 */
export function coerceFieldValue(value, key = "field", placeholders = {}) {
  if (/\{(owner|repo|branch)\}/.test(value)) {
    // A string even when it starts with '{', so '{owner}/{repo}' is not read as JSON
    return value.replace(PLACEHOLDER_RE, (_, name) => {
      const filled = placeholders[name];
      if (filled === undefined) {
        throw new Error(`No value for the {${name}} placeholder in -F ${key}.`);
      }
      return filled;
    });
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  if (value === "null") {
    return null;
  }
  if (/^-?\d+$/.test(value)) {
    // Keep integers exact: one beyond Number's safe range stays a string rather than losing
    // digits (gh api -F would send it as an int64 number instead)
    return Number.isSafeInteger(Number(value)) ? Number(value) : value;
  }
  if (/^[[{]/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      // Not JSON, so it is a plain string, as gh sends it
    }
  }
  return value;
}

/**
 * Splits `key=value` at the first '='.
 * @param {string} pair
 * @param {string} flag - '-f' or '-F', for error messages
 * @returns {{key: string, value: string}}
 */
function splitField(pair, flag) {
  const eq = pair.indexOf("=");
  const key = eq > 0 ? pair.slice(0, eq) : "";
  if (!key || !FIELD_KEY_RE.test(key)) {
    throw new Error(
      `Invalid ${flag} '${pair}'. Expected key=value with a GraphQL variable name as the key.`,
    );
  }
  return { key, value: pair.slice(eq + 1) };
}

/**
 * Builds the request from `-f` (raw string) and `-F` (typed) fields. The
 * `query` and `operationName` keys set the query and operation name, as with
 * `gh api graphql`; `-F query=@file` reads the query from a file. A key ending
 * in `[]` collects repeated values into a list. `orderedFields` gives the
 * `-f`/`-F` pairs in command-line order, so a list mixing both keeps that
 * order as gh does; without it, `rawFields` come before `fields`.
 * @param {{rawFields?: string[], fields?: string[], orderedFields?: Array<{typed: boolean, pair: string}>,
 *   placeholders?: Record<string, string>}} params
 * @returns {{query?: string, queryFile?: string, operationName?: string, variables: object}}
 */
export function buildVariables({
  rawFields = [],
  fields = [],
  orderedFields,
  placeholders = {},
}) {
  const result = { variables: {} };
  const ordered = orderedFields || [
    ...rawFields.map((pair) => ({ typed: false, pair })),
    ...fields.map((pair) => ({ typed: true, pair })),
  ];
  const entries = ordered.map(({ typed, pair }) => ({
    ...splitField(pair, typed ? "-F" : "-f"),
    typed,
  }));
  for (const { key, value, typed } of entries) {
    if (key === "query") {
      if (result.query !== undefined || result.queryFile !== undefined) {
        throw new Error("The query was given more than once.");
      }
      if (typed && value.startsWith("@")) {
        result.queryFile = value.slice(1);
      } else {
        result.query = value;
      }
      continue;
    }
    if (key === "operationName") {
      if (result.operationName !== undefined) {
        throw new Error("The operationName was given more than once.");
      }
      result.operationName = value;
      continue;
    }
    if (typed && value.startsWith("@")) {
      throw new Error(
        `Reading -F ${key} from a file is only supported for the query (-F query=@file).`,
      );
    }
    const coerced = typed ? coerceFieldValue(value, key, placeholders) : value;
    if (key.endsWith("[]")) {
      const name = key.slice(0, -2);
      if (name in result.variables && !Array.isArray(result.variables[name])) {
        throw new Error(`Variable '${name}' was given more than once.`);
      }
      result.variables[name] = [...(result.variables[name] || []), coerced];
      continue;
    }
    if (key in result.variables) {
      throw new Error(
        `Variable '${key}' was given more than once. Use '${key}[]=value' to build a list.`,
      );
    }
    result.variables[key] = coerced;
  }
  return result;
}

/**
 * Parses CLI arguments for graphql_query.js. When a `-F` value is a gh placeholder and
 * `placeholders` is not given, it returns `{needsPlaceholders}` so the caller can resolve
 * them (see resolvePlaceholders) and parse again.
 * @param {string[]} argv
 * @param {{placeholders?: Record<string, string>}} [options]
 * @returns {{help: boolean, needsPlaceholders?: string[], repo?: string, query?: string, queryFile?: string, operationName?: string, variables: object}}
 */
export function parseGraphqlArgs(argv, { placeholders } = {}) {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      "raw-field": { type: "string", short: "f", multiple: true },
      field: { type: "string", short: "F", multiple: true },
      "query-file": { type: "string" },
      "operation-name": { type: "string" },
      repo: { type: "string", short: "R" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    return { help: true, variables: {} };
  }
  if (positionals.length > 1) {
    throw new Error(
      `Unexpected argument '${positionals[1]}'. Pass the query as a single quoted argument.`,
    );
  }
  if (values.repo !== undefined && !parseRepoSpec(values.repo)) {
    throw new Error(`Invalid --repo '${values.repo}' (expected 'owner/repo').`);
  }
  const repoOption = values.repo !== undefined ? { repo: values.repo } : {};

  const needed = usedPlaceholders(values.field);
  if (needed.length > 0 && !placeholders) {
    return {
      help: false,
      needsPlaceholders: needed,
      ...repoOption,
      variables: {},
    };
  }
  const orderedFields = tokens
    .filter(
      (tok) =>
        tok.kind === "option" &&
        (tok.name === "raw-field" || tok.name === "field"),
    )
    .map((tok) => ({ typed: tok.name === "field", pair: tok.value }));
  const built = buildVariables({ orderedFields, placeholders });
  const sources = [
    positionals[0] !== undefined,
    values["query-file"] !== undefined,
    built.query !== undefined || built.queryFile !== undefined,
  ].filter(Boolean).length;
  if (sources === 0) {
    throw new Error(
      "A query is required: pass it as an argument, with -f query='...', or with --query-file <path>.",
    );
  }
  if (sources > 1) {
    throw new Error(
      "The query was given more than once; use only one of the argument, -f/-F query=, or --query-file.",
    );
  }

  const options = { help: false, ...repoOption, variables: built.variables };
  const query = positionals[0] ?? built.query;
  const queryFile = values["query-file"] ?? built.queryFile;
  if (query !== undefined) {
    options.query = query;
  }
  if (queryFile !== undefined) {
    if (!queryFile) {
      throw new Error("The query file path is empty.");
    }
    options.queryFile = queryFile;
  }
  if (
    values["operation-name"] !== undefined &&
    built.operationName !== undefined
  ) {
    throw new Error(
      "The operation name was given more than once (--operation-name and -f operationName=).",
    );
  }
  const operationName = values["operation-name"] ?? built.operationName;
  if (operationName !== undefined) {
    options.operationName = operationName;
  }
  return options;
}

/**
 * Turns GraphQL response errors into one actionable message. Missing token
 * scopes get a `gh auth refresh` hint naming the scope GitHub asked for.
 * @param {Array<{type?: string, message?: string}>} errors
 * @returns {string}
 */
export function describeGraphqlErrors(errors) {
  const list = Array.isArray(errors) ? errors : [];
  const scopeError = list.find((e) => e?.type === "INSUFFICIENT_SCOPES");
  if (scopeError) {
    const { scope, granted } = parseScopeMessage(scopeError.message);
    const grantedNote = granted ? ` (it has: ${granted})` : "";
    const refresh = scope
      ? `gh auth refresh -s ${scope}`
      : "gh auth refresh -s <scope>";
    return (
      `The gh CLI token lacks a required scope${scope ? ` ('${scope}')` : ""}${grantedNote}; ` +
      `ask the user to run '${refresh}', then retry.`
    );
  }
  const messages = [...new Set(list.map((e) => e?.message).filter(Boolean))];
  return messages.length ? messages.join("; ") : "The GraphQL request failed.";
}

/**
 * Runs a read-only GraphQL query. The document is checked with assertReadOnly
 * before anything is sent. Variables travel in the request body, so any
 * variable name (including `query`, `url`, or `method`) is allowed.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.query
 * @param {object} [params.variables]
 * @param {string} [params.operationName]
 * @returns {Promise<{data: unknown, errors?: object[]}>} The GraphQL response body
 */
export async function runQuery({
  octokit,
  query,
  variables = {},
  operationName,
}) {
  assertReadOnly(query);
  const body = { query, variables };
  if (operationName) {
    body.operationName = operationName;
  }
  const { data } = await octokit.request("POST /graphql", body);
  return data;
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: graphql_query.js [query] [options]

Runs a read-only GitHub GraphQL query and prints the JSON response. Use this
instead of 'gh api graphql' for reads; the -f/-F flags mirror it for plain values
and key[]= lists (nested key[sub]= fields are not supported; pass the object as
JSON with -F input='{...}'). Mutations and subscriptions are rejected before anything
is sent. Prefer the dedicated scripts when they cover the need (read_issue.js
--projects/--related, list_projects.js, list_issues.js).

Arguments:
  query                        The GraphQL query (or use -f query=... / --query-file)

Options:
  -f, --raw-field <key=value>  Add a string variable (repeatable); -f query=... sets the query
  -F, --field <key=value>      Add a typed variable (repeatable): true, false, null, and integers
                               are converted, valid JSON arrays and objects are parsed (a value
                               like '[WIP] fix' that is not valid JSON stays a string), anything
                               else is a string; -F query=@file reads the query from a file
                               Use key[]=value to build a list. As with gh, a value of {owner},
                               {repo}, or {branch} is filled in from the current repository
      --query-file <path>      Read the query from a file inside the repository (.aiexclude applies);
                               a relative path is resolved against the current directory
      --operation-name <name>  Operation to run when the document has several (also -f operationName=)
  -R, --repo <owner/repo>      Repository for the {owner} and {repo} placeholders (overrides GH_REPO
                               and git remote detection); the query itself names what it reads
  -h, --help                   Show this help message

Examples:
  graphql_query.js 'query { viewer { login } }'
  graphql_query.js -F owner=rancher -F repo=terraform-provider-rancher2 -F number=2728 -f query='
    query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        issue(number: $number) {
          title
          projectItems(first: 10) { nodes { project { title } fieldValueByName(name: "Status") {
            ... on ProjectV2ItemFieldSingleSelectValue { name } } } }
        }
      }
    }'
  graphql_query.js --query-file query.graphql -F first=5

Authentication: always uses the gh CLI login ('gh auth token' runs with
GITHUB_TOKEN and GH_TOKEN set to ""), so environment tokens are ignored. If a
scope is missing (e.g. read:project), the error names the
'gh auth refresh -s <scope>' command for the user to run.

Exit status is 1 when the request fails or the response contains errors; any
partial data is still printed.
`);
}

/**
 * True when a path relative to the repository root points outside it.
 * @param {string} rel
 * @returns {boolean}
 */
function escapesRoot(rel) {
  return (
    rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  );
}

/**
 * Finds the repository that contains this script. A query file is checked against that
 * repository's .aiexclude too, so running from a nested or unrelated repository cannot skip it.
 * @returns {Promise<string|undefined>} The toplevel, or undefined outside a git repository
 */
export async function getSkillRepoRoot() {
  try {
    const { stdout } = await sys.execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd: SCRIPT_DIR },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Largest query file readQueryFile accepts. */
export const MAX_QUERY_FILE_BYTES = 1024 * 1024;

/**
 * Reads a query file after applying the repository's file policy: the file (with symlinks
 * resolved) must be inside the repository, and neither the path as given nor its resolved
 * target may match .aiexclude. This keeps the query file option from reading files that
 * the other skills refuse to show. When the file is also inside the skill's own repository
 * (for example from a nested repository), that repository's .aiexclude applies as well.
 * @param {string} file - Path as given on the command line (relative to the working directory)
 * @param {{root?: string, cwd?: string, policyRoots?: string[], maxBytes?: number}} [options] - root:
 *   repository root (default: git toplevel); policyRoots: other repositories whose .aiexclude
 *   applies when they contain the file (default: the skill's repository, or none when root is
 *   given); maxBytes: largest file accepted (default: MAX_QUERY_FILE_BYTES)
 * @returns {Promise<string>}
 */
export async function readQueryFile(
  file,
  {
    root,
    cwd = process.cwd(),
    policyRoots,
    maxBytes = MAX_QUERY_FILE_BYTES,
  } = {},
) {
  let repoRoot = root;
  if (!repoRoot) {
    try {
      repoRoot = (
        await sys.execFileAsync("git", ["rev-parse", "--show-toplevel"], {
          cwd,
        })
      ).stdout.trim();
    } catch (err) {
      throw new Error(
        `Query file '${file}' must be inside a git repository: run from the repository, or pass the query inline.`,
        { cause: err },
      );
    }
  }
  const givenPath = path.resolve(cwd, file);
  let realFile;
  try {
    realFile = await realpath(givenPath);
  } catch (err) {
    throw new Error(`Cannot read query file '${file}': ${err.message}`, {
      cause: err,
    });
  }
  if (escapesRoot(path.relative(await realpath(repoRoot), realFile))) {
    throw new Error(`Query file '${file}' must be inside the repository.`);
  }
  const extraRoots = policyRoots ?? (root ? [] : [await getSkillRepoRoot()]);
  const checked = new Set();
  for (const policyRoot of [repoRoot, ...extraRoots.filter(Boolean)]) {
    const realRoot = await realpath(policyRoot);
    if (checked.has(realRoot)) {
      continue;
    }
    checked.add(realRoot);
    await assertNotExcluded({
      policyRoot,
      realRoot,
      givenPath,
      realFile,
      file,
    });
  }
  // A FIFO or device would block or stream forever, and no GraphQL document needs megabytes
  const info = await stat(realFile);
  if (!info.isFile()) {
    throw new Error(`Query file '${file}' is not a regular file.`);
  }
  if (info.size > maxBytes) {
    throw new Error(
      `Query file '${file}' is ${info.size} bytes, more than the ${maxBytes} bytes allowed for a query.`,
    );
  }
  return readFile(realFile, "utf8");
}

/**
 * Throws when the file matches the .aiexclude of one repository. A repository that does not
 * contain the file (with symlinks resolved) has no say and is skipped.
 * @param {{policyRoot: string, realRoot: string, givenPath: string, realFile: string, file: string}} paths
 */
async function assertNotExcluded({
  policyRoot,
  realRoot,
  givenPath,
  realFile,
  file,
}) {
  const realRel = path.relative(realRoot, realFile);
  if (escapesRoot(realRel)) {
    return;
  }
  const candidates = [realRel];
  // The name the caller gave is checked too (an excluded link name). cwd and the root may be
  // spelled through different symlinks, so it is also tried with its directory resolved.
  const givenRels = [
    path.relative(policyRoot, givenPath),
    path.relative(realRoot, givenPath),
  ];
  try {
    const realDir = await realpath(path.dirname(givenPath));
    givenRels.push(
      path.relative(realRoot, path.join(realDir, path.basename(givenPath))),
    );
  } catch {
    // The file itself resolved, so its directory does too; nothing more to try otherwise
  }
  for (const givenRel of givenRels) {
    if (!escapesRoot(givenRel) && !candidates.includes(givenRel)) {
      candidates.push(givenRel);
    }
  }
  try {
    await access(path.join(realRoot, ".aiexclude"));
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw new Error(`Failed to access .aiexclude policy: ${err.message}`, {
        cause: err,
      });
    }
    return;
  }
  // Same git options as the git skill's path-policy.js (the canonical .aiexclude check); skills
  // are self-contained, so keep the two in step when changing either.
  let stdout;
  try {
    ({ stdout } = await sys.execFileAsync(
      "git",
      [
        "-C",
        realRoot,
        "-c",
        "core.quotepath=false",
        "--literal-pathspecs",
        "ls-files",
        "-z",
        "-o",
        "-c",
        "-i",
        "--directory",
        "--exclude-from=.aiexclude",
        "--",
        ...candidates,
      ],
      { cwd: realRoot },
    ));
  } catch (err) {
    // For example a file inside a nested repository, which git will not match from the outer one
    const detail = String(err.stderr || err.message)
      .trim()
      .split("\n")
      .at(-1);
    throw new Error(
      `Query file '${file}' cannot be checked against the .aiexclude policy of ${realRoot} (${detail}). Move the query to a file in that repository or pass it inline.`,
      { cause: err },
    );
  }
  if (stdout.trim()) {
    throw new Error(`Query file '${file}' is blocked by .aiexclude policy.`);
  }
}

/**
 * Parses the command line, resolving {owner}/{repo}/{branch} placeholders (from -R/--repo when
 * given) and parsing again with their values.
 * @param {string[]} argv
 * @param {object} [deps] Injected for tests.
 * @param {(repo?: string) => Promise<{owner: string, repo: string}>} [deps.getRepo]
 * @returns {Promise<object>} The parseGraphqlArgs result.
 */
export async function parseGraphqlCli(argv, { getRepo } = {}) {
  const options = parseGraphqlArgs(argv);
  if (!options.needsPlaceholders) {
    return options;
  }
  const placeholders = await resolvePlaceholders(options.needsPlaceholders, {
    repo: options.repo,
    ...(getRepo ? { getRepo } : {}),
  });
  return parseGraphqlArgs(argv, { placeholders });
}

async function main() {
  let options;
  try {
    options = await parseGraphqlCli(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ ${err.message}`);
    console.error("Run with --help for usage.");
    process.exit(1);
  }

  if (options.help) {
    printHelp();
    process.exit(0);
  }

  try {
    const query = options.queryFile
      ? await readQueryFile(options.queryFile)
      : options.query;
    assertReadOnly(query, { quoteTokens: !options.queryFile });
    const octokit = await getGhCliOctokit();
    const response = await runQuery({
      octokit,
      query,
      variables: options.variables,
      operationName: options.operationName,
    });
    console.log(JSON.stringify(response, null, 2));
    if (Array.isArray(response?.errors) && response.errors.length > 0) {
      console.error(
        `❌ GraphQL errors: ${describeGraphqlErrors(response.errors)}`,
      );
      process.exitCode = 1;
    }
  } catch (err) {
    const errors = err?.response?.data?.errors;
    if (err?.response?.data) {
      console.log(JSON.stringify(err.response.data, null, 2));
    }
    console.error(
      `❌ ${Array.isArray(errors) && errors.length ? describeGraphqlErrors(errors) : err.message}`,
    );
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ ${err?.message || err}`);
    process.exitCode = 1;
  });
}
