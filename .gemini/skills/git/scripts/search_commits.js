#!/usr/bin/env node
import { simpleGit } from "simple-git";
import { unquoteGitPath } from "./git-path.js";
import { isMainModule } from "./is-main-module.js";

export { unquoteGitPath };

export const DEFAULT_SEARCH_LIMIT = 20;

// ASCII unit and record separators delimit fields. They can still appear in diff text (with
// --show-matches), so records are only split where a separator is followed by a full commit hash.
const FIELD_SEP = "\x1f";
const RECORD_SEP = "\x1e";
const RECORD_START = new RegExp(
  `${RECORD_SEP}(?=[0-9a-f]{40}(?:[0-9a-f]{24})?${FIELD_SEP})`,
);
const LOG_FORMAT = `${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%aI${FIELD_SEP}%s${FIELD_SEP}%b${FIELD_SEP}`;

const NO_COMMITS_PATTERN =
  /does not have any commits yet|bad default revision 'HEAD'/i;

/**
 * @typedef {object} CommitSearchOptions
 * @property {Array<string>} [grep] Patterns matched against the commit message (subject and body).
 * @property {string} [pickaxe] Commits that change the number of occurrences of this string (git log -S).
 * @property {string} [diffRegex] Commits whose diff adds or removes lines matching this regex (git log -G).
 * @property {string} [author] Pattern matched against the author name and email.
 * @property {string} [committer] Pattern matched against the committer name and email.
 * @property {string} [since] Only commits newer than this date.
 * @property {string} [until] Only commits older than this date.
 * @property {boolean} [ignoreCase] Case-insensitive matching for all patterns.
 * @property {boolean} [fixedStrings] Treat message, author, and committer patterns as literal strings.
 * @property {boolean} [extendedRegexp] Treat message, author, and committer patterns as extended regexes.
 * @property {boolean} [allMatch] Require every --grep pattern to match instead of any.
 * @property {boolean} [invertGrep] Return commits whose message does not match the --grep patterns.
 * @property {string} [branch] Search history reachable from this ref instead of HEAD.
 * @property {boolean} [allRefs] Search history reachable from every ref.
 * @property {Array<string>} [paths] Only commits touching these paths.
 * @property {number} [limit] Maximum number of commits to return.
 * @property {boolean} [includeFiles] Include the files changed by each commit.
 * @property {boolean} [showMatches] Include the changed lines that match -S or -G, with surrounding diff lines.
 * @property {number} [context] Diff lines shown before and after each matching line (default 3).
 */

/**
 * @typedef {object} MatchLine
 * @property {'+'|'-'|' '} type Added, removed, or unchanged context line.
 * @property {number|null} oldLine Line number in the old file, or null for added lines.
 * @property {number|null} newLine Line number in the new file, or null for removed lines.
 * @property {string} text
 * @property {boolean} match True for the changed lines that matched the pattern.
 */

/**
 * @typedef {object} FileMatches
 * @property {string} file
 * @property {Array<Array<MatchLine>>} groups Runs of diff lines around matching lines.
 */

/**
 * @typedef {object} CommitSearchResult
 * @property {string} hash
 * @property {string} shortHash
 * @property {string} author
 * @property {string} email
 * @property {string} date ISO 8601 author date.
 * @property {string} subject
 * @property {string} body
 * @property {Array<string>} [files]
 * @property {Array<FileMatches>} [matches]
 * @property {boolean} [matchesTruncated] True when matching lines were cut at MAX_MATCH_LINES.
 */

export const DEFAULT_MATCH_CONTEXT = 3;
/** Most diff lines printed by one --show-matches search (across all commits), so it cannot flood the output. */
export const MAX_MATCH_LINES = 300;

/**
 * Returns true when at least one search criterion is set. A path counts, so "which commits
 * touched this file" works on its own; results are still capped by the limit.
 * @param {CommitSearchOptions} options
 * @returns {boolean}
 */
export function hasSearchCriteria(options) {
  return Boolean(
    (options.grep && options.grep.length > 0) ||
    options.pickaxe ||
    options.diffRegex ||
    options.author ||
    options.committer ||
    options.since ||
    options.until ||
    (options.paths && options.paths.length > 0),
  );
}

/**
 * Validates option combinations that git would reject or that would silently do nothing.
 * @param {CommitSearchOptions} options
 */
export function validateSearchOptions(options) {
  if (!hasSearchCriteria(options)) {
    throw new Error(
      "At least one search criterion is required (pattern, --grep, -S, -G, --author, --committer, --since, --until, or a path). Use get_commit_log.js to list recent commits.",
    );
  }
  if (options.pickaxe && options.diffRegex) {
    throw new Error("-S and -G cannot be combined.");
  }
  if (options.fixedStrings && options.extendedRegexp) {
    throw new Error("-F and -E cannot be combined.");
  }
  if (options.branch && options.allRefs) {
    throw new Error("--branch and --all cannot be combined.");
  }
  if (options.branch && options.branch.startsWith("-")) {
    throw new Error(`Invalid branch or ref '${options.branch}'.`);
  }
  const hasGrep = Boolean(options.grep && options.grep.length > 0);
  if (options.allMatch && !hasGrep) {
    throw new Error("--all-match requires at least one message pattern.");
  }
  if (options.invertGrep && !hasGrep) {
    throw new Error("--invert-grep requires at least one message pattern.");
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 1)
  ) {
    throw new Error(
      `Limit must be a positive integer, got '${options.limit}'.`,
    );
  }
  if (options.showMatches && !options.pickaxe && !options.diffRegex) {
    throw new Error(
      "--show-matches needs -S or -G: it prints the changed lines that match that pattern.",
    );
  }
  if (options.showMatches && options.includeFiles) {
    throw new Error("--show-matches already names each file; drop --files.");
  }
  if (options.context !== undefined) {
    if (!options.showMatches) {
      throw new Error("-C/--context only applies with --show-matches.");
    }
    if (!Number.isInteger(options.context) || options.context < 0) {
      throw new Error(
        `Context must be a non-negative integer, got '${options.context}'.`,
      );
    }
  }
}

/**
 * Builds the git log argument vector for a commit search.
 * Every user-supplied value is attached to its flag (`--grep=value`, `-Svalue`) or placed after `--`,
 * so a value starting with `-` can never be interpreted as a git option.
 * @param {CommitSearchOptions} options
 * @returns {Array<string>}
 */
export function buildSearchArgs(options) {
  validateSearchOptions(options);
  const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
  const args = [
    "-c",
    "core.quotepath=false",
    // The hunk parser needs a leading space on empty context lines; suppressBlankEmpty drops it
    "-c",
    "diff.suppressBlankEmpty=false",
    "log",
    // log.showSignature=true would mix gpg output into the parsed records
    "--no-show-signature",
    "--no-color",
    // diff.relative=true would hide commits and files outside the working directory
    "--no-relative",
    // One more than the limit, so the results can say whether more commits matched
    `--max-count=${limit + 1}`,
    `--format=${LOG_FORMAT}`,
  ];

  for (const pattern of options.grep || []) {
    args.push(`--grep=${pattern}`);
  }
  if (options.author) {
    args.push(`--author=${options.author}`);
  }
  if (options.committer) {
    args.push(`--committer=${options.committer}`);
  }
  if (options.since) {
    args.push(`--since=${options.since}`);
  }
  if (options.until) {
    args.push(`--until=${options.until}`);
  }
  if (options.pickaxe) {
    args.push(`-S${options.pickaxe}`);
  }
  if (options.diffRegex) {
    args.push(`-G${options.diffRegex}`);
  }
  if (options.pickaxe || options.diffRegex) {
    // -S/-G search a textconv driver's output by default; match the committed text instead, the
    // same text --show-matches prints.
    args.push("--no-textconv");
  }
  if (options.ignoreCase) {
    args.push("--regexp-ignore-case");
  }
  if (options.fixedStrings) {
    args.push("--fixed-strings");
  }
  if (options.extendedRegexp) {
    args.push("--extended-regexp");
  }
  if (options.allMatch) {
    args.push("--all-match");
  }
  if (options.invertGrep) {
    args.push("--invert-grep");
  }
  if (options.includeFiles) {
    args.push("--name-only");
    if (options.pickaxe || options.diffRegex) {
      // Without --pickaxe-all, -S/-G would list only the files whose diff matched
      args.push("--pickaxe-all");
    }
  }
  if (options.showMatches) {
    // Deliberately no --pickaxe-all: only the files whose diff matched -S/-G are printed, which is
    // what --show-matches wants.
    // Fixed a/ and b/ prefixes keep the header parseable under diff.noprefix or diff.mnemonicPrefix.
    // --no-textconv (added with -S/-G above, which --show-matches requires) shows the committed text
    // rather than a conversion driver's output.
    args.push(
      "-p",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      `--unified=${options.context ?? DEFAULT_MATCH_CONTEXT}`,
    );
  }
  if (options.allRefs) {
    // refs/stash would surface stashed work-in-progress as if it were history.
    args.push("--exclude=refs/stash", "--all");
  } else if (options.branch) {
    args.push(options.branch);
  }
  args.push("--", ...(options.paths || []));
  return args;
}

/**
 * Translates the POSIX bracket classes git accepts in -G patterns into JavaScript equivalents.
 * @param {string} pattern
 * @returns {string}
 */
function posixClassesToJs(pattern) {
  const classes = {
    alnum: "a-zA-Z0-9",
    alpha: "a-zA-Z",
    digit: "0-9",
    lower: "a-z",
    upper: "A-Z",
    space: "\\s",
    blank: " \\t",
    punct: "!-\\/:-@\\[-`{-~",
    xdigit: "0-9A-Fa-f",
  };
  return pattern.replace(
    /\[:(\w+):\]/g,
    (whole, name) => classes[name] ?? whole,
  );
}

/**
 * Builds the line matcher for --show-matches: a literal for -S, a regex for -G.
 * An -G pattern that JavaScript cannot compile falls back to a literal match.
 * @param {CommitSearchOptions} options
 * @returns {(text: string) => boolean}
 */
export function buildLineMatcher(options) {
  if (options.diffRegex) {
    try {
      const regex = new RegExp(
        posixClassesToJs(options.diffRegex),
        options.ignoreCase ? "i" : "",
      );
      return (text) => regex.test(text);
    } catch {
      // fall through to a literal match
    }
  }
  const needle = options.ignoreCase
    ? (options.pickaxe ?? options.diffRegex).toLowerCase()
    : (options.pickaxe ?? options.diffRegex);
  return options.ignoreCase
    ? (text) => text.toLowerCase().includes(needle)
    : (text) => text.includes(needle);
}

/**
 * Reads the file name from a `---`/`+++` diff line. git appends a tab to names that contain
 * spaces and C-quotes names with special characters; a quoted name is decoded, and one that
 * cannot be decoded keeps the `diff --git` header name.
 * @param {string} value Text after the `--- ` or `+++ ` marker.
 * @param {string} prefix 'a/' or 'b/'.
 * @param {string} fallback Name from the `diff --git` header.
 * @returns {string}
 */
export function diffFileName(value, prefix, fallback) {
  let name = value.replace(/\t$/, "");
  if (name.startsWith('"')) {
    const decoded = unquoteGitPath(name);
    if (decoded === null) {
      return fallback;
    }
    name = decoded;
  }
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/**
 * Extracts the changed lines that match from a unified diff, with `context` diff lines around
 * each match. Overlapping windows within a hunk are merged into one group.
 * @param {string} patch Output of `git log -p` for one commit.
 * @param {(text: string) => boolean} matcher
 * @param {number} [context]
 * @param {number} [budget] Lines still allowed; shared across commits so the whole search stays small.
 * @returns {{files: Array<FileMatches>, truncated: boolean, remaining: number}}
 */
export function extractMatches(
  patch,
  matcher,
  context = DEFAULT_MATCH_CONTEXT,
  budget = MAX_MATCH_LINES,
) {
  const files = [];
  let truncated = false;
  let file = null;
  let hunk = null;

  const flushHunk = () => {
    if (!hunk || !file) {
      hunk = null;
      return;
    }
    const hits = [];
    hunk.forEach((line, idx) => {
      if (line.type !== " " && matcher(line.text)) {
        line.match = true;
        hits.push(idx);
      }
    });
    const ranges = [];
    for (const idx of hits) {
      const start = Math.max(0, idx - context);
      const end = Math.min(hunk.length - 1, idx + context);
      const last = ranges.at(-1);
      if (last && start <= last.end + 1) {
        last.end = Math.max(last.end, end);
      } else {
        ranges.push({ start, end });
      }
    }
    for (const range of ranges) {
      let lines = hunk.slice(range.start, range.end + 1);
      if (lines.length > budget) {
        lines = lines.slice(0, budget);
        truncated = true;
      }
      if (lines.length > 0) {
        file.groups.push(lines);
        budget -= lines.length;
      }
    }
    hunk = null;
  };

  const flushFile = () => {
    flushHunk();
    if (file && file.groups.length > 0) {
      files.push({ file: file.name, groups: file.groups });
    }
    file = null;
  };

  for (const raw of patch.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      flushFile();
      // Fallback name from the header; replaced by the +++/--- lines when present.
      const header = raw.match(/^diff --git a\/(.*) b\/(.*)$/);
      file = { name: header ? header[2] : raw.slice(11), groups: [] };
      continue;
    }
    if (!file) {
      continue;
    }
    if (!hunk && raw.startsWith("+++ ")) {
      if (raw !== "+++ /dev/null") {
        file.name = diffFileName(raw.slice(4), "b/", file.name);
      }
      continue;
    }
    if (!hunk && raw.startsWith("--- ")) {
      if (raw !== "--- /dev/null") {
        file.name = diffFileName(raw.slice(4), "a/", file.name);
      }
      continue;
    }
    const hunkHeader = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkHeader) {
      flushHunk();
      hunk = [];
      hunk.oldLine = Number(hunkHeader[1]);
      hunk.newLine = Number(hunkHeader[2]);
      continue;
    }
    if (!hunk) {
      continue;
    }
    const type = raw[0];
    const text = raw.slice(1);
    if (type === "+") {
      hunk.push({
        type,
        oldLine: null,
        newLine: hunk.newLine++,
        text,
        match: false,
      });
    } else if (type === "-") {
      hunk.push({
        type,
        oldLine: hunk.oldLine++,
        newLine: null,
        text,
        match: false,
      });
    } else if (type === " ") {
      hunk.push({
        type,
        oldLine: hunk.oldLine++,
        newLine: hunk.newLine++,
        text,
        match: false,
      });
    } else if (type !== "\\") {
      // A line that is not part of the hunk (blank separator before the next commit) ends it.
      flushHunk();
    }
  }
  flushFile();
  return { files, truncated, remaining: budget };
}

/**
 * Parses raw `git log` output produced with LOG_FORMAT.
 * @param {string} raw
 * @param {boolean} [includeFiles]
 * @param {{matcher: (text: string) => boolean, context?: number}|null} [matchOptions] Extract matching diff lines.
 * @returns {Array<CommitSearchResult>}
 */
export function parseSearchOutput(
  raw,
  includeFiles = false,
  matchOptions = null,
) {
  if (!raw) {
    return [];
  }
  // One budget for the whole search, so many matching commits cannot flood the output
  let budget = MAX_MATCH_LINES;
  return raw
    .split(RECORD_START)
    .filter((record) => record.trim())
    .map((record) => {
      const [
        hash,
        shortHash,
        author,
        email,
        date,
        subject,
        body,
        ...restParts
      ] = record.split(FIELD_SEP);
      const rest = restParts.join(FIELD_SEP);
      const commit = {
        hash,
        shortHash,
        author,
        email,
        date,
        subject,
        body: (body || "").trim(),
      };
      if (includeFiles) {
        // core.quotepath=false leaves only names with quotes, backslashes, or control characters
        // quoted; decode those the same way --show-matches does.
        commit.files = rest
          .split("\n")
          .filter((line) => line.trim())
          .map((line) =>
            line.startsWith('"') ? (unquoteGitPath(line) ?? line) : line,
          );
      }
      if (matchOptions) {
        const { files, truncated, remaining } = extractMatches(
          rest,
          matchOptions.matcher,
          matchOptions.context,
          budget,
        );
        budget = remaining;
        commit.matches = files;
        if (truncated) {
          commit.matchesTruncated = true;
        }
      }
      return commit;
    });
}

/**
 * Searches commit history by message, diff content, author, committer, date, and path.
 * @param {CommitSearchOptions & {git?: import('simple-git').SimpleGit}} [params]
 * @returns {Promise<Array<CommitSearchResult>>}
 */
export async function searchCommits(params = {}) {
  return (await searchCommitsWithMeta(params)).commits;
}

/**
 * Like searchCommits, but also reports whether more commits matched than the limit allowed.
 * git is asked for one commit past the limit; that extra commit is dropped from the results.
 * @param {CommitSearchOptions & {git?: import('simple-git').SimpleGit}} [params]
 * @returns {Promise<{commits: Array<CommitSearchResult>, moreAvailable: boolean}>}
 */
export async function searchCommitsWithMeta({
  git = simpleGit(),
  ...options
} = {}) {
  const args = buildSearchArgs(options);

  if (options.branch) {
    // No --quiet: simple-git only rejects a failed command when it writes to stderr.
    try {
      await git.raw(["rev-parse", "--verify", `${options.branch}^{commit}`]);
    } catch {
      throw new Error(`Unknown branch or ref '${options.branch}'.`);
    }
  }

  let raw;
  try {
    raw = await git.raw(args);
  } catch (err) {
    if (NO_COMMITS_PATTERN.test(err?.message || "")) {
      return { commits: [], moreAvailable: false };
    }
    throw err;
  }
  const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
  // Matches are budgeted in commit order, so the extra commit cannot take budget from kept ones
  const parsed = parseSearchOutput(
    raw,
    Boolean(options.includeFiles),
    options.showMatches
      ? { matcher: buildLineMatcher(options), context: options.context }
      : null,
  );
  return {
    commits: parsed.slice(0, limit),
    moreAvailable: parsed.length > limit,
  };
}

/**
 * Reads the value for a flag given either as `--flag value` or `--flag=value`.
 * @param {Array<string>} args
 * @param {number} i Index of the flag.
 * @param {string} flag Flag name without any `=value` suffix.
 * @param {string|undefined} inline Value after `=`, if present.
 * @returns {{value: string, next: number}}
 */
function readValue(args, i, flag, inline) {
  if (inline !== undefined) {
    if (!inline) {
      throw new Error(`Flag '${flag}' requires a value.`);
    }
    return { value: inline, next: i };
  }
  // An empty value would match every commit (or be dropped silently), so it is an error too
  if (i + 1 >= args.length || !args[i + 1]) {
    throw new Error(`Flag '${flag}' requires a value.`);
  }
  return { value: args[i + 1], next: i + 1 };
}

const VALUE_FLAGS = {
  "-g": "grep",
  "--grep": "grep",
  "-S": "pickaxe",
  "--pickaxe": "pickaxe",
  "-G": "diffRegex",
  "--diff-regex": "diffRegex",
  "--author": "author",
  "--committer": "committer",
  "--since": "since",
  "--after": "since",
  "--until": "until",
  "--before": "until",
  "-b": "branch",
  "--branch": "branch",
  "-f": "paths",
  "--file": "paths",
  "-n": "limit",
  "--limit": "limit",
  "-C": "context",
  "--context": "context",
  "-A": "context",
  "-B": "context",
};

const BOOLEAN_FLAGS = {
  "-i": "ignoreCase",
  "--ignore-case": "ignoreCase",
  "-F": "fixedStrings",
  "--fixed-strings": "fixedStrings",
  "-E": "extendedRegexp",
  "--extended-regexp": "extendedRegexp",
  "--all-match": "allMatch",
  "--invert-grep": "invertGrep",
  "--all": "allRefs",
  "--files": "includeFiles",
  "--show-matches": "showMatches",
  "-p": "showMatches",
  "--patch": "showMatches",
  "--body": "showBody",
  "--json": "json",
};

/**
 * Parses CLI arguments for search_commits.js.
 * Positional arguments are message patterns (equivalent to --grep). Paths go after `--` or `-f`.
 * @param {Array<string>} [args]
 * @returns {CommitSearchOptions & {help: boolean, json: boolean, showBody: boolean}}
 */
export function parseSearchArgs(args = []) {
  const options = {
    help: false,
    json: false,
    showBody: false,
    grep: [],
    paths: [],
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      options.paths.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      return options;
    }
    if (Object.hasOwn(BOOLEAN_FLAGS, arg)) {
      options[BOOLEAN_FLAGS[arg]] = true;
      continue;
    }

    let flag = arg;
    let inline;
    if (/^-[SG]./.test(arg) || /^-[CABn][^=]/.test(arg)) {
      // git-style attached value: -Sneedle, -G'regex', -C2, -n5. Like git, -S=x searches for "=x";
      // use --pickaxe=x or --diff-regex=x for the long form.
      flag = arg.slice(0, 2);
      inline = arg.slice(2);
    } else if (arg.startsWith("-") && arg.indexOf("=") > 0) {
      flag = arg.slice(0, arg.indexOf("="));
      inline = arg.slice(arg.indexOf("=") + 1);
    }
    if (Object.hasOwn(VALUE_FLAGS, flag)) {
      const { value, next } = readValue(args, i, flag, inline);
      i = next;
      const key = VALUE_FLAGS[flag];
      if (key === "grep" || key === "paths") {
        options[key].push(value);
      } else if (key === "limit") {
        if (!/^\d+$/.test(value) || Number(value) < 1) {
          throw new Error(
            `Flag '${flag}' requires a positive integer, got '${value}'.`,
          );
        }
        options.limit = Number(value);
      } else if (key === "context") {
        if (!/^\d+$/.test(value)) {
          // -B is grep's "lines before"; -b is the branch, and the two are easy to mix up
          const hint =
            flag === "-B" ? ` Did you mean -b ${value} (branch)?` : "";
          throw new Error(
            `Flag '${flag}' requires a non-negative integer, got '${value}'.${hint}`,
          );
        }
        options.context = Math.max(options.context ?? 0, Number(value));
      } else {
        options[key] = value;
      }
      continue;
    }

    if (arg.startsWith("-") && arg !== "-") {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (!arg) {
      throw new Error("A search term must not be empty.");
    }
    options.grep.push(arg);
  }

  return options;
}

/**
 * Describes the active search criteria for the output header.
 * @param {CommitSearchOptions} options
 * @returns {string}
 */
export function describeSearch(options) {
  const parts = [];
  for (const pattern of options.grep || []) {
    parts.push(`message ${options.invertGrep ? "!~" : "~"} "${pattern}"`);
  }
  if (options.pickaxe) {
    parts.push(`diff changes count of "${options.pickaxe}"`);
  }
  if (options.diffRegex) {
    parts.push(`diff ~ "${options.diffRegex}"`);
  }
  if (options.author) {
    parts.push(`author ~ "${options.author}"`);
  }
  if (options.committer) {
    parts.push(`committer ~ "${options.committer}"`);
  }
  if (options.since) {
    parts.push(`since ${options.since}`);
  }
  if (options.until) {
    parts.push(`until ${options.until}`);
  }
  if (options.paths && options.paths.length > 0) {
    parts.push(`paths: ${options.paths.join(", ")}`);
  }
  parts.push(options.allRefs ? "all refs" : `ref: ${options.branch || "HEAD"}`);
  return parts.join("; ");
}

/**
 * Formats search results as human-readable text.
 * @param {Array<CommitSearchResult>} commits
 * @param {CommitSearchOptions & {showBody?: boolean}} options
 * @returns {string}
 */
export function formatSearchResults(commits, options) {
  const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
  const lines = [
    `=== ${commits.length} commit(s) matching ${describeSearch(options)} ===`,
  ];
  // The line budget is shared by the whole search, so every commit after the cut is truncated
  // too; explain the cut once and give later commits a one-line marker instead.
  let truncationNoted = false;
  for (const c of commits) {
    lines.push(
      `${c.shortHash} ${c.date.slice(0, 10)} ${c.author}: ${c.subject}`,
    );
    if (options.showBody && c.body) {
      for (const bodyLine of c.body.split("\n")) {
        lines.push(`    ${bodyLine}`.trimEnd());
      }
    }
    if (c.files) {
      for (const file of c.files) {
        lines.push(`    ${file}`);
      }
    }
    if (c.matches) {
      lines.push(...formatMatches(c.matches));
      if (c.matches.length === 0 && !c.matchesTruncated) {
        lines.push(
          "    (Matched by git, but no changed line could be located: -G uses POSIX regex syntax that JavaScript may read differently, an -S string can span lines, or the change is in a binary file.)",
        );
      }
      if (c.matchesTruncated && !truncationNoted) {
        truncationNoted = true;
        lines.push(
          `    (Diff lines (matches plus context) cut at ${MAX_MATCH_LINES} for the whole search. Narrow with -- <path>, -n, or lower -C.)`,
        );
      } else if (c.matchesTruncated) {
        lines.push(
          "    (Matches omitted: the diff line limit was already reached.)",
        );
      }
    }
  }
  if (options.moreAvailable) {
    lines.push(
      `(Showing the first ${limit} result(s). Raise -n/--limit to see more.)`,
    );
  }
  return lines.join("\n");
}

/**
 * Formats --show-matches groups: one block per file, `--` between groups like grep, and each
 * line prefixed with its diff marker and line number (old number for removed lines).
 * Matching lines are marked with `>`.
 * @param {Array<FileMatches>} matches
 * @returns {Array<string>}
 */
export function formatMatches(matches) {
  const lines = [];
  for (const { file, groups } of matches) {
    lines.push(`  ${file}`);
    groups.forEach((group, idx) => {
      if (idx > 0) {
        lines.push("    --");
      }
      for (const line of group) {
        const number = String(
          line.type === "-" ? line.oldLine : line.newLine,
        ).padStart(5);
        lines.push(
          `  ${line.match ? ">" : " "} ${line.type}${number} ${line.text}`.trimEnd(),
        );
      }
    });
  }
  return lines;
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: search_commits.js [pattern...] [options] [-- path...]

Searches commit history. Positional arguments are commit message patterns (same as --grep).
At least one search criterion is required; a path (-f or after "--") counts as one.

Search criteria:
  -g, --grep <pattern>        Match commit messages (subject and body). Repeatable; any pattern matches
                              unless --all-match is given
  -S, --pickaxe <string>      Commits that add or remove occurrences of <string> (git log -S)
  -G, --diff-regex <regex>    Commits whose diff adds or removes lines matching <regex> (git log -G)
      --author <pattern>      Match author name or email
      --committer <pattern>   Match committer name or email
      --since <date>          Commits newer than <date> (alias --after), e.g. "2 weeks ago", 2026-01-31
      --until <date>          Commits older than <date> (alias --before)

Matching:
  -i, --ignore-case           Case-insensitive matching for all patterns
  -F, --fixed-strings         Treat message/author/committer patterns as literal strings
  -E, --extended-regexp       Treat message/author/committer patterns as extended regexes
      --all-match             Require every message pattern to match
      --invert-grep           Show commits whose message does not match the message patterns

Scope:
  -b, --branch <ref>          Search history reachable from <ref> (default: HEAD)
      --all                   Search history reachable from every branch, tag, and remote ref (stashes excluded)
  -f, --file <path>           Only commits touching <path>. Repeatable; paths after "--" work too
  -n, --limit <count>         Maximum number of commits to return (default: ${DEFAULT_SEARCH_LIMIT})

Output:
  -p, --show-matches          With -S or -G, print the changed lines that match, with diff context and
                              line numbers (alias --patch). Replaces 'git log -p | grep -C N'.
                              Prints at most ${MAX_MATCH_LINES} diff lines (matches plus context) per search,
                              but git's full patch for each matching commit is read first; on commits
                              that touch large generated files, narrow with -- <path> or a lower -n.
  -C, --context <lines>       Diff lines around each match with --show-matches (default: ${DEFAULT_MATCH_CONTEXT}; -A/-B
                              are accepted and use the larger value)
      --body                  Include the full commit message body
      --files                 List every file changed by each commit (with -S/-G too, not only
                              the files that matched)
      --json                  Output {commits, moreAvailable} as JSON (bodies included)
  -h, --help                  Show this help message

Examples:
  node ./scripts/search_commits.js "install-sdk"
  node ./scripts/search_commits.js -i --grep fix --grep hook --all-match
  node ./scripts/search_commits.js -S parseCommitLogOptions --files
  node ./scripts/search_commits.js -S "Failed to process issue" --show-matches -C 2
  node ./scripts/search_commits.js -G "func .*Schema\\(" -- internal/
  node ./scripts/search_commits.js --author alice --since "1 month ago" --json
`);
}

async function main() {
  let options;
  try {
    options = parseSearchArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ Error: ${err.message}\nRun with --help for usage.`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }

  const { json, showBody, ...searchOptions } = options;
  delete searchOptions.help;
  try {
    const { commits, moreAvailable } =
      await searchCommitsWithMeta(searchOptions);
    if (json) {
      console.log(JSON.stringify({ commits, moreAvailable }, null, 2));
      return;
    }
    if (commits.length === 0) {
      console.log(
        `No commits found matching ${describeSearch(searchOptions)}.`,
      );
      return;
    }
    console.log(
      formatSearchResults(commits, {
        ...searchOptions,
        showBody,
        moreAvailable,
      }),
    );
  } catch (err) {
    console.error(`❌ Error: ${String(err?.message || err).trim()}`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
