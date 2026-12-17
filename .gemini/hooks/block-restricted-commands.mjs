#!/usr/bin/env node

import { Buffer } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";

const originalWrite = process.stdout.write;

/**
 * Discards everything but the hook's JSON decision on stdout. Called only when the hook runs
 * as a process, so importing this module (from the tests) keeps the console working.
 */
function silenceOutput() {
  console.log = () => {};
  console.info = () => {};
  console.debug = () => {};
  console.warn = () => {};
  process.stdout.write = function (chunk, encoding, callback) {
    const cb = typeof encoding === "function" ? encoding : callback;
    if (typeof cb === "function") {
      cb();
    }
    return true;
  };
}

/**
 * Writes the decision and exits once stdout has drained. Calling process.exit() straight
 * after a write cuts off output to a pipe beyond the pipe buffer (64KB on macOS), and the CLI
 * treats unparseable hook output as allow, so a truncated deny would let the tool run. The
 * returned promise never settles, so awaiting it stops the caller.
 * @param {object|null} obj - The response, or null to exit without output (a Claude allow)
 * @param {number} [exitCode]
 * @returns {Promise<never>}
 */
function respondAndExit(obj, exitCode = 0) {
  return new Promise(() => {
    if (obj === null) {
      process.exit(exitCode);
    }
    originalWrite.call(process.stdout, JSON.stringify(obj) + "\n", () =>
      process.exit(exitCode),
    );
  });
}

/**
 * The agents this hook answers, named by its first command-line argument (Gemini CLI, the
 * default, passes none):
 * - gemini: stdin `{ tool_name, tool_input, cwd }`; answers `{ decision, reason }`.
 * - claude: stdin `{ tool_name, tool_input, cwd }` (Claude Code PreToolUse); answers a deny as
 *   `{ hookSpecificOutput: { hookEventName, permissionDecision, permissionDecisionReason } }` and
 *   an allow with no output, which leaves the call to Claude Code's own permission rules.
 * - agy: stdin `{ toolCall: { name, args } }`; answers `{ decision, reason }`.
 * Any other argument is a configuration error, answered with a deny so the hook fails closed.
 */
export const AGENTS = ["gemini", "claude", "agy"];

/**
 * Returns the agent named on the command line: the first argument, or gemini when there is none.
 * @param {string[]} [argv]
 * @returns {string}
 */
export function agentFromArgv(argv = process.argv) {
  return argv[2] === undefined ? "gemini" : argv[2];
}

/**
 * Formats a decision in an agent's hook protocol (see AGENTS). An unknown agent gets the Gemini
 * format, so a deny still blocks under Gemini CLI and agy.
 * @param {string} agent
 * @param {'allow'|'deny'} decision
 * @param {string} [reason] - Shown to the agent with a deny
 * @returns {object|null} The JSON to print, or null for no output
 */
export function formatResponse(agent, decision, reason) {
  if (agent === "claude") {
    return decision === "deny"
      ? {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      }
      : null;
  }
  return decision === "deny"
    ? { decision: "deny", reason }
    : { decision: "allow" };
}

/** Longest tool input echoed back in a deny reason. */
const MAX_ECHOED_INPUT = 2000;

/**
 * Next step appended to every deny reason. It is the same for every rule so
 * the reason does not tell an agent which rewording would pass.
 */
export const DENY_HINT =
  'Do not retry a reworded variant. Use the git and github skill scripts for git and gh, the file tools for reads and searches, or ask the developer to run the command. See "What the block-restricted-commands hook covers" in .gemini/README.md.';

/** Added to the deny reason for a replace path the edit tool would search for (editPathIsSearched). */
export const EDIT_PATH_HINT =
  "The replace file_path does not exist, so Gemini CLI would search the workspace for it. Give the full path from the repository root, or create a new file with write_file.";

// Loaded dynamically so that a broken constants.mjs still produces a deny decision: the CLI
// treats a hook that exits with an error as non-blocking and would run the tool.
let constants;
try {
  constants = await import("./constants.mjs");
} catch (error) {
  if (isMainModule()) {
    await respondAndExit(
      formatResponse(
        agentFromArgv(),
        "deny",
        "Hook constants failed to load; denying for safety.",
      ),
    );
  }
  throw error;
}
const {
  DESTRUCTIVE_BINS,
  SHELL_WRAPPERS,
  MUTATING_GIT_SUBCOMMANDS,
  MUTATING_GH_VERBS,
  GH_FLAGS_CONSUMING_ARG,
  BLACKLIST_PATHS,
  TMUX_EXEC_SUBCOMMANDS,
  MUTATING_REMOTE_SUBCOMMANDS,
  SHELL_RESERVED_WORDS,
  LOOP_HEADER_WORDS,
  UNPARSEABLE_WORDS,
  EXEC_ENV_VARS,
  SAFE_NODE_OPTION,
  PAGER_VARS,
  SAFE_PAGER_VALUE,
  VAR_SETTING_BUILTINS,
  SAFE_GIT_CONFIG_KEY,
  GIT_PAGER_CONFIG_KEY,
  GIT_GLOBAL_OPTIONS_WITH_ARG,
  GIT_EXEC_OPTION_NAMES,
  GIT_MUTATING_SUBVERBS,
  MUTATING_GH_NOUNS,
  GH_NOUN_MUTATING_VERBS,
  GH_NESTED_GROUP_NOUNS,
  KNOWN_GH_COMMANDS,
  FIND_PATTERN_TESTS,
  GREP_EXCLUDE_OPTIONS,
  AWK_BINS,
  RSYNC_DESTRUCTIVE_OPTION,
  PATH_KEYS,
  GIT_GLOBAL_FLAGS_CONSUMING_ARG,
  ENV_FLAGS_CONSUMING_ARG,
  SECRET_ENV_NAME,
  SECRET_COMMANDS,
  SKILL_ALTERNATIVES,
  PACKAGE_RUNNERS,
  PACKAGE_MANAGERS,
  RUNNER_FLAGS_CONSUMING_ARG,
  GREP_FLAGS_CONSUMING_ARG,
  GREP_SHORT_FLAGS_CONSUMING_ARG,
} = constants;

/**
 * Interpreter options that take the next word as their value, so that word is not read as
 * the script operand (`echo code | node -r fs` still runs stdin).
 */
const INTERPRETER_OPTIONS_WITH_ARG = new Map([
  [
    "node",
    new Set([
      "-r",
      "--require",
      "--import",
      "--loader",
      "--experimental-loader",
      "-C",
      "--conditions",
      "--input-type",
      "--env-file",
      "--title",
    ]),
  ],
  ["python", new Set(["-W", "-X", "--check-hash-based-pycs"])],
  ["python2", new Set(["-W", "-X", "--check-hash-based-pycs"])],
  ["python3", new Set(["-W", "-X", "--check-hash-based-pycs"])],
  ["perl", new Set(["-I"])],
  ["ruby", new Set(["-r", "-I", "-C", "-E"])],
]);

/** Shell options that take the next word as their value (`bash -o posix`). */
const SHELL_OPTIONS_WITH_ARG = new Set([
  "-o",
  "-O",
  "+o",
  "+O",
  "--rcfile",
  "--init-file",
]);

function isFlagConsumingArg(wrapper, flag) {
  if (INTERPRETER_OPTIONS_WITH_ARG.has(wrapper)) {
    return INTERPRETER_OPTIONS_WITH_ARG.get(wrapper).has(flag);
  }
  if (["bash", "sh", "zsh", "dash", "ash", "ksh"].includes(wrapper)) {
    return SHELL_OPTIONS_WITH_ARG.has(flag);
  }
  if (wrapper === "xargs") {
    return (
      flag === "-I" ||
      flag === "-J" ||
      flag === "-d" ||
      flag === "-E" ||
      flag === "-L" ||
      flag === "-n" ||
      flag === "-s" ||
      flag === "-a" ||
      flag === "-P" ||
      flag === "-R" ||
      flag === "-S" ||
      flag === "--delimiter" ||
      flag === "--max-args" ||
      flag === "--max-procs" ||
      flag === "--max-chars" ||
      flag === "--arg-file" ||
      flag === "--process-slot-var"
    );
  }
  if (wrapper === "sudo") {
    return (
      flag === "-u" ||
      flag === "-g" ||
      flag === "-C" ||
      flag === "-D" ||
      flag === "-h" ||
      flag === "-p" ||
      flag === "-U" ||
      flag === "-r" ||
      flag === "-t" ||
      flag === "--user" ||
      flag === "--group"
    );
  }
  if (wrapper === "env") {
    return (
      flag === "-u" || flag === "-C" || flag === "--chdir" || flag === "--unset"
    );
  }
  if (wrapper === "exec") {
    return flag === "-a";
  }
  if (wrapper === "timeout") {
    return (
      flag === "-k" ||
      flag === "--kill-after" ||
      flag === "-s" ||
      flag === "--signal"
    );
  }
  if (wrapper === "nice") {
    return flag === "-n" || flag === "--adjustment";
  }
  if (wrapper === "time") {
    return (
      flag === "-f" ||
      flag === "--format" ||
      flag === "-o" ||
      flag === "--output"
    );
  }
  if (wrapper === "watch") {
    return flag === "-n" || flag === "--interval";
  }
  if (wrapper === "su") {
    return flag === "-s" || flag === "--shell";
  }
  if (wrapper === "doas") {
    return flag === "-u" || flag === "-a" || flag === "-C";
  }
  if (wrapper === "chroot") {
    return flag === "--userspec" || flag === "--groups";
  }
  if (wrapper === "unshare") {
    return (
      flag === "--map-user" ||
      flag === "--map-group" ||
      flag === "--map-users" ||
      flag === "--map-groups" ||
      flag === "-S" ||
      flag === "--setuid" ||
      flag === "-G" ||
      flag === "--setgid" ||
      flag === "-R" ||
      flag === "--root" ||
      flag === "-w" ||
      flag === "--wd"
    );
  }
  if (wrapper === "screen") {
    return flag === "-c" || flag === "-S" || flag === "-p";
  }
  if (wrapper === "tmux") {
    return (
      flag === "-c" ||
      flag === "-S" ||
      flag === "-f" ||
      flag === "-L" ||
      flag === "-T" ||
      flag === "-s" ||
      flag === "-n" ||
      flag === "-t" ||
      flag === "-p"
    );
  }
  if (wrapper === "ionice") {
    return (
      flag === "-c" ||
      flag === "-n" ||
      flag === "-p" ||
      flag === "-P" ||
      flag === "-u" ||
      flag === "--class" ||
      flag === "--classdata" ||
      flag === "--pid" ||
      flag === "--pgid" ||
      flag === "--uid"
    );
  }
  if (wrapper === "caffeinate") {
    return flag === "-t" || flag === "-w";
  }
  if (wrapper === "stdbuf") {
    return (
      flag === "-i" ||
      flag === "-o" ||
      flag === "-e" ||
      flag === "--input" ||
      flag === "--output" ||
      flag === "--error"
    );
  }
  return false;
}

/**
 * Wrapper options known to take no value: the short letters and the long names (without `--`).
 * An option a wrapper does not list here or in isFlagConsumingArg may take the next word as its
 * value, and getopt also accepts any unambiguous prefix of a long option (`timeout --sig KILL`),
 * so the command after such an option is read both ways (see wrapperOptionMayTakeValue).
 */
const WRAPPER_OPTIONS_WITHOUT_VALUE = new Map([
  ["command", ["p", []]],
  ["exec", ["cl", []]],
  [
    "sudo",
    [
      "AbBEeHiKklNnPSsVv",
      [
        "askpass",
        "background",
        "bell",
        "edit",
        "list",
        "login",
        "non-interactive",
        "preserve-env",
        "preserve-groups",
        "remove-timestamp",
        "reset-timestamp",
        "set-home",
        "shell",
        "stdin",
        "validate",
      ],
    ],
  ],
  ["env", ["0iv", ["debug", "ignore-environment", "null"]]],
  [
    "xargs",
    [
      "0eilioprtx",
      [
        "exit",
        "interactive",
        "no-run-if-empty",
        "null",
        "open-tty",
        "replace",
        "show-limits",
        "verbose",
      ],
    ],
  ],
  ["time", ["alpqv", ["append", "portability", "quiet", "verbose"]]],
  ["timeout", ["fpv", ["foreground", "preserve-status", "verbose"]]],
  // `nice -10 make`: the old form, with the adjustment attached
  ["nice", ["0123456789", []]],
  [
    "watch",
    [
      "bcdegprtwx",
      [
        "beep",
        "chgexit",
        "color",
        "differences",
        "errexit",
        "exec",
        "no-color",
        "no-rerun",
        "no-title",
        "no-wrap",
        "precise",
      ],
    ],
  ],
  ["doas", ["Lns", []]],
  ["chroot", ["", ["skip-chdir"]]],
  [
    "unshare",
    [
      "CcfimnprTUu",
      [
        "cgroup",
        "fork",
        "ipc",
        "keep-caps",
        "kill-child",
        "map-current-user",
        "map-root-user",
        "mount",
        "mount-proc",
        "net",
        "pid",
        "time",
        "user",
        "uts",
      ],
    ],
  ],
  ["screen", ["AadDiLlmOqRrUx", []]],
  ["tmux", ["2CDlNuVv", []]],
  ["setsid", ["cfw", ["ctty", "fork", "wait"]]],
  ["ionice", ["t", ["ignore"]]],
  ["caffeinate", ["dimsu", []]],
]);

/**
 * Wrappers whose options may take a value they do not list (see WRAPPER_OPTIONS_WITHOUT_VALUE).
 * Shells and interpreters are left out: their unknown options take no value, and the word after
 * them is a script, which must not be skipped.
 */
const WRAPPERS_WITH_UNLISTED_OPTIONS = new Set([
  "command",
  "builtin",
  "exec",
  "sudo",
  "env",
  "nohup",
  "xargs",
  "time",
  "timeout",
  "nice",
  "watch",
  "doas",
  "chroot",
  "unshare",
  "screen",
  "tmux",
  "setsid",
  "stdbuf",
  "ionice",
  "caffeinate",
  "busybox",
  "toybox",
]);

/**
 * Returns true when a wrapper option that isFlagConsumingArg does not know may still take the
 * next word as its value: a long option that is not a known no-value option (an option the
 * table misses, like `env --argv0 x`, or an abbreviation getopt accepts, like `sudo --us root`),
 * or a short-option word whose first unknown letter is its last (`env -a x`).
 * @param {string} wrapper - Wrapper name
 * @param {string} flag - The option word, without `=value`
 * @returns {boolean}
 */
export function wrapperOptionMayTakeValue(wrapper, flag) {
  if (
    !WRAPPERS_WITH_UNLISTED_OPTIONS.has(wrapper) ||
    flag === "--" ||
    flag === "-" ||
    !flag.startsWith("-")
  ) {
    return false;
  }
  const [letters, longNames] = WRAPPER_OPTIONS_WITHOUT_VALUE.get(wrapper) ?? [
    "",
    [],
  ];
  if (flag.startsWith("--")) {
    const name = flag.slice(2);
    return name !== "help" && name !== "version" && !longNames.includes(name);
  }
  for (let c = 1; c < flag.length; c++) {
    if (!letters.includes(flag[c])) {
      return c === flag.length - 1;
    }
  }
  return false;
}

/**
 * Finds the letter of a short-option word that takes a value, reading the letters in order
 * like getopt: in `sudo -Eu root` it is `u`, whose value is the next word, and in `-Oid_rsa`
 * it is `O`, whose value is `id_rsa`.
 * @param {string} wrapper - Wrapper name
 * @param {string} flag - The word, e.g. `-Eu`
 * @param {string} [letter] - Report only this letter (`S` for `env -iS'cmd'`): -1 when a letter
 *   that takes a value comes first, since the rest of the word is then that letter's value
 * @returns {number} Index of the letter in `flag`, or -1
 */
export function shortOptionValueIndex(wrapper, flag, letter) {
  if (!/^-[^-]/.test(flag)) {
    return -1;
  }
  for (let c = 1; c < flag.length; c++) {
    if (letter !== undefined && flag[c] === letter) {
      return c;
    }
    if (isFlagConsumingArg(wrapper, `-${flag[c]}`)) {
      return letter === undefined ? c : -1;
    }
  }
  return -1;
}

/**
 * Stands in for words that xargs reads from stdin or that find substitutes for `{}`. As a
 * command name it holds `$`, so it is denied like any built name; inside a `sh -c` payload it
 * is a command substitution, so the payload is denied; as a git or gh verb it is unknown.
 * Elsewhere it is an ordinary argument (`xargs grep -l foo`, `find -exec grep foo {} +`).
 */
const RUNTIME_WORDS = "$(xargs)";

/**
 * Returns the string xargs replaces with each input line (`-I {}`, `-i`, `--replace`, BSD
 * `-J %`), or '' when xargs appends the input words to the command instead.
 * @param {string[]} flags - The xargs options before its command
 * @returns {string}
 */
function xargsReplaceString(flags) {
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === "--replace") {
      return "{}";
    }
    const long = flag.match(/^--replace=(.+)$/);
    if (long) {
      return long[1];
    }
    if (!/^-[^-]/.test(flag)) {
      continue;
    }
    // Read a cluster like getopt (`-tI {}`, `-rI%`): a letter that takes a value ends it.
    for (let c = 1; c < flag.length; c++) {
      const rest = flag.slice(c + 1);
      if (flag[c] === "I" || flag[c] === "J") {
        return rest || flags[i + 1] || "{}";
      }
      if (flag[c] === "i") {
        return rest || "{}";
      }
      if (isFlagConsumingArg("xargs", `-${flag[c]}`)) {
        break;
      }
    }
  }
  return "";
}

/**
 * A synthetic executable that every rule treats as destructive. Pushed whenever a
 * statement cannot be analysed safely, so the whole tool call is denied.
 */
function denyMarker() {
  return { executable: "rm", baseName: "rm", args: [] };
}

/**
 * Matches a shell assignment word: `NAME=value`, `NAME+=value`, or `NAME[index]=value`
 * (index 0 of an array is the scalar value, so `GIT_SSH_COMMAND[0]=x` sets the variable).
 */
const ASSIGNMENT_WORD =
  /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?(\+?)=([\s\S]*)$/;

/**
 * Returns true for a word that `env` or `sudo` would take as an assignment but that is not a
 * plain `NAME=value` shell assignment: a name that is not an identifier (`A B=1`) or an
 * exported bash function (`BASH_FUNC_git%%=() { ...; }`), which bash imports and runs in
 * place of the command of that name.
 */
function isOpaqueWrapperAssignment(word) {
  return (
    word.startsWith("BASH_FUNC_") ||
    (word.indexOf("=") > 0 && !ASSIGNMENT_WORD.test(word))
  );
}

/**
 * Returns true for a variable whose value is executed as a command. `GIT_CONFIG_KEY_<n>` and
 * `GIT_CONFIG_VALUE_<n>` set git config (with GIT_CONFIG_COUNT); other GIT_CONFIG_* names
 * such as GIT_CONFIG_NOSYSTEM only switch config files off.
 */
function isExecEnvName(name) {
  return EXEC_ENV_VARS.has(name) || /^GIT_CONFIG_(?:KEY|VALUE)_/.test(name);
}

/**
 * Returns true for an assignment token (`NAME=value`) that sets a variable whose value
 * is executed as a command (GIT_SSH_COMMAND, PAGER, LD_PRELOAD, GIT_CONFIG_*, ...).
 * Pager variables are allowed when set to a plain pager such as `cat` or `less -R`.
 */
function isUnsafeEnvAssignment(token) {
  const match = token.match(ASSIGNMENT_WORD);
  if (!match) {
    return false;
  }
  const [, name, append, rawValue] = match;
  if (!isExecEnvName(name)) {
    return false;
  }
  const value = rawValue.replace(/^["']|["']$/g, "").trim();
  if (name === "NODE_OPTIONS") {
    // Only memory and diagnostics flags; an append could add --require to an existing value.
    return (
      Boolean(append) ||
      !value.split(/\s+/).every((opt) => SAFE_NODE_OPTION.test(opt))
    );
  }
  // Appending can turn a plain pager into a command, so only a plain assignment is allowed.
  return !(PAGER_VARS.has(name) && !append && SAFE_PAGER_VALUE.test(value));
}

/**
 * Returns true for an assignment that sets a command-executing variable, or whose value
 * names one (a nameref target such as `ref=GIT_SSH_COMMAND` after `declare -n ref`).
 */
function isUnsafeAssignmentWord(token) {
  const match = token.match(ASSIGNMENT_WORD);
  return (
    Boolean(match) &&
    (isUnsafeEnvAssignment(token) ||
      isExecEnvName(match[3].replace(/^["']|["']$/g, "")) ||
      // `x='a[$(cmd)]'; [[ x -eq 0 ]]` runs cmd when bash evaluates the value as arithmetic
      ARRAY_SUBSCRIPT_SUBSTITUTION.test(token))
  );
}

/**
 * A command substitution inside an array subscript (`a[$(cmd)]`). Bash evaluates a subscript as
 * arithmetic, which runs the substitution, wherever it reads a variable name from a word:
 * `test -v`, `[[ -v ]]`, `printf -v`, `unset`, `declare`, `let`, and the value of a variable
 * used in arithmetic. Single quotes do not stop it, because the word is expanded later.
 */
const ARRAY_SUBSCRIPT_SUBSTITUTION = /\[[^\][]*(?:\$\(|`)/;

/**
 * Commands whose arguments are another language's program or pattern (`awk '{print a[$(1)]}'`),
 * which bash never evaluates, so ARRAY_SUBSCRIPT_SUBSTITUTION is not checked in them.
 */
const NON_SHELL_TEXT_COMMANDS = new Set([
  ...AWK_BINS,
  "sed",
  "gsed",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "jq",
  "yq",
]);

/**
 * Whether a builtin runs shell code or a command from its arguments: the `-C` callback of
 * `compgen`, `complete`, `mapfile`, and `readarray`, a `compgen -W` word list, whose words are
 * expanded (`compgen -W '$(cmd)'`), `jobs -x cmd`, which runs cmd, and `enable -f lib.so name`,
 * which loads a shared object into the shell.
 * @param {string} baseName - Command base name
 * @param {string[]} args - Its arguments
 * @returns {boolean}
 */
export function runsBuiltinCallback(baseName, args) {
  if (baseName === "jobs") {
    return args.some((arg) => /^-[A-Za-z]*x/.test(arg));
  }
  if (baseName === "enable") {
    return args.some((arg) => /^-[A-Za-z]*f/.test(arg));
  }
  if (!["compgen", "complete", "mapfile", "readarray"].includes(baseName)) {
    return false;
  }
  return args.some(
    (arg) =>
      /^-[A-Za-z]*C/.test(arg) ||
      ((baseName === "compgen" || baseName === "complete") &&
        /\$\(|`/.test(arg)),
  );
}

/**
 * Returns true when a builtin that sets variables from its arguments would set or alias
 * a command-executing variable without a visible `NAME=value` check: `export GIT_SSH_COMMAND`
 * after `read`/`printf -v` filled it, `declare -n ref=GIT_SSH_COMMAND`, `read EDITOR`,
 * `printf -v PAGER ...`, `let GIT_CONFIG_COUNT=1`.
 */
function isExecEnvOrBuiltName(name) {
  return name.includes("$") || isExecEnvName(name);
}

function setsExecEnvVariable(baseName, args) {
  if (!VAR_SETTING_BUILTINS.has(baseName)) {
    return false;
  }
  if (baseName === "printf") {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "-v") {
        return isExecEnvOrBuiltName((args[i + 1] ?? "").replace(/\[.*$/, ""));
      }
      if (/^-v./.test(arg)) {
        return isExecEnvOrBuiltName(arg.slice(2).replace(/\[.*$/, ""));
      }
      if (arg === "--" || !arg.startsWith("-")) {
        return false;
      }
    }
    return false;
  }
  return args.some((arg) => {
    if (ASSIGNMENT_WORD.test(arg)) {
      return isUnsafeAssignmentWord(arg);
    }
    // `read PAGER[0]` sets PAGER too, so strip an array subscript first
    const name = arg.replace(/\[.*$/, "");
    // A name built from an expansion (`export "${a}D=..."`) is only known when bash runs it.
    if (!arg.startsWith("-") && arg.split("=")[0].includes("$")) {
      return true;
    }
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && isExecEnvName(name);
  });
}

/**
 * Returns true when a `git -c key=value` pair could make git execute a command. Only
 * allowlisted keys, and pager keys set to a plain pager, are considered safe.
 */
function isUnsafeGitConfigPair(pair) {
  if (typeof pair !== "string") {
    return false;
  }
  const eq = pair.indexOf("=");
  const key = (eq === -1 ? pair : pair.slice(0, eq)).toLowerCase();
  const value = eq === -1 ? "" : pair.slice(eq + 1).trim();
  if (SAFE_GIT_CONFIG_KEY.test(key)) {
    return false;
  }
  return !(GIT_PAGER_CONFIG_KEY.test(key) && SAFE_PAGER_VALUE.test(value));
}

/**
 * Finds the command a development environment wrapper runs: the words after `-c`/`--command`
 * of `nix develop` or `nix shell`, the words after the directory of `direnv exec DIR`, or the
 * shell string after `--run`/`--command` of `nix-shell`.
 * @param {string} baseName - Command name
 * @param {string[]} args - Its arguments
 * @returns {{commandAt: number} | {stringAt: number} | null} Index into args, or null
 */
export function devEnvCommand(baseName, args) {
  if (baseName === "nix") {
    const i = args.findIndex((a) => a === "-c" || a === "--command");
    return i !== -1 && i + 1 < args.length ? { commandAt: i + 1 } : null;
  }
  if (baseName === "direnv") {
    return args[0] === "exec" && args.length > 2 ? { commandAt: 2 } : null;
  }
  if (baseName === "nix-shell") {
    const i = args.findIndex((a) => a === "--run" || a === "--command");
    return i !== -1 && i + 1 < args.length ? { stringAt: i + 1 } : null;
  }
  return null;
}

/** Shells that run a -c string, a script operand, or else commands read from stdin. */
const SHELL_BASE_NAMES = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ash",
  "fish",
  "ksh",
]);

/**
 * Whether a wrapper starts the user's shell, which reads its commands from stdin: `sudo` or
 * `doas` with a shell or login option and no command, `su` without -c, and `chroot DIR` or
 * `unshare` with no command.
 * @param {string} baseName - Wrapper name
 * @param {string[]} wrapperArgs - The wrapper's own options and operands
 * @param {boolean} noCommand - Whether no command follows the wrapper's arguments
 * @returns {boolean}
 */
export function startsStdinShell(baseName, wrapperArgs, noCommand) {
  if (baseName === "su") {
    return !wrapperArgs.some(
      (t) =>
        /^-[a-zA-Z]*c/.test(t) ||
        t === "--command" ||
        t.startsWith("--command="),
    );
  }
  if (!noCommand) {
    return false;
  }
  if (baseName === "sudo" || baseName === "doas") {
    return wrapperArgs.some(
      (t) => /^-[A-Za-z]*[si]/.test(t) || t === "--shell" || t === "--login",
    );
  }
  return baseName === "chroot" || baseName === "unshare";
}

/**
 * Whether a script operand is really stdin or another open file descriptor
 * (`echo 'rm -rf x' | bash /dev/stdin`), whose contents cannot be analysed.
 * @param {string|undefined} word - The operand
 * @returns {boolean}
 */
function isFileDescriptorPath(word) {
  if (!word) {
    return false;
  }
  const normalized = path.posix.normalize(word.replace(/\\/g, "/"));
  return (
    /^\/dev\/(?:stdin|fd\/\d+)$/.test(normalized) ||
    /^\/proc\/[^/]+\/fd\/\d+$/.test(normalized)
  );
}

/** Shell options whose value is the next word (`bash --rcfile x`). */
const SHELL_LONG_OPTIONS_WITH_VALUE = new Set(["--rcfile", "--init-file"]);

/**
 * Finds the command string of a POSIX-style shell given a short-option cluster with `c`.
 * `-c` only switches the mode: the command string is the first word after all the options,
 * so `bash -ce 'x'`, `bash -c -- 'x'` and `bash -c -o errexit 'x'` all run `x`. Each `o`/`O`
 * in a cluster takes the next word as its value.
 * @param {string[]} tokens - The words of the statement
 * @param {number} flagIdx - Index of the cluster that contains `c`
 * @returns {number} Index of the command string, or -1 when there is none
 */
function shellCommandStringIndex(tokens, flagIdx) {
  const optionValues = (word) => (word.slice(1).match(/[oO]/g) || []).length;
  let idx = flagIdx + optionValues(tokens[flagIdx]) + 1;
  while (idx < tokens.length) {
    const word = tokens[idx];
    if (word === "--" || word === "-") {
      idx++;
      break;
    }
    if (/^[-+][A-Za-z]+$/.test(word)) {
      idx += optionValues(word) + 1;
      continue;
    }
    if (/^--[A-Za-z][\w-]*$/.test(word)) {
      idx += SHELL_LONG_OPTIONS_WITH_VALUE.has(word) ? 2 : 1;
      continue;
    }
    break;
  }
  return idx < tokens.length ? idx : -1;
}

/** Interpreters whose code cannot be analysed, whether it comes from -c/-e or from stdin. */
const NON_SHELL_INTERPRETERS = new Set([
  "node",
  "python",
  "python2",
  "python3",
  "ruby",
  "perl",
]);

/**
 * Maps a versioned interpreter name (`python3.12`, `perl5.34`, `node18`) or `nodejs` to the
 * name the rules use, so its inline code and stdin are checked like `python3` and `node`.
 * @param {string} name - A lowercased command base name
 * @returns {string}
 */
export function canonicalInterpreterName(name) {
  if (NON_SHELL_INTERPRETERS.has(name)) {
    return name;
  }
  if (name === "nodejs") {
    return "node";
  }
  const versioned = name.match(
    /^(python[23]?|perl|ruby|node)\.?\d+(?:\.\d+)*$/,
  );
  return versioned ? versioned[1] : name;
}

/**
 * Returns the words inside awk or sed program text that may name a file: awk string literals
 * (`print > ".gemini/settings.json"`, `getline < ".env"`) and what follows a sed `w`, `W`, `r`,
 * or `R` command or `s///w` flag, up to the end of the line. The program is one shell word with
 * spaces, so the check of each argument as a path does not see these names.
 * @param {string} baseName - Command base name
 * @param {string} word - One argument, possibly an option with the program attached (`-e'w f'`)
 * @returns {string[]}
 */
export function programTextFileWords(baseName, word) {
  if (AWK_BINS.has(baseName)) {
    return [...word.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  }
  if (baseName === "sed" || baseName === "gsed") {
    return [...word.matchAll(/[wWrR][ \t]*([^\n]+)/g)].map((m) => m[1].trim());
  }
  return [];
}

/**
 * Interpreter flags that run something other than stdin (`node --test`, `python3 -m pytest`)
 * or only print information, so an interpreter given one of them and no operand is allowed.
 * Per interpreter, because the same letter differs: `node -v` prints the version, while
 * `python3 -v` is verbose mode and `perl -mstrict` loads a module, and both then run stdin.
 */
const PYTHON_NO_STDIN_FLAGS = new Set([
  "-m",
  "-V",
  "--version",
  "-h",
  "--help",
]);
const INTERPRETER_NO_STDIN_FLAGS = new Map([
  ["node", new Set(["--test", "--run", "-v", "--version", "-h", "--help"])],
  ["python", PYTHON_NO_STDIN_FLAGS],
  ["python2", PYTHON_NO_STDIN_FLAGS],
  ["python3", PYTHON_NO_STDIN_FLAGS],
  ["perl", new Set(["-v", "-V", "--version", "-h", "--help"])],
  ["ruby", new Set(["--version", "-h", "--help"])],
]);

/**
 * Returns true when an interpreter flag means stdin is not read as code.
 * @param {string} baseName - Interpreter name, e.g. `python3`
 * @param {string} flag
 * @returns {boolean}
 */
export function interpreterFlagSkipsStdin(baseName, flag) {
  if (INTERPRETER_NO_STDIN_FLAGS.get(baseName)?.has(flag.split("=")[0])) {
    return true;
  }
  // `python3 -mjson.tool` runs a module, like `-m json.tool`
  return (
    PYTHON_NO_STDIN_FLAGS === INTERPRETER_NO_STDIN_FLAGS.get(baseName) &&
    /^-m./.test(flag)
  );
}

/**
 * Per interpreter, the short options that evaluate code and the short options whose argument
 * is glued to the rest of the cluster (`ruby -Itest`, `perl -MList::Util`, `python3 -Xdev`).
 */
const NON_SHELL_EVAL_OPTIONS = new Map([
  ["perl", { evalChars: "eE", argChars: "IMmx" }],
  ["ruby", { evalChars: "e", argChars: "IrCxEF" }],
  ["node", { evalChars: "ep", argChars: "rC" }],
  ["python", { evalChars: "c", argChars: "XW" }],
  ["python2", { evalChars: "c", argChars: "XW" }],
  ["python3", { evalChars: "c", argChars: "XW" }],
]);

/**
 * An operand that reads as a plain file name (`foo.rb`, `lib/x.js`). node, ruby and perl take
 * `-c` as a syntax check of a file; any other operand after it is treated as code.
 */
const PLAIN_FILE_OPERAND = /^[\w./@~+-]+$/;

/**
 * Returns true when a short-option cluster contains the interpreter's eval option before
 * any option that takes the rest of the cluster as its argument: `perl -ne`, `perl -0777ne`
 * and `python3 -Bc` do, while `ruby -Itest` and `perl -Mfeature=say` do not.
 * @param {string} baseName - Interpreter name, e.g. `perl`
 * @param {string} flag - A token starting with a single `-`
 * @returns {boolean}
 */
export function clusterHasEvalOption(baseName, flag) {
  const spec = NON_SHELL_EVAL_OPTIONS.get(baseName);
  if (!spec || !/^-[^-]/.test(flag)) {
    return false;
  }
  for (const ch of flag.slice(1)) {
    if (spec.evalChars.includes(ch)) {
      return true;
    }
    if (spec.argChars.includes(ch)) {
      return false;
    }
  }
  return false;
}

// Matches a POSIX function definition such as `f() { ...; }`. The tokenizer drops the
// parentheses and braces, so the body would otherwise be misread as arguments to `f`.
const FUNCTION_DEFINITION = /^\s*[A-Za-z_][\w-]*\s*\(\s*\)/;

/**
 * Returns true when an awk program pipes to or from a command (`print | "sh"`,
 * `"date" | getline`, `print | cmd`, gawk `|&`). A `|` inside a string, inside a regex
 * literal (`/a|b/`), or as part of `||` is not a pipe. Quotes and slashes in a `#` comment are
 * ignored, but a `|` there still counts, in case the scanner misread where the comment starts. A `/` starts a
 * regex literal only where an operand is expected, so `1/2 | c / 3` and `i++ / 2 | c` are
 * still read as pipes.
 */
function awkProgramHasPipe(program) {
  let prev = "";
  // The character before `prev` when the two are adjacent, to tell `i++` from `+`
  let prevPrev = "";
  for (let i = 0; i < program.length; i++) {
    const ch = program[i];
    if (ch === "#") {
      // A comment runs to the end of the line; quotes inside it do not open a string. A `#`
      // can also be a misread regex character (`if (x) /#/`), so fail closed on any pipe.
      for (; i + 1 < program.length && program[i + 1] !== "\n"; i++) {
        if (
          program[i + 1] === "|" &&
          program[i + 2] !== "|" &&
          program[i] !== "|"
        ) {
          return true;
        }
      }
      continue;
    }
    if (ch === '"') {
      for (i++; i < program.length && program[i] !== '"'; i++) {
        if (program[i] === "\\") {
          i++;
        }
      }
      prev = '"';
      continue;
    }
    // After a postfix `++` or `--` an operand has just ended, so `/` is division there
    const afterIncrement = (prev === "+" || prev === "-") && prevPrev === prev;
    if (
      ch === "/" &&
      !afterIncrement &&
      (prev === "" || /[~(,{};!&|=+\-*%<>?:\n]/.test(prev))
    ) {
      for (
        i++;
        i < program.length && program[i] !== "/" && program[i] !== "\n";
        i++
      ) {
        if (program[i] === "\\") {
          i++;
        } else if (program[i] === "[") {
          const close = program.indexOf("]", i + 2);
          i = close === -1 ? program.length : close;
        }
      }
      prev = "/";
      continue;
    }
    if (ch === "|") {
      if (program[i + 1] === "|") {
        i++;
        prev = "|";
        continue;
      }
      return true;
    }
    if (!/\s/.test(ch)) {
      prevPrev = /\s/.test(program[i - 1] ?? "") ? "" : prev;
      prev = ch;
    } else if (ch === "\n") {
      prevPrev = "";
      prev = "\n";
    }
  }
  return false;
}

/**
 * Returns true when awk arguments can run commands: a program that calls `system()` or
 * pipes to or from a command, or a program, extension, or include loaded from a file.
 * Field separator (-F) and variable (-v) values are skipped, so `awk -F'|'` stays allowed.
 */
function isUnsafeAwkInvocation(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (
      arg === "-F" ||
      arg === "-v" ||
      arg === "--field-separator" ||
      arg === "--assign"
    ) {
      i++;
      continue;
    }
    if (
      /^-[Fv]./.test(arg) ||
      arg.startsWith("--field-separator=") ||
      arg.startsWith("--assign=")
    ) {
      continue;
    }
    if (
      /^-[fEil]/.test(arg) ||
      /^--(?:file|exec|include|load)(?:=|$)/.test(arg)
    ) {
      return true;
    }
    // gawk `@load "ext"` and `@include "file"` load code from inside the program text.
    if (
      /\bsystem\s*\(|@(?:load|include)\b/.test(arg) ||
      awkProgramHasPipe(arg)
    ) {
      return true;
    }
  }
  return false;
}

/** npm/npx options that take the next word as their value. */
const NPM_OPTIONS_WITH_VALUE = new Set([
  "-p",
  "--package",
  "-w",
  "--workspace",
  "--prefix",
  "--registry",
  "--cache",
  "--userconfig",
  "--loglevel",
  "--node-options",
  "--script-shell",
]);

/** npm/npx options that take no value. Any other long option is assumed to take one. */
const NPM_BOOLEAN_OPTIONS = new Set([
  "--yes",
  "--no",
  "--quiet",
  "--silent",
  "--no-install",
  "--ignore-existing",
  "--offline",
  "--prefer-offline",
  "--prefer-online",
  "--workspaces",
  "--include-workspace-root",
]);

/**
 * Returns true when npx, `npm exec`, or `npm x` gets `-c`/`--call`, which runs its value
 * as a shell command string (`npx -c 'rm -rf x'`). Only options before the package name
 * belong to npm: in `npx prettier -c .` the `-c` is prettier's `--check`.
 * @param {string} baseName - The executable name
 * @param {string[]} args - Its arguments
 * @returns {boolean}
 */
export function runsPackageShellCommand(baseName, args) {
  /**
   * Scans npm options from `start` and returns whether one is `-c`/`--call`, or else
   * the index of the first operand (-1 when there is none).
   */
  const scanOptions = (start) => {
    for (let i = start; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--") {
        return { operand: -1 };
      }
      // `-c` alone, `--call`, or a cluster of boolean short options ending in c (`-yc`).
      if (/^(?:-[yqs]*c|--call)(?:=|$)/.test(arg) || /^-[yqs]*c./.test(arg)) {
        return { call: true };
      }
      if (!arg.startsWith("-")) {
        return { operand: i };
      }
      if (arg.includes("=")) {
        continue;
      }
      if (
        NPM_OPTIONS_WITH_VALUE.has(arg) ||
        (arg.startsWith("--") && !NPM_BOOLEAN_OPTIONS.has(arg))
      ) {
        i++;
      }
    }
    return { operand: -1 };
  };
  if (baseName === "npx") {
    return Boolean(scanOptions(0).call);
  }
  if (baseName !== "npm") {
    return false;
  }
  const command = scanOptions(0);
  if (
    command.call ||
    command.operand === -1 ||
    !["exec", "x"].includes(args[command.operand])
  ) {
    return Boolean(command.call);
  }
  return Boolean(scanOptions(command.operand + 1).call);
}

/**
 * Returns true when macOS `security` arguments print or export keychain secrets:
 * `find-generic-password`/`find-internet-password` with `-w` or `-g`, `dump-keychain -d`,
 * and `export`. Without those options the commands print only item attributes.
 * @param {string[]} args - The arguments after `security`
 * @returns {boolean}
 */
export function isKeychainSecretRead(args) {
  const subIdx = args.findIndex((arg) => !arg.startsWith("-"));
  const sub = args[subIdx];
  if (sub === undefined) {
    return false;
  }
  const options = args
    .slice(subIdx + 1)
    .filter((arg) => /^-[A-Za-z]+$/.test(arg));
  if (sub.includes("$") || sub === "export") {
    return true;
  }
  if (/^find-(?:generic|internet)-password$/.test(sub)) {
    return options.some((arg) => /[wg]/.test(arg));
  }
  if (sub === "dump-keychain") {
    return options.some((arg) => arg.includes("d"));
  }
  return false;
}

/**
 * Returns true when rsync arguments delete files or name a command to run
 * (`--delete`, `--remove-source-files`, `-e`/`--rsh`, `--rsync-path`).
 */
function isUnsafeRsyncInvocation(args) {
  return args.some(
    (arg) =>
      RSYNC_DESTRUCTIVE_OPTION.test(arg) ||
      /^--(?:rsh|rsync-path)(?:=|$)/.test(arg) ||
      (/^-[a-zA-Z]*e/.test(arg) && !arg.startsWith("--")),
  );
}

/**
 * Parses the arguments of `flock` (starting after the executable) into the executables it
 * runs: `flock [opts] <lockfile> <command...>` or `flock [opts] <lockfile> -c '<command>'`.
 */
function extractFlockExecutables(args, depth) {
  let positionals = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const commandFlag =
      !arg.startsWith("--") && arg.match(/^-[a-zA-Z]*c([\s\S]*)$/);
    if (commandFlag || arg === "--command" || arg.startsWith("--command=")) {
      let payload;
      if (arg.startsWith("--command=")) {
        payload = arg.slice("--command=".length);
      } else if (commandFlag && commandFlag[1]) {
        payload = commandFlag[1];
      } else {
        payload = args[i + 1];
      }
      if (payload === undefined) {
        return [denyMarker()];
      }
      return splitStatements(payload).flatMap((stmt) =>
        parseStatement(stmt, depth + 1),
      );
    }
    if (
      ["-w", "--wait", "--timeout", "-E", "--conflict-exit-code"].includes(arg)
    ) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    positionals++;
    if (positionals === 2) {
      return extractExecutables(args.slice(i), depth + 1);
    }
  }
  return [];
}

/** Keywords after which a word is in command position. */
const COMMAND_POSITION_KEYWORDS = new Set([
  "if",
  "elif",
  "while",
  "until",
  "then",
  "do",
  "else",
]);

/**
 * Reports whether the word at `index` is in command position: at the start, after a
 * separator (`;`, `&`, `|`, `(`, `{`, newline, `!`), or after a keyword such as `if`. Scans
 * back over whitespace and one word only, so it stays linear.
 * @param {string} text
 * @param {number} index
 * @returns {boolean}
 */
export function isCommandPosition(text, index) {
  let end = index;
  while (end > 0 && /[ \t]/.test(text[end - 1])) {
    end--;
  }
  if (end === 0 || /[;&|({\n!]/.test(text[end - 1])) {
    return true;
  }
  let start = end;
  while (start > 0 && /[a-z]/.test(text[start - 1])) {
    start--;
  }
  return (
    (start === 0 || /\s/.test(text[start - 1])) &&
    COMMAND_POSITION_KEYWORDS.has(text.slice(start, end))
  );
}

/**
 * Reports whether the unquoted `{` at `start` opens a brace expansion: a matching `}` in the
 * same word with an unquoted `,` or `..` before it. Quoted text and backslash-escaped
 * characters belong to the word, as in bash, so `{rm,-rf,' ',x}` and `{rm,-rf,\\ ,x}` are
 * expansions even though they contain a space. A nested `${...}` is skipped.
 * @param {string} text
 * @param {number} start - Index of the `{`
 * @returns {boolean}
 */
export function isBraceExpansion(text, start) {
  let quote = "";
  let separator = false;
  for (let end = start + 1; end < text.length; end++) {
    const char = text[end];
    if (quote) {
      if (char === quote) {
        quote = "";
      } else if (quote === '"' && char === "\\") {
        end++;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "\\") {
      end++;
    } else if (char === "$" && text[end + 1] === "{") {
      let depth = 0;
      for (end++; end < text.length; end++) {
        if (text[end] === "{") {
          depth++;
        } else if (text[end] === "}" && --depth === 0) {
          break;
        }
      }
    } else if (char === "}") {
      return separator;
    } else if (/[\s{;|&<>()]/.test(char)) {
      return false;
    } else if (char === "," || (char === "." && text[end + 1] === ".")) {
      separator = true;
    }
  }
  return false;
}

/**
 * Returns true when shell text holds an expansion the parser cannot follow: a command
 * substitution (backtick or `$(`), a process substitution (`<(`, `>(`), or unquoted `((`
 * arithmetic, whose `;` and `<` the statement splitter misreads (hiding a C-style
 * `for ((...)) do rm ...` body), unquoted brace expansion (`r{m,}`, `.e{nv,}`, `{1..3}`,
 * `{rm,-rf,' ',x}`), which turns one word into several that the tokenizer cannot see, or an
 * extglob pattern (`@(rm)`, `!(x)`), which bash expands once `shopt -s extglob` is set.
 * `{}`, `${var}`, and `{ cmd; }` groups are not brace expansions. Text inside single quotes
 * is skipped, because the shell does not expand it. A `[[ ... ]]` test that starts a command
 * may use extglob operators, because bash matches them there as a pattern, not as file names;
 * the test ends at its `]]` or at the first `;`, `&`, `|`, or newline.
 * @param {string} text
 * @returns {boolean}
 */
export function hasUnanalyzableExpansion(text) {
  let inTestCommand = false;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (char === "\\" && !inSingleQuote) {
      escape = true;
      continue;
    }
    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (!inSingleQuote) {
      if (char === "`") {
        return true;
      }
      if (
        (char === "$" || char === "<" || char === ">") &&
        text[i + 1] === "("
      ) {
        return true;
      }
      // Bash 5.3 runs `${ cmd; }` and `${| cmd; }` in the current shell and substitutes the result
      if (
        char === "$" &&
        text[i + 1] === "{" &&
        /[\s|]/.test(text[i + 2] ?? "")
      ) {
        return true;
      }
      if (!inDoubleQuote && char === "(" && text[i + 1] === "(") {
        return true;
      }
      if (
        !inDoubleQuote &&
        char === "[" &&
        text[i + 1] === "[" &&
        isCommandPosition(text, i)
      ) {
        inTestCommand = true;
      } else if (
        inTestCommand &&
        (/[;&|\n]/.test(char) || (char === "]" && text[i + 1] === "]"))
      ) {
        inTestCommand = false;
      }
      if (
        !inDoubleQuote &&
        !inTestCommand &&
        char === "(" &&
        /[@+!?*]/.test(text[i - 1] ?? "")
      ) {
        return true;
      }
      if (
        !inDoubleQuote &&
        char === "{" &&
        text[i - 1] !== "$" &&
        isBraceExpansion(text, i)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Parses one statement (as produced by splitStatements) into the executables it runs.
 * Function definitions are denied outright because their bodies cannot be analysed, and so
 * is any statement with a substitution or arithmetic expansion. The top-level command is
 * scanned for those first, but a payload such as `bash -c '...'` is single-quoted there and
 * is only scanned here, once it is unwrapped.
 */
function parseStatement(statement, depth = 0) {
  if (
    FUNCTION_DEFINITION.test(statement) ||
    hasUnanalyzableExpansion(statement)
  ) {
    return [denyMarker()];
  }
  return extractExecutables(tokenize(statement), depth);
}

/**
 * Letters whose Unicode case folding is ASCII. macOS APFS and other case-insensitive file
 * systems fold names this way, so `.gemini/ſettings.json` and `ﬅ` open `settings.json` and
 * `st`. JS toLowerCase leaves most of them as they are. None is shell syntax, so replacing them
 * keeps word boundaries. NUL is removed too: Gemini CLI strips it from file-tool paths before it
 * opens them (`.ge\0mini/settings.json` is `.gemini/settings.json`), and bash ends a word at it,
 * so removing it only shows the checks more of a command.
 */
const FILESYSTEM_CASE_FOLDS = {
  "\u0000": "",
  "\u00DF": "ss",
  "\u017F": "s",
  "\u1E9E": "ss",
  "\u212A": "k",
  "\uFB00": "ff",
  "\uFB01": "fi",
  "\uFB02": "fl",
  "\uFB03": "ffi",
  "\uFB04": "ffl",
  "\uFB05": "st",
  "\uFB06": "st",
};
const FILESYSTEM_CASE_FOLD_PATTERN = new RegExp(
  `[${Object.keys(FILESYSTEM_CASE_FOLDS).join("")}]`,
  "g",
);

/**
 * Replaces the letters a case-insensitive file system folds to ASCII, in a string or in every
 * string inside an array or object, so the checks see the name the file system opens.
 * @param {unknown} value
 * @returns {unknown}
 */
export function foldFilesystemCase(value) {
  if (typeof value === "string") {
    return value.replace(
      FILESYSTEM_CASE_FOLD_PATTERN,
      (ch) => FILESYSTEM_CASE_FOLDS[ch],
    );
  }
  if (Array.isArray(value)) {
    return value.map(foldFilesystemCase);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key, foldFilesystemCase(v)]),
    );
  }
  return value;
}

/**
 * Decodes the body of an ANSI-C quoted string (`$'...'`) the way bash does. bash ends the
 * string at a NUL character, so the rest is dropped. Octal and hex escapes are bytes, so a run
 * of them is read as UTF-8 (`\305\277` is `ſ`), as bash writes them out in a UTF-8 locale.
 * @param {string} body - The text between `$'` and the closing quote
 * @returns {string}
 */
function decodeAnsiCString(body) {
  const simple = {
    a: "\x07",
    b: "\b",
    e: "\x1b",
    E: "\x1b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
  };
  let out = "";
  let bytes = [];
  const flushBytes = () => {
    if (bytes.length) {
      out += Buffer.from(bytes).toString("utf-8");
      bytes = [];
    }
  };
  for (let i = 0; i < body.length; i++) {
    let ch = body[i];
    if (ch === "\\" && i + 1 < body.length) {
      const next = body[++i];
      let match;
      let byte = null;
      if (next in simple) {
        ch = simple[next];
      } else if (
        next === "\\" ||
        next === "'" ||
        next === '"' ||
        next === "?"
      ) {
        ch = next;
      } else if ((match = /^[0-7]{1,3}/.exec(body.slice(i)))) {
        byte = parseInt(match[0], 8) & 0xff;
        i += match[0].length - 1;
      } else if (
        next === "x" &&
        (match = /^[0-9A-Fa-f]{1,2}/.exec(body.slice(i + 1)))
      ) {
        byte = parseInt(match[0], 16);
        i += match[0].length;
      } else if (
        (next === "u" || next === "U") &&
        (match = /^[0-9A-Fa-f]+/.exec(body.slice(i + 1)))
      ) {
        const digits = match[0].slice(0, next === "u" ? 4 : 8);
        const code = parseInt(digits, 16);
        ch = code <= 0x10ffff ? String.fromCodePoint(code) : "";
        i += digits.length;
      } else if (next === "c" && i + 1 < body.length) {
        ch = String.fromCodePoint(body.charCodeAt(++i) & 0x1f);
      } else {
        ch = `\\${next}`;
      }
      if (byte !== null) {
        if (byte === 0) {
          break;
        }
        bytes.push(byte);
        continue;
      }
    }
    flushBytes();
    if (ch === "\0") {
      break;
    }
    out += ch;
  }
  flushBytes();
  return foldFilesystemCase(out);
}

/** Thrown when shell text cannot be normalized safely; the hook then denies the command. */
class UnanalyzableShellError extends Error {}

/**
 * Rewrites shell text so the quote-aware scanners (splitStatements, tokenize,
 * hasUnanalyzableExpansion) read it the way bash does. In each of these cases an apostrophe is
 * literal text to bash, but would open a quote for the scanners and hide every later command:
 * - A comment (`#` at the start of a word, outside quotes) is removed up to the end of the line.
 * - An ANSI-C string (`$'it\'s'`) is decoded and written as a plain single-quoted string. A
 *   locale string (`$"…"`) is refused, because a message catalog can translate it into anything.
 * - The body of a here-document is removed and `<<DELIM` becomes the here-string `<<< DELIM`,
 *   so the command still reads stdin. An unquoted delimiter expands the body, so a body with a
 *   command substitution (`$(` or a backtick) cannot be analysed.
 * - A line continuation (backslash-newline outside single quotes and here-document bodies) is
 *   removed, as bash removes it before splitting words. After a `$` or `<` it could join an
 *   ANSI-C string or a here-document operator this scan has already passed, so it is refused.
 * Inside a parameter expansion (`${…}`), an arithmetic expansion (`$[…]`), or an extglob group
 * (`@(…)`), bash reads `#` and `<<` as literal text, so a comment or here-document there is
 * refused, as is a newline while a here-document is pending. A quote inside a `${…}` within
 * double quotes is refused too, because bash nests quotes there.
 * Text that ends inside a quote cannot be analysed either. The output is a fixed point: it
 * normalizes to itself.
 * @param {string} src - Shell text
 * @param {string[]} [heredocBodies] - When given, receives the text of each here-document body
 * @returns {string}
 * @throws {UnanalyzableShellError}
 */
export function normalizeShellSource(src, heredocBodies) {
  let out = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escape = false;
  // Whether the next unquoted character starts a word, where `#` starts a comment
  let wordStart = true;
  // Here-documents whose bodies start after the current line
  let pending = [];
  // Unquoted, unescaped `$` characters directly before the current one. An odd count means
  // the previous `$` is unpaired, so `$'` here is `$$` (the PID) followed by a plain quote.
  let dollarRun = 0;
  // Closers of the open unquoted `${…}`, `$[…]` and extglob `@(…)` groups. Bash reads `#` and
  // `<<` as plain text inside them, so a comment or here-document there is refused rather than
  // removed, which would hide the text after it from every check.
  const groups = [];
  // Open `${…}` braces inside the current double-quoted string. Bash nests quotes there
  // (`"${x:-"'"}"` is one string), which the flat quote toggles here and in every later scanner
  // cannot follow, so a quote inside one is refused.
  let quotedBraces = 0;

  for (let i = 0; i < src.length; i++) {
    const char = src[i];
    if (escape) {
      out += char;
      escape = false;
      dollarRun = 0;
      continue;
    }
    if (inSingleQuote) {
      out += char;
      inSingleQuote = char !== "'";
      continue;
    }
    if (inDoubleQuote) {
      if (char === "\\" && src[i + 1] === "\n") {
        i++;
        continue;
      }
      if (quotedBraces > 0 && (char === '"' || char === "'")) {
        throw new UnanalyzableShellError(
          "Quote inside a parameter expansion within double quotes",
        );
      }
      out += char;
      if (char === "{" && (quotedBraces > 0 || dollarRun % 2 === 1)) {
        quotedBraces++;
      } else if (char === "}" && quotedBraces > 0) {
        quotedBraces--;
      }
      dollarRun = char === "$" ? dollarRun + 1 : 0;
      if (char === "\\") {
        escape = true;
      } else if (char === '"') {
        inDoubleQuote = false;
      }
      continue;
    }
    if (
      groups.length > 0 &&
      ((char === "#" && wordStart) || (char === "<" && src[i + 1] === "<"))
    ) {
      throw new UnanalyzableShellError(
        "Comment or here-document inside an expansion or extglob group",
      );
    }
    if (groups.length > 0 && char === "\n" && pending.length > 0) {
      throw new UnanalyzableShellError(
        "Here-document body inside an expansion or extglob group",
      );
    }
    // Bash separates words only on space, tab and newline, so `#` after \r or NBSP is not a comment
    if (char === "#" && wordStart) {
      while (i + 1 < src.length && src[i + 1] !== "\n") {
        i++;
      }
      continue;
    }
    // Bash translates a locale string (`$"…"`) through the message catalog that TEXTDOMAIN and
    // TEXTDOMAINDIR select, so its text can become anything.
    if (char === "$" && src[i + 1] === '"' && dollarRun % 2 === 0) {
      throw new UnanalyzableShellError("Locale-translated string");
    }
    if (char === "$" && src[i + 1] === "'" && dollarRun % 2 === 0) {
      let end = i + 2;
      while (end < src.length && src[end] !== "'") {
        end += src[end] === "\\" ? 2 : 1;
      }
      if (end >= src.length) {
        throw new UnanalyzableShellError("Unterminated ANSI-C string");
      }
      out += `'${decodeAnsiCString(src.slice(i + 2, end))
        .split("'")
        .join("'\\''")}'`;
      i = end;
      wordStart = false;
      dollarRun = 0;
      continue;
    }
    if (char === "<" && src[i + 1] === "<" && src[i + 2] === "<") {
      out += "<<<";
      i += 2;
      wordStart = true;
      dollarRun = 0;
      continue;
    }
    if (char === "<" && src[i + 1] === "<") {
      let j = i + 2;
      const stripTabs = src[j] === "-";
      if (stripTabs) {
        j++;
      }
      while (src[j] === " " || src[j] === "\t") {
        j++;
      }
      const wordStartIdx = j;
      let quote = "";
      for (; j < src.length; j++) {
        const c = src[j];
        if (quote) {
          if (c === quote) {
            quote = "";
          } else if (quote === '"' && c === "\\") {
            // Inside double quotes a backslash still escapes the next character (\" does not close)
            j++;
          }
        } else if (c === "'" || c === '"') {
          quote = c;
        } else if (c === "\\") {
          j++;
        } else if (/[ \t\n;&|()<>]/.test(c)) {
          break;
        }
      }
      const word = src.slice(wordStartIdx, j);
      if (!word || quote) {
        throw new UnanalyzableShellError("Here-document without a delimiter");
      }
      if (/[$`]/.test(word)) {
        // Bash removes $'…'/$"…" quoting from the delimiter; rather than mirror that, refuse it
        throw new UnanalyzableShellError(
          "Here-document delimiter with an expansion",
        );
      }
      if (word.includes("\\\n")) {
        throw new UnanalyzableShellError(
          "Here-document delimiter with a line continuation",
        );
      }
      const delimiter = heredocDelimiter(word);
      pending.push({ delimiter, stripTabs, expands: !/['"\\]/.test(word) });
      out += `<<< ${word}`;
      i = j - 1;
      wordStart = false;
      dollarRun = 0;
      continue;
    }
    if (char === "\n" && pending.length > 0) {
      out += char;
      let lineStart = i + 1;
      for (const doc of pending) {
        let body = "";
        let closed = false;
        while (lineStart < src.length) {
          let line = "";
          // In a body with an unquoted delimiter, bash joins a line ending in an unescaped
          // backslash with the next one before comparing it with the delimiter.
          for (;;) {
            const newline = src.indexOf("\n", lineStart);
            const lineEnd = newline === -1 ? src.length : newline;
            let part = src.slice(lineStart, lineEnd);
            lineStart = lineEnd + 1;
            // <<- strips leading tabs while the joined line is still empty, as bash does
            if (doc.stripTabs && !line) {
              part = part.replace(/^\t+/, "");
            }
            const continues =
              doc.expands &&
              newline !== -1 &&
              /(?:^|[^\\])(?:\\\\)*\\$/.test(part);
            line += continues ? part.slice(0, -1) : part;
            if (!continues) {
              break;
            }
          }
          if (line === doc.delimiter) {
            closed = true;
            break;
          }
          body += `${line}\n`;
        }
        if (!closed) {
          // Bash may close the body somewhere this scan did not, and run what follows unchecked
          throw new UnanalyzableShellError(
            "Here-document without its closing delimiter",
          );
        }
        if (doc.expands && /`|\$\(/.test(body.replace(/\\[\s\S]/g, ""))) {
          throw new UnanalyzableShellError(
            "Command substitution in a here-document",
          );
        }
        heredocBodies?.push(body);
      }
      pending = [];
      // Continue with the newline that ends the last delimiter line, which ends the statement
      i = lineStart - 2;
      wordStart = true;
      dollarRun = 0;
      continue;
    }
    if (char === "\\" && src[i + 1] === "\n") {
      if (/[$<]$/.test(out)) {
        throw new UnanalyzableShellError("Line continuation after `$` or `<`");
      }
      // Bash removes the pair before splitting words, so wordStart and dollarRun carry over
      i++;
      continue;
    }
    out += char;
    const top = groups[groups.length - 1];
    if ((char === "{" || char === "[") && dollarRun % 2 === 1) {
      groups.push(char === "{" ? "}" : "]");
    } else if (char === "(" && /[?*+@!]/.test(out[out.length - 2])) {
      // The output, not the input, so a removed line continuation does not split `@(`. An escaped
      // `\@(` also counts; bash rejects it as a syntax error, so refusing more there is harmless.
      groups.push(")");
    } else if (char === top) {
      groups.pop();
    } else if (
      (top === "}" && char === "{") ||
      (top === "]" && char === "[") ||
      (top === ")" && char === "(")
    ) {
      // Bash counts nested pairs of the group's own bracket
      groups.push(top);
    }
    dollarRun = char === "$" ? dollarRun + 1 : 0;
    if (char === "\\") {
      escape = true;
      wordStart = false;
    } else if (char === "'") {
      inSingleQuote = true;
      wordStart = false;
    } else if (char === '"') {
      inDoubleQuote = true;
      wordStart = false;
    } else {
      wordStart = /[ \t\n;&|()<>]/.test(char);
    }
  }
  if (inSingleQuote || inDoubleQuote) {
    throw new UnanalyzableShellError("Unterminated quote");
  }
  return out;
}

/**
 * Splits a compound command string into individual statements
 * separated by ;, &&, ||, |, &, or newlines, ignoring separators inside quotes.
 * The text is normalized first (comments, ANSI-C strings, here-document bodies).
 * @throws {UnanalyzableShellError}
 */
function splitStatements(rawCmdStr) {
  const cmdStr = normalizeShellSource(rawCmdStr);
  const statements = [];
  let current = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escape = false;
  // True when the previous character was an unquoted, unescaped `<` or `>`.
  let afterRedirect = false;

  for (let i = 0; i < cmdStr.length; i++) {
    const char = cmdStr[i];
    const followsRedirect = afterRedirect;
    afterRedirect = false;

    if (escape) {
      if (char === "\n") {
        escape = false;
        continue;
      }
      current += char;
      escape = false;
      continue;
    }

    if (char === "\\" && !inSingleQuote) {
      escape = true;
      current += char;
      continue;
    }

    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      current += char;
      continue;
    }

    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      current += char;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote) {
      // `2>&1`, `<&3`, `&>log`, and `>|log` are redirects, not `&` or `|` separators.
      if (
        (char === "&" && (followsRedirect || cmdStr[i + 1] === ">")) ||
        (char === "|" && followsRedirect && cmdStr[i - 1] === ">")
      ) {
        current += char;
        continue;
      }
      if (char === "<" || char === ">") {
        afterRedirect = true;
        current += char;
        continue;
      }
      if (char === "\n" || char === ";") {
        if (current.trim()) {
          statements.push(current.trim());
        }
        current = "";
        continue;
      }
      if (char === "&" || char === "|") {
        if (cmdStr[i + 1] === char) {
          if (current.trim()) {
            statements.push(current.trim());
          }
          current = "";
          i++;
          continue;
        } else {
          if (current.trim()) {
            statements.push(current.trim());
          }
          current = "";
          continue;
        }
      }
    }

    current += char;
  }

  if (current.trim()) {
    statements.push(current.trim());
  }

  return statements;
}

/**
 * Applies bash's quote removal to a here-document delimiter word: quotes are dropped, an unquoted
 * backslash keeps the next character, and inside double quotes a backslash is dropped only before
 * `\`, `"`, `$`, a backtick, or a newline. Inside single quotes everything is literal.
 * @param {string} word - Delimiter word as written
 * @returns {string}
 */
export function heredocDelimiter(word) {
  let out = "";
  let quote = "";
  for (let k = 0; k < word.length; k++) {
    const c = word[k];
    if (quote === "'") {
      if (c === "'") {
        quote = "";
      } else {
        out += c;
      }
    } else if (quote === '"') {
      if (c === '"') {
        quote = "";
      } else if (c === "\\" && /[\\"$`\n]/.test(word[k + 1] ?? "")) {
        out += word[++k];
      } else {
        out += c;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === "\\") {
      out += word[++k] ?? "";
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * Token that tokenize emits for an unquoted redirect: input (`<`, `<<`, `<<-`, `<<<`, `<>`) or
 * output (`>`, `>>`, `>|`, `&>`, `&>>`, `>&file`). The word after it is the redirect's file,
 * here-document delimiter, or here-string, not an argument of the command. The NUL character
 * cannot appear in a shell word.
 */
const REDIRECT = "\u0000<";

/**
 * Tokenizes a single command statement into words, respecting quotes. A redirect becomes the
 * REDIRECT token, and a file descriptor number written right before it (`0<file`, `2>log`) or
 * the `&` of `&>` is dropped. A descriptor duplication or close (`2>&1`, `>&-`) has no file
 * word and is dropped entirely.
 */
function tokenize(statement) {
  const tokens = [];
  let current = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escape = false;
  // True when the last character added to `current` was an unquoted, unescaped `&`.
  let afterAmpersand = false;

  for (let i = 0; i < statement.length; i++) {
    const char = statement[i];
    const followsAmpersand = afterAmpersand;
    afterAmpersand = false;

    if (escape) {
      if (char === "\n") {
        escape = false;
        continue;
      }
      current += char;
      escape = false;
      continue;
    }

    if (char === "\\" && !inSingleQuote) {
      escape = true;
      continue;
    }

    if (char === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }

    if (char === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote) {
      if (char === "{" && statement[i + 1] === "}") {
        current += "{}";
        i++;
        continue;
      }
      if (char === "<") {
        if (current && !/^\d+$/.test(current)) {
          tokens.push(current);
        }
        current = "";
        let count = 1;
        while (statement[i + 1] === "<") {
          count++;
          i++;
        }
        if (
          (count === 2 && statement[i + 1] === "-") ||
          (count === 1 && statement[i + 1] === ">")
        ) {
          i++;
        }
        tokens.push(REDIRECT);
        continue;
      }
      if (char === ">") {
        const word = followsAmpersand ? current.slice(0, -1) : current;
        if (word && !/^\d+$/.test(word)) {
          tokens.push(word);
        }
        current = "";
        if (statement[i + 1] === ">" || statement[i + 1] === "|") {
          i++;
        }
        if (statement[i + 1] === "&") {
          i++;
          const dup = /^(?:\d+|-)(?=$|[\s;|&()<>])/.exec(
            statement.slice(i + 1),
          );
          if (dup) {
            i += dup[0].length;
            continue;
          }
        }
        tokens.push(REDIRECT);
        continue;
      }
      if (char === "&") {
        afterAmpersand = true;
        current += char;
        continue;
      }
      // \s is wider than bash's word separators (space, tab, newline): it also splits on \r, \v, \f,
      // and NBSP. normalizeShellSource has already applied bash's rules, so the extra splits only
      // produce more words to check, which fails safe.
      if (
        /\s/.test(char) ||
        char === "(" ||
        char === ")" ||
        char === "{" ||
        char === "}"
      ) {
        if (current) {
          tokens.push(current);
          current = "";
        }
        continue;
      }
    }

    current += char;
  }

  if (current) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Extracts the executable base name and recursively unwraps
 * shell interpreters (-c, -e) and command wrappers (command, sudo, env, etc.).
 * Returns a list of all identified executables to check.
 */
function extractExecutables(rawTokens, depth = 0) {
  if (depth > 5) {
    throw new Error("Recursion depth exceeded");
  }
  const executables = [];
  // The shell removes redirects before it runs the command, so their words are not arguments:
  // in `python3 <<'EOF'` the delimiter is not a script operand, and python3 reads its code from
  // stdin; in `echo x | bash 2>log` bash still reads stdin, and in `git stash > list` the stash
  // is pushed. The redirect files are kept as a pseudo-executable so the path rules still see
  // them (`cat < .env`, `echo x > .gemini/settings.json`).
  const tokens = [];
  const redirectWords = [];
  for (let i = 0; i < rawTokens.length; i++) {
    if (rawTokens[i] !== REDIRECT) {
      tokens.push(rawTokens[i]);
    } else if (i + 1 < rawTokens.length && rawTokens[i + 1] !== REDIRECT) {
      redirectWords.push(rawTokens[++i]);
    }
  }
  if (redirectWords.length > 0) {
    if (
      redirectWords.some((word) =>
        isPathBlacklisted(
          path.posix.normalize(word.replace(/\\/g, "/").toLowerCase()),
        ),
      )
    ) {
      return [denyMarker()];
    }
    executables.push({ executable: "<", baseName: "<", args: redirectWords });
  }
  let idx = 0;

  while (idx < tokens.length) {
    const token = tokens[idx];

    // Skip environment variable assignments like FOO=bar, unless the variable's value
    // would be executed as a command (e.g. GIT_SSH_COMMAND='...').
    if (ASSIGNMENT_WORD.test(token)) {
      if (isUnsafeAssignmentWord(token) || assignsProtectedPath(token)) {
        executables.push(denyMarker());
        return executables;
      }
      idx++;
      continue;
    }

    // Skip reserved words that precede a command (`if rm -rf x`, `do rm -rf x`).
    if (SHELL_RESERVED_WORDS.has(token)) {
      idx++;
      continue;
    }
    // A loop header (`for f in a b`) only lists words; nothing in it is executed, but the
    // words are still path-checked, so `for f in .env; do cat "$f"; done` is denied. A body
    // on the same statement (`for f do rm x`) starts after `do` and is analysed as usual.
    if (LOOP_HEADER_WORDS.has(token)) {
      const doIdx = tokens.indexOf("do", idx + 1);
      executables.push({
        executable: token,
        baseName: token,
        args: tokens.slice(idx + 1, doIdx === -1 ? undefined : doIdx),
      });
      if (doIdx === -1) {
        return executables;
      }
      idx = doIdx + 1;
      continue;
    }
    if (UNPARSEABLE_WORDS.has(token)) {
      executables.push(denyMarker());
      return executables;
    }

    const baseName = canonicalInterpreterName(
      path.basename(token).toLowerCase(),
    );

    if (baseName.includes("$")) {
      executables.push({ executable: "rm", baseName: "rm", args: [] });
      return executables;
    }
    // A command name with glob characters (`/bin/r[m]`, `gi?`) is expanded by the shell, so
    // the command that runs is not known. `[` and `[[` are the test commands.
    if (
      /[*?]/.test(baseName) ||
      (baseName.includes("[") && token !== "[" && token !== "[[")
    ) {
      executables.push(denyMarker());
      return executables;
    }

    // Development environment wrappers run a command given in their arguments: the command
    // words are analysed as the next executable, and a `nix-shell --run` string as statements.
    const devEnv = devEnvCommand(baseName, tokens.slice(idx + 1));
    if (devEnv) {
      executables.push({
        executable: token,
        baseName,
        args: tokens.slice(idx + 1),
      });
      if (devEnv.stringAt !== undefined) {
        for (const stmt of splitStatements(tokens[idx + 1 + devEnv.stringAt])) {
          executables.push(...parseStatement(stmt, depth + 1));
        }
        return executables;
      }
      idx += 1 + devEnv.commandAt;
      continue;
    }

    // If it's a wrapper like sudo, env, command, exec, bash -c, etc.
    if (SHELL_WRAPPERS.has(baseName)) {
      executables.push({
        executable: token,
        baseName,
        args: tokens.slice(idx + 1),
      });

      idx++;
      const wrapperArgsStart = idx;
      /**
       * Indicates whether a command payload was successfully found and unwrapped
       * from within the current wrapper's arguments. When true, the parser can safely
       * exit the inner argument loop and recursively process the unwrapped payload,
       * preventing the wrapper's own flags from being misidentified as bare executables.
       */
      let payloadFoundInWrapper = false;
      /** Indexes of options that may take a value, already read both ways (step 4 below). */
      const maybeValueOptions = new Set();
      while (idx < tokens.length) {
        const flag = tokens[idx];
        // `command -v rm` and `command -V rm` only print how the name resolves.
        if (baseName === "command" && /^-[pvV]*[vV][pvV]*$/.test(flag)) {
          payloadFoundInWrapper = true;
          break;
        }
        if (
          (baseName === "env" || baseName === "sudo") &&
          !flag.startsWith("-") &&
          isOpaqueWrapperAssignment(flag)
        ) {
          executables.push(denyMarker());
          return executables;
        }
        if (ASSIGNMENT_WORD.test(flag)) {
          if (isUnsafeAssignmentWord(flag) || assignsProtectedPath(flag)) {
            executables.push(denyMarker());
            return executables;
          }
          idx++;
          continue;
        }
        if (baseName === "su" && !flag.startsWith("-")) {
          const hasCmdFlag = tokens
            .slice(idx)
            .some(
              (t) =>
                Boolean(t.match(/^-[a-zA-Z]*?c/)) ||
                t === "--command" ||
                t.startsWith("--command="),
            );
          if (hasCmdFlag) {
            idx++;
            continue;
          }
        }
        const isShell =
          baseName === "bash" ||
          baseName === "sh" ||
          baseName === "zsh" ||
          baseName === "su" ||
          baseName === "dash" ||
          baseName === "ash" ||
          baseName === "fish" ||
          baseName === "ksh";
        const isNonShellInterpreter =
          baseName === "node" ||
          baseName === "python" ||
          baseName === "python2" ||
          baseName === "python3" ||
          baseName === "ruby" ||
          baseName === "perl";
        const shellClusterMatch =
          isShell && flag.match(/^-[a-zA-Z]*?c([\s\S]*)$/);
        const isSuCommand =
          baseName === "su" &&
          (flag === "--command" || flag.startsWith("--command="));
        const isNonShellEval =
          isNonShellInterpreter &&
          // python's -c comes from NON_SHELL_EVAL_OPTIONS; node, ruby and perl use -c for a syntax check.
          (flag.startsWith("-e") ||
            flag.startsWith("--eval") ||
            flag.startsWith("--print") ||
            flag.startsWith("-p") ||
            // Short-option clusters that contain the eval option: `perl -ne`, `perl -E`, `python3 -Bc`.
            clusterHasEvalOption(baseName, flag) ||
            // A syntax check reads a file name; an operand that is no plain file name is
            // probably code (`ruby -c 'system("git commit")'`), so it is denied like -e.
            (flag === "-c" &&
              idx + 1 < tokens.length &&
              !PLAIN_FILE_OPERAND.test(tokens[idx + 1])));
        // `env -S`, also inside a cluster (`env -iS'cmd'`), splits its value into the command.
        const envSplitAt =
          baseName === "env" ? shortOptionValueIndex("env", flag, "S") : -1;
        const isEnvSplit =
          envSplitAt !== -1 ||
          (baseName === "env" && flag.startsWith("--split-string"));
        // su and fish take the command as the value of -c; the other shells read it after all the options.
        if (shellClusterMatch && baseName !== "su" && baseName !== "fish") {
          const commandIdx = shellCommandStringIndex(tokens, idx);
          if (commandIdx === -1) {
            executables.push(denyMarker());
            return executables;
          }
          for (const stmt of splitStatements(tokens[commandIdx])) {
            executables.push(...parseStatement(stmt, depth + 1));
          }
          payloadFoundInWrapper = true;
          break;
        }
        if (
          Boolean(shellClusterMatch) ||
          isNonShellEval ||
          isEnvSplit ||
          isSuCommand
        ) {
          const isAttached = shellClusterMatch
            ? shellClusterMatch[1].length > 0
            : isEnvSplit
              ? envSplitAt !== -1
                ? flag.length > envSplitAt + 1
                : flag !== "--split-string"
              : isSuCommand
                ? flag.startsWith("--command=")
                : flag !== "-c" &&
                  flag !== "-e" &&
                  flag !== "--eval" &&
                  flag !== "-p";
          if (!isAttached) {
            idx++;
          }
          if (idx < tokens.length || isAttached) {
            // For standard sh/bash/zsh/su we try to parse the payload as bash statements
            if (isShell || isEnvSplit || isSuCommand) {
              let payloadText;
              if (isAttached) {
                if (shellClusterMatch) {
                  payloadText = shellClusterMatch[1];
                } else if (flag.startsWith("--split-string=")) {
                  payloadText = flag.slice(15);
                } else if (envSplitAt !== -1) {
                  payloadText = flag.slice(envSplitAt + 1);
                } else if (flag.startsWith("--command=")) {
                  payloadText = flag.slice(10);
                } else {
                  payloadText = flag;
                }
              } else {
                payloadText = tokens[idx];
              }
              const payloadStmts = splitStatements(payloadText);
              for (const stmt of payloadStmts) {
                const subExecs = parseStatement(stmt, depth + 1);
                executables.push(...subExecs);
              }
            } else {
              // For non-shell interpreters (node, python, perl, ruby) evaluating
              // arbitrary string payloads is unsafe since we can't parse their AST.
              // We add a synthetic "rm" executable to ensure it is denied.
              executables.push({ executable: "rm", baseName: "rm", args: [] });
            }
            payloadFoundInWrapper = true;
          }
          break; // Stop processing flags for this wrapper
        }

        // Shells also take options with `+` (`bash +o posix`, `bash +x`), which turn an option off.
        if (isShell && /^\+[A-Za-z]+$/.test(flag)) {
          idx += isFlagConsumingArg(baseName, flag) ? 2 : 1;
          continue;
        }
        if (baseName === "tmux" && TMUX_EXEC_SUBCOMMANDS.has(flag)) {
          idx++;
          continue;
        }
        if (baseName === "find") {
          let findIdx = idx;
          while (findIdx < tokens.length) {
            const fToken = tokens[findIdx];
            if (fToken === "-delete") {
              executables.push({ executable: "rm", baseName: "rm", args: [] });
            } else if (
              fToken === "-exec" ||
              fToken === "-execdir" ||
              fToken === "-ok" ||
              fToken === "-okdir"
            ) {
              const terminatorIdx = tokens
                .slice(findIdx + 1)
                .findIndex((t) => t === ";" || t === "+");
              if (terminatorIdx !== -1) {
                // Ensure we only process the payload up to the terminator
                // find substitutes each path for `{}`, so a `{}` command or `sh -c {}` runs file names
                const payload = tokens
                  .slice(findIdx + 1, findIdx + 1 + terminatorIdx)
                  .map((t) => t.split("{}").join(RUNTIME_WORDS));
                const subExecs = extractExecutables(payload, depth + 1);
                executables.push(...subExecs);
                findIdx += terminatorIdx + 1;
              } else {
                // No terminator found, treat as invalid/denied to prevent payload bypass
                executables.push({
                  executable: "rm",
                  baseName: "rm",
                  args: [],
                });
                findIdx = tokens.length;
              }
            }
            findIdx++;
          }
          payloadFoundInWrapper = true;
          break;
        }

        // Check if it's a combined flag and argument, e.g., -Oid_rsa
        // We must check if the flag is a known consuming flag.
        if (flag.startsWith("-")) {
          // 1. Handle explicitly assigned flags like --output=file or -O=file
          if (flag.includes("=")) {
            const assignment = flag
              .slice(flag.indexOf("=") + 1)
              .replace(/^["']|["']$/g, "");
            const canonicalToken = path.posix.normalize(
              assignment.replace(/\\/g, "/").toLowerCase(),
            );
            if (isPathBlacklisted(canonicalToken)) {
              executables.push({ executable: "rm", baseName: "rm", args: [] });
              payloadFoundInWrapper = true;
              break;
            }
            idx++;
            continue;
          }

          // 2. Short options, alone or in a cluster (`-u root`, `-Oid_rsa`, `-Eu root`, `-rn 1`).
          // Like getopt, read the letters until one takes a value: the value is the rest of the
          // word, or else the next word.
          const valueAt = shortOptionValueIndex(baseName, flag);
          if (valueAt !== -1) {
            const attached = flag.slice(valueAt + 1);
            const value = attached.length > 0 ? attached : tokens[idx + 1];
            if (value !== undefined) {
              const arg = value.replace(/^["']|["']$/g, "");
              const canonicalToken = path.posix.normalize(
                arg.replace(/\\/g, "/").toLowerCase(),
              );
              if (isPathBlacklisted(canonicalToken)) {
                executables.push({
                  executable: "rm",
                  baseName: "rm",
                  args: [],
                });
                payloadFoundInWrapper = true;
                break;
              }
            }
            idx += attached.length > 0 ? 1 : 2;
            continue;
          }

          // 3. Handle standard consuming flags with space (idx += 2)
          if (isFlagConsumingArg(baseName, flag)) {
            if (idx + 1 < tokens.length) {
              const arg = tokens[idx + 1].replace(/^["']|["']$/g, "");
              const canonicalToken = path.posix.normalize(
                arg.replace(/\\/g, "/").toLowerCase(),
              );
              if (isPathBlacklisted(canonicalToken)) {
                executables.push({
                  executable: "rm",
                  baseName: "rm",
                  args: [],
                });
                payloadFoundInWrapper = true;
                break;
              }
            }
            idx += 2;
            continue;
          }

          // 4. Any other flag is read as taking no value. An option the wrapper may not list, or
          // an abbreviation (`timeout --sig KILL 5 rm`), may take the next word, so the words
          // after that are also read as the command; the options already read that way are left
          // out of that reading, so each combination is read once. Each such reading is one
          // level deeper, so a wrapper with more such options than the depth limit is denied.
          if (
            wrapperOptionMayTakeValue(baseName, flag) &&
            idx + 1 < tokens.length
          ) {
            const knownOptions = tokens
              .slice(wrapperArgsStart, idx)
              .filter((_, k) => !maybeValueOptions.has(wrapperArgsStart + k));
            executables.push(
              ...extractExecutables(
                [token, ...knownOptions, ...tokens.slice(idx + 2)],
                depth + 1,
              ),
            );
            maybeValueOptions.add(idx);
          }
          idx++;
          continue;
        }
        if (baseName === "timeout" || baseName === "chroot") {
          idx++;
        }
        if (baseName === "tmux") {
          const remaining = tokens.slice(idx).join(" ");
          const payloadStmts = splitStatements(remaining);
          for (const stmt of payloadStmts) {
            const subExecs = parseStatement(stmt, depth + 1);
            executables.push(...subExecs);
          }
          payloadFoundInWrapper = true;
          break;
        }
        // Reached the wrapped payload's executable (e.g. `rm` in `xargs -I {} rm -rf {}`).
        // Breaking here hands control back to the outer loop, which analyzes this token as
        // the next executable (recursively unwrapping it again if it is itself a wrapper).
        break;
      }

      if (payloadFoundInWrapper) {
        return executables;
      }
      // xargs adds words from stdin to its command: in place of the replace string, or after the
      // last word. `echo rm | xargs -I{} {} x`, `xargs sh -c`, and `xargs env` then run a command
      // from stdin, which the RUNTIME_WORDS marker makes visible to the rules below.
      if (baseName === "xargs" && idx < tokens.length) {
        const replace = xargsReplaceString(tokens.slice(wrapperArgsStart, idx));
        if (replace) {
          for (let i = idx; i < tokens.length; i++) {
            tokens[i] = tokens[i].split(replace).join(RUNTIME_WORDS);
          }
        } else {
          tokens.push(RUNTIME_WORDS);
        }
      }
      // `echo 'rm -rf x' | bash` or `bash -s`: the shell reads its commands from stdin, which
      // cannot be analysed. A script operand (`bash script.sh`) is analysed as the executable.
      // Wrappers that start the user's shell when no command follows (`sudo -s`, `sudo -i`,
      // `doas -s`, `su` without -c, `chroot DIR`, `unshare`) read stdin the same way.
      if (
        startsStdinShell(
          baseName,
          tokens.slice(wrapperArgsStart, idx),
          idx >= tokens.length,
        ) ||
        (SHELL_BASE_NAMES.has(baseName) &&
          (idx >= tokens.length ||
            isFileDescriptorPath(tokens[idx]) ||
            tokens
              .slice(wrapperArgsStart, idx)
              .some((t) => /^-[A-Za-z]*s/.test(t) || t === "-")))
      ) {
        executables.push(denyMarker());
        return executables;
      }
      // `echo '...' | node` or `python3 - <<EOF` runs code from stdin, like `node -e`. Flags
      // that run something else (`node --test`) or only print information are allowed.
      if (NON_SHELL_INTERPRETERS.has(baseName)) {
        const interpreterFlags = tokens.slice(wrapperArgsStart, idx);
        if (
          interpreterFlags.includes("-") ||
          isFileDescriptorPath(tokens[idx]) ||
          (idx >= tokens.length &&
            !interpreterFlags.some((t) =>
              interpreterFlagSkipsStdin(baseName, t),
            ))
        ) {
          executables.push(denyMarker());
          return executables;
        }
      }
      continue; // Continue unwrapping outer shell wrapper
    }

    if (/\s/.test(token)) {
      // Wrappers that run their arguments through a shell (`watch 'a; rm -rf x'`) join them with
      // spaces, so this word and the ones after it are parsed as shell statements.
      const payloadStmts = splitStatements(
        [token, ...tokens.slice(idx + 1)].join(" "),
      );
      if (payloadStmts.length > 0) {
        for (const stmt of payloadStmts) {
          executables.push(...parseStatement(stmt, depth + 1));
        }
        break;
      }
    }

    // Standard executable found
    const args = tokens.slice(idx + 1);
    // `export GIT_PAGER='...'` sets the variable for every later command in the session.
    if (
      setsExecEnvVariable(baseName, args) ||
      (DECLARATION_BUILTINS.has(baseName) &&
        args.some(
          (arg) => ASSIGNMENT_WORD.test(arg) && assignsProtectedPath(arg),
        ))
    ) {
      executables.push(denyMarker());
      return executables;
    }
    if (
      (AWK_BINS.has(baseName) && isUnsafeAwkInvocation(args)) ||
      (baseName === "rsync" && isUnsafeRsyncInvocation(args)) ||
      runsPackageShellCommand(baseName, args)
    ) {
      executables.push(denyMarker());
      return executables;
    }
    if (baseName === "flock") {
      executables.push({ executable: token, baseName, args });
      executables.push(...extractFlockExecutables(args, depth));
      return executables;
    }
    // macOS `security` prints keychain secrets (the gh token among them) with
    // `find-*-password -w/-g` and `dump-keychain -d`, and `export` writes keys out.
    if (baseName === "security" && isKeychainSecretRead(args)) {
      executables.push(denyMarker());
      return executables;
    }
    // `hash -p /bin/rm ls` makes a later `ls` run rm.
    if (
      (baseName === "hash" && args.some((arg) => /^-[A-Za-z]*p/.test(arg))) ||
      runsBuiltinCallback(baseName, args)
    ) {
      executables.push(denyMarker());
      return executables;
    }
    // `echo 'rm -rf x' | source /dev/stdin` runs commands read from stdin in the current shell.
    if (
      (baseName === "source" || baseName === ".") &&
      isFileDescriptorPath(args.find((arg) => arg !== "--"))
    ) {
      executables.push(denyMarker());
      return executables;
    }
    // `trap 'rm -rf x' EXIT` runs its first operand as shell code when the signal arrives.
    if (baseName === "trap") {
      executables.push({ executable: token, baseName, args });
      const operands =
        args[0] === "--"
          ? args.slice(1)
          : args.filter((arg, i) => i > 0 || !arg.startsWith("-"));
      const action = operands[0];
      if (action && action !== "-" && operands.length > 1) {
        executables.push(
          ...splitStatements(action).flatMap((stmt) =>
            parseStatement(stmt, depth + 1),
          ),
        );
      }
      return executables;
    }
    const patternOperands = patternOperandIndexes(baseName, args);
    for (const [argIndex, rawToken] of args.entries()) {
      if (patternOperands.has(argIndex)) {
        continue;
      }
      let argToken = rawToken;
      if (argToken.startsWith("-")) {
        if (argToken.includes("=")) {
          argToken = argToken
            .slice(argToken.indexOf("=") + 1)
            .replace(/^["']|["']$/g, "");
        } else if (/^-[a-zA-Z](.+)$/.test(argToken)) {
          const candidate = argToken.slice(2).replace(/^["']|["']$/g, "");
          const candidateNormalized = path.posix.normalize(
            candidate.replace(/\\/g, "/").toLowerCase(),
          );
          if (isPathBlacklisted(candidateNormalized)) {
            argToken = candidate;
          } else {
            continue;
          }
        } else {
          continue;
        }
      }
      if (!argToken || argToken.startsWith("-")) {
        continue;
      }
      const canonicalToken = path.posix.normalize(
        argToken.replace(/\\/g, "/").toLowerCase(),
      );
      if (isPathBlacklisted(canonicalToken)) {
        executables.push({ executable: "rm", baseName: "rm", args: [] });
        return executables;
      }
    }

    executables.push({
      executable: token,
      baseName,
      args,
    });
    break;
  }

  return executables;
}

function isStatementDestructive(statement) {
  const tokens = tokenize(statement);
  if (tokens.length === 0) {
    return false;
  }
  try {
    const execs = parseStatement(statement);
    return execs.some((exec) => DESTRUCTIVE_BINS.has(exec.baseName));
  } catch {
    return true; // Deny if recursion depth exceeded
  }
}

/** gh flags that never take a value, at any command level. */
const GH_BOOLEAN_FLAGS = new Set(["-h", "--help", "--version"]);

/**
 * Returns the first three positionals of a gh command line (its command path), lowercased.
 * @param {string[]} args Arguments after `gh`.
 * @param {boolean} cobraStyle Read it as cobra does: any `--flag` or `-f` without `=`,
 *   other than a known boolean, takes the next word, and `--` ends the command path.
 *   Otherwise only GH_FLAGS_CONSUMING_ARG take a value.
 */
function ghCommandPath(args, cobraStyle) {
  const commandPath = [];
  for (let i = 0; i < args.length && commandPath.length < 3; i++) {
    const arg = args[i];
    if (arg === "--" && cobraStyle) {
      break;
    }
    if (arg.startsWith("-")) {
      const takesValue =
        !arg.includes("=") &&
        (GH_FLAGS_CONSUMING_ARG.has(arg) ||
          (cobraStyle &&
            (arg.startsWith("--") || arg.length === 2) &&
            !GH_BOOLEAN_FLAGS.has(arg)));
      if (takesValue) {
        i++;
      }
      continue;
    }
    commandPath.push(arg.toLowerCase());
  }
  return commandPath;
}

/** git fetch options that take the next word as their value. */
const FETCH_OPTIONS_WITH_ARG = new Set([
  "-j",
  "--jobs",
  "--depth",
  "--deepen",
  "--shallow-since",
  "--shallow-exclude",
  "--negotiation-tip",
  "-o",
  "--server-option",
  "--refmap",
  "--filter",
]);

/**
 * Returns true when `git fetch` arguments write local refs outside refs/remotes/: a
 * command-line refspec whose destination is not a remote-tracking ref (`origin main:main`),
 * or such a `--refmap` (`--refmap=refs/heads/*:refs/heads/*`). A refspec that only updates a
 * remote-tracking ref (`origin +refs/heads/main:refs/remotes/origin/main`) is allowed.
 */
function fetchWritesLocalRefs(subCmdArgs) {
  const positionals = [];
  const refmaps = [];
  for (let i = 0; i < subCmdArgs.length; i++) {
    const arg = subCmdArgs[i];
    if (arg === "--") {
      positionals.push(...subCmdArgs.slice(i + 1));
      break;
    }
    // git also takes a prefix of the option (`--refm=...`), as in isGitLongOption.
    if (isGitLongOption(arg, ["refmap"])) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        refmaps.push(arg.slice(eq + 1));
      } else {
        refmaps.push(subCmdArgs[i + 1] ?? "");
        i++;
      }
      continue;
    }
    if (FETCH_OPTIONS_WITH_ARG.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    positionals.push(arg);
  }
  const writesOutsideRemotes = (refspec) => {
    const clean = refspec.replace(/^["']|["']$/g, "");
    const colon = clean.indexOf(":");
    return colon !== -1 && !clean.slice(colon + 1).startsWith("refs/remotes/");
  };
  return (
    positionals.some((a, i) => i > 0 && writesOutsideRemotes(a)) ||
    refmaps.some(writesOutsideRemotes)
  );
}

/**
 * Returns the indexes of arguments that are name patterns rather than paths the command opens,
 * so they are not checked as protected paths:
 * - the operand of a find test such as `-path` when it only removes names: negated
 *   (`find . -not -path './.git/*'`) or pruned (`-path ./.git -prune -o ...`). A selecting
 *   `-name .env` is still checked, with or without `-exec`: the printed names can drive a command
 *   through a pipe (`find . -name .env | xargs cat`), which this per-statement check cannot see.
 * - grep's `--exclude` and `--exclude-dir` values (`grep -r x --exclude-dir=.git`), which only
 *   remove files from the search. `--include` selects files to read, so it is still checked.
 * @param {string} baseName - Command name
 * @param {string[]} args - Command arguments
 * @returns {Set<number>}
 */
export function patternOperandIndexes(baseName, args) {
  const indexes = new Set();
  if (baseName === "find") {
    args.forEach((arg, i) => {
      if (!FIND_PATTERN_TESTS.has(arg) || i + 1 >= args.length) {
        return;
      }
      let negations = 0;
      while (
        args[i - 1 - negations] === "-not" ||
        args[i - 1 - negations] === "!"
      ) {
        negations++;
      }
      // `-path x -prune -o ...` skips x; without the `-o`, the rest of the expression still runs on x
      const pruned =
        args[i + 2] === "-prune" &&
        (args[i + 3] === "-o" || args[i + 3] === "-or");
      if (negations % 2 === 1 || pruned) {
        indexes.add(i + 1);
      }
    });
  } else if (
    baseName === "grep" ||
    baseName === "egrep" ||
    baseName === "fgrep"
  ) {
    for (let i = 0; i < args.length && args[i] !== "--"; i++) {
      const eq = args[i].indexOf("=");
      if (
        GREP_EXCLUDE_OPTIONS.has(eq === -1 ? args[i] : args[i].slice(0, eq))
      ) {
        indexes.add(i);
        if (eq === -1 && i + 1 < args.length) {
          indexes.add(++i);
        }
      }
    }
  }
  return indexes;
}

function isStatementMutatingGit(statement) {
  const tokens = tokenize(statement);
  if (tokens.length === 0) {
    return false;
  }
  let execs;
  try {
    execs = parseStatement(statement);
  } catch {
    return true; // Deny if recursion depth exceeded
  }

  for (const { baseName, args } of execs) {
    if (baseName !== "git" && baseName !== "gh") {
      continue;
    }

    if (baseName === "gh") {
      // Only the command path is checked: the group (or `api`/`alias`/`config`), its verb, and
      // a nested verb (`gh repo deploy-key add`). Later positionals are values such as a
      // branch name or search text, so `gh pr view fix-close` and search terms stay allowed.
      // The path is read two ways and both must be safe: the way gh's command parser (cobra)
      // reads it, where an unknown flag before the verb takes the next word as its value, and
      // a literal reading where only the known value flags take one.
      const paths = [ghCommandPath(args, true), ghCommandPath(args, false)];
      for (const [noun, verb, ...rest] of paths) {
        // An unknown first word is a gh alias (`gh co` is `gh pr checkout`) or an extension.
        if (noun && !KNOWN_GH_COMMANDS.has(noun)) {
          return true;
        }
        if (
          noun &&
          (MUTATING_GH_NOUNS.has(noun) ||
            GH_NOUN_MUTATING_VERBS.get(noun)?.has(verb))
        ) {
          return true;
        }
        // Only a group with nested groups has a verb in the third word; elsewhere it is a value.
        const commandWords = GH_NESTED_GROUP_NOUNS.has(noun)
          ? [noun, verb, ...rest]
          : [noun, verb];
        if (
          commandWords.some(
            (p) =>
              p !== undefined &&
              (p.includes("$") ||
                MUTATING_GH_VERBS.has(p) ||
                MUTATING_GIT_SUBCOMMANDS.has(p)),
          )
        ) {
          return true;
        }
        // `gh repo clone x/y -- <git flags>` (and `gh repo fork --clone -- ...`, `gh gist clone`)
        // passes the flags after `--` to git clone, so they get the same check as `git clone`.
        const dashDash = args.indexOf("--");
        if (
          (noun === "repo" || noun === "gist") &&
          dashDash !== -1 &&
          cloneArgsRunCommand(args.slice(dashDash + 1))
        ) {
          return true;
        }
        // `gh auth status -t/--show-token` prints the token, like the denied `gh auth token`.
        if (
          noun === "auth" &&
          verb === "status" &&
          args.some(
            (a) =>
              a === "--show-token" ||
              a.startsWith("--show-token=") ||
              (/^-[A-Za-z]*t/.test(a) && !a.startsWith("--")),
          )
        ) {
          return true;
        }
      }
      continue;
    }

    let subCmdIdx = 0;
    while (subCmdIdx < args.length) {
      const arg = args[subCmdIdx];
      if (arg === "-c") {
        // `git -c alias.x='!cmd'`, `-c core.sshCommand=...` and similar run commands.
        if (isUnsafeGitConfigPair(args[subCmdIdx + 1])) {
          return true;
        }
        subCmdIdx += 2;
        continue;
      }
      if (arg.startsWith("-c") && arg.length > 2) {
        // Attached form `-c<key>=<value>`. Current git rejects it, but it is checked the same way
        // as `-c <key>=<value>` in case a git version or wrapper accepts it.
        if (isUnsafeGitConfigPair(arg.slice(2))) {
          return true;
        }
        subCmdIdx++;
        continue;
      }
      // `--git-dir` points git at a config the agent may have written, like GIT_DIR
      if (
        arg.startsWith("--config-env") ||
        arg.startsWith("--exec-path=") ||
        arg === "--git-dir" ||
        arg.startsWith("--git-dir=")
      ) {
        return true;
      }
      if (GIT_GLOBAL_OPTIONS_WITH_ARG.has(arg)) {
        subCmdIdx += 2;
        continue;
      }
      if (arg.startsWith("-")) {
        subCmdIdx++;
        continue;
      }
      break;
    }

    if (subCmdIdx < args.length) {
      const subCmd = args[subCmdIdx].toLowerCase();
      const subCmdArgs = args.slice(subCmdIdx + 1);

      // Options that make git run a command they name (`--upload-pack=...`, `grep -O...`).
      if (subCmdArgs.some((a) => isGitLongOption(a, GIT_EXEC_OPTION_NAMES))) {
        return true;
      }
      if (
        (subCmd === "clone" || subCmd === "ls-remote") &&
        subCmdArgs.some((a) => /^-[a-zA-Z]*u/.test(a) && !a.startsWith("--"))
      ) {
        return true;
      }
      if (
        subCmd === "grep" &&
        subCmdArgs.some((a) => /^-[a-zA-Z]*O/.test(a) && !a.startsWith("--"))
      ) {
        return true;
      }
      const mutatingSubVerbs = GIT_MUTATING_SUBVERBS.get(subCmd);
      // A sub-verb that is only known at run time (`echo drop | xargs git stash`) may mutate.
      const firstSubArg = subCmdArgs.find((a) => !a.startsWith("-"));
      if (
        mutatingSubVerbs &&
        (subCmdArgs.some((a) => mutatingSubVerbs.has(a.toLowerCase())) ||
          firstSubArg?.includes("$"))
      ) {
        return true;
      }
      if (
        subCmd === "replace" &&
        subCmdArgs.length > 0 &&
        !subCmdArgs.some((a) => a === "-l" || a === "--list")
      ) {
        return true;
      }
      // `git fetch origin main:main` updates local branches; refspecs follow the repository.
      if (subCmd === "fetch" && fetchWritesLocalRefs(subCmdArgs)) {
        return true;
      }
      if (subCmd === "clone" && subCmdArgs.some(isCloneHookOption)) {
        return true;
      }

      if (subCmd === "config") {
        const subArgs = args.slice(subCmdIdx + 1);
        // `git config get` and `git config list` are the git 2.46+ spellings of --get and --list.
        // Older git reads `get`/`list` as a key without a section and fails without writing.
        const isQuery =
          subArgs[0] === "get" ||
          subArgs[0] === "list" ||
          subArgs.some(
            (a) =>
              a === "-l" ||
              a === "--list" ||
              a === "--get" ||
              a === "--get-all" ||
              a === "--get-regexp",
          ) ||
          isGitConfigKeyRead(subArgs);
        if (!isQuery) {
          return true;
        }
      } else if (subCmd === "remote") {
        const subArgs = args.slice(subCmdIdx + 1);
        const firstNonFlag = subArgs.find((a) => !a.startsWith("-"));
        if (
          firstNonFlag &&
          (MUTATING_REMOTE_SUBCOMMANDS.has(firstNonFlag.toLowerCase()) ||
            firstNonFlag.includes("$"))
        ) {
          return true;
        }
      } else if (
        subCmd.includes("$") ||
        (MUTATING_GIT_SUBCOMMANDS.has(subCmd) &&
          !isReadOnlyGitForm(subCmd, subCmdArgs)) ||
        // Every credential helper (credential-osxkeychain, credential-netrc, ...) can print a token.
        subCmd.startsWith("credential")
      ) {
        return true;
      }

      if (subCmd === "branch") {
        const subArgs = args.slice(subCmdIdx + 1);
        if (
          subArgs.some(
            (a) =>
              a === "-d" ||
              a === "-D" ||
              a.startsWith("-d") ||
              a.startsWith("-D") ||
              a === "-m" ||
              a === "-M" ||
              a.startsWith("-m") ||
              a.startsWith("-M") ||
              a === "-c" ||
              a === "-C" ||
              a.startsWith("-c") ||
              a.startsWith("-C") ||
              // `-u<upstream>` is the attached form of `-u <upstream>`
              a.startsWith("-u") ||
              a === "-f" ||
              // Long options, also abbreviated (`--del`, `--set-u=x`), as in isGitLongOption.
              isGitLongOption(a, [
                "delete",
                "move",
                "copy",
                "force",
                "set-upstream-to",
                "unset-upstream",
                "edit-description",
              ]),
          )
        ) {
          return true;
        }

        // Only the long form counts as an explicit listing. `-l` means `--list` on git 2.20+,
        // but on older git it meant `--create-reflog`, so `git branch -l <name>` created a
        // branch. The ambiguous short form with a positional is denied (fail-safe); a bare
        // `git branch -l` has no positional and stays allowed, as does `--list <pattern>`.
        const hasExplicitList = subArgs.some(
          (a) => a === "--list" || a.startsWith("--list="),
        );
        const BRANCH_OPTION_WITH_ARG = new Set([
          "--sort",
          "--format",
          "--points-at",
          "--merged",
          "--no-merged",
          "--contains",
          "--no-contains",
        ]);
        let hasPositional = false;
        for (let i = 0; i < subArgs.length; i++) {
          const arg = subArgs[i];
          if (arg.startsWith("-")) {
            if (BRANCH_OPTION_WITH_ARG.has(arg)) {
              i++;
            }
            continue;
          }
          hasPositional = true;
          break;
        }

        if (hasPositional && !hasExplicitList) {
          return true;
        }
      }
      if (subCmd === "tag") {
        const subArgs = args.slice(subCmdIdx + 1);
        if (
          subArgs.some(
            (a) =>
              a === "-d" ||
              a === "-D" ||
              a.startsWith("-d") ||
              a.startsWith("-D") ||
              a === "-a" ||
              a === "-s" ||
              a === "-f" ||
              isGitLongOption(a, ["delete", "force"]),
          )
        ) {
          return true;
        }
        // These filters put `git tag` in list mode, where every positional is a pattern, not a new tag.
        // `-v`/`--verify` only checks the signatures of the named tags.
        const isList = subArgs.some(
          (a) =>
            a === "-l" ||
            a === "--list" ||
            a === "-v" ||
            a === "--verify" ||
            TAG_LIST_FILTERS.has(a.split("=")[0]),
        );
        if (!isList && subArgs.some((a) => !a.startsWith("-"))) {
          return true;
        }
      }
    }
  }
  return false;
}

/** `git symbolic-ref` options that do not write a ref. */
const SYMBOLIC_REF_READ_OPTIONS = new Set([
  "-q",
  "--quiet",
  "--short",
  "--no-short",
  "--recurse",
  "--no-recurse",
]);

/**
 * Reports whether `git symbolic-ref` only reads a ref: one operand (`HEAD`) and only read
 * options. A second operand sets the ref, and `-d`/`--delete`/`-m` write too. A variable
 * could expand to several words, so any `$` counts as a write.
 * @param {string[]} subArgs - The arguments after `symbolic-ref`
 * @returns {boolean}
 */
function isSymbolicRefRead(subArgs) {
  let operands = 0;
  let endOfOptions = false;
  for (const arg of subArgs) {
    if (arg.includes("$")) {
      return false;
    }
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
    } else if (!endOfOptions && arg.startsWith("-")) {
      if (!SYMBOLIC_REF_READ_OPTIONS.has(arg)) {
        return false;
      }
    } else {
      operands++;
    }
  }
  return operands === 1;
}

const TAG_LIST_FILTERS = new Set([
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
]);

/**
 * Reports whether a mutating git subcommand is used only in a read-only form.
 * The sub-verb must be the first argument: `git stash -p list` is a push that stashes `list`.
 * @param {string} subCmd - The git subcommand
 * @param {Array<string>} subArgs - The arguments after the subcommand
 * @returns {boolean} True for `git stash list|show`, `git worktree list`, and a
 *   `git symbolic-ref` read
 */
function isReadOnlyGitForm(subCmd, subArgs) {
  if (subCmd === "symbolic-ref") {
    return isSymbolicRefRead(subArgs);
  }
  if (subCmd === "stash") {
    return subArgs[0] === "list" || subArgs[0] === "show";
  }
  return subCmd === "worktree" && subArgs[0] === "list";
}

/**
 * Returns the file paths named by the diff headers in `text`: unified and context headers
 * (`--- a/x`, `+++ b/x`, `*** x`), `diff --git a/x b/y`, `Index: x`, and git's rename/copy
 * lines. In shell text a header may also start after a quote, `<<<` or a literal `\n`, as in
 * `patch <<< '--- a/x…'` or `printf '--- a/x\n…' | patch`.
 * A name in double quotes is decoded the way git writes it and patch reads it (`\056` is `.`);
 * an unquoted name is returned both as its first word and up to the first tab, since patch
 * accepts names with spaces.
 * @param {string} text - Shell text or a here-document body
 * @returns {string[]}
 */
export function diffHeaderPaths(text) {
  const paths = [];
  // Reads the names in `rest`: quoted names, then unquoted words (or, with `whole`, the rest of the line)
  const readNames = (rest, whole) => {
    const names = [];
    let i = 0;
    while (i < rest.length) {
      if (/\s/.test(rest[i])) {
        i++;
      } else if (rest[i] === '"') {
        let end = i + 1;
        while (end < rest.length && rest[end] !== '"') {
          end += rest[end] === "\\" ? 2 : 1;
        }
        names.push(decodeAnsiCString(rest.slice(i + 1, end)));
        i = end + 1;
      } else {
        const tail = rest.slice(i);
        names.push(tail.split(/\s/)[0]);
        if (whole) {
          names.push(tail.split("\t")[0].trim());
          break;
        }
        i += names[names.length - 1].length;
      }
    }
    return names;
  };
  for (const segment of [
    ...text.split(/\r?\n/),
    ...text.split(/\r?\n|\\n|<<<|['"]/),
  ]) {
    const header = segment.trimStart();
    const single = header.match(/^(?:---|\+\+\+|\*\*\*|Index:)[ \t]+(.*)$/);
    if (single) {
      paths.push(...readNames(single[1], true));
    }
    const git = header.match(/^diff --git[ \t]+(.*)$/);
    if (git) {
      paths.push(...readNames(git[1], false));
    }
    const renamed = header.match(/^(?:rename|copy) (?:from|to) (.*)$/);
    if (renamed) {
      paths.push(...readNames(renamed[1], true));
    }
  }
  return [...new Set(paths.filter(Boolean))];
}

/** A `${name<op>word}` expansion whose word is used when the variable is unset, empty, or set. */
const PARAMETER_EXPANSION_WITH_WORD =
  /\$\{(?:[A-Za-z_]\w*|\d+):?[-=+?]([^{}]*)\}/g;
/**
 * Any other `${...}` expansion (`${x}`, `${x[@]}`, `${x:0:0}`, `${@}`), a `$name`, and a special
 * parameter (`$1`, `$@`, `$*`, `$!`), each of which may be empty.
 */
const PLAIN_PARAMETER_EXPANSION =
  /\$\{[^{}]*\}|\$(?:[A-Za-z_]\w*|[0-9@*#?$!-])/g;

/**
 * Returns the words a parameter expansion in `word` may become, for the path rules: with
 * each `${x:-word}`/`${x-word}`/`${x:=word}`/`${x:+word}` replaced by its word, and with
 * every expansion removed, and each of those split at whitespace. A variable the hook cannot
 * see may be unset or empty, so `cat ${x:-.env}` reads `.env` and `cat .e${x}nv` may read it too.
 * Quotes and backslash escapes are removed after the expansions, so `.e$x""nv` and `.e$x\nv`
 * also become `.env`.
 * @param {string} word - A word of the command, quotes still in place
 * @returns {string[]} The candidates, empty when the word has no expansion
 */
export function parameterExpansionCandidates(word) {
  if (!word.includes("$")) {
    return [];
  }
  const expand = (useWord) => {
    let current = word;
    for (let previous = ""; previous !== current;) {
      previous = current;
      current = current.replace(PARAMETER_EXPANSION_WITH_WORD, (_, value) =>
        useWord ? value : "",
      );
    }
    return current
      .replace(PLAIN_PARAMETER_EXPANSION, "")
      .replace(/\\(.)/g, "$1")
      .replace(/["']/g, "");
  };
  // An unquoted expansion is split into words, so `${x:-"a .env"}` also names `.env`.
  const expanded = [expand(true), expand(false)];
  return [
    ...new Set([
      ...expanded,
      ...expanded.flatMap((candidate) => candidate.split(/\s+/)),
    ]),
  ].filter((candidate) => candidate && candidate !== word);
}

/** `git config` options that only choose where or how a value is read. */
const GIT_CONFIG_READ_FLAGS = new Set([
  "--global",
  "--system",
  "--local",
  "--worktree",
  "--includes",
  "--no-includes",
  "--show-origin",
  "--show-scope",
  "-z",
  "--null",
  "--bool",
  "--int",
  "--bool-or-int",
  "--path",
  "--expiry-date",
]);
/** `git config` read options that take a value (`--file x` or `--file=x`). */
const GIT_CONFIG_READ_VALUE_FLAGS = new Set([
  "-f",
  "--file",
  "--blob",
  "--type",
  "--default",
]);

/**
 * Reports whether `git config` arguments are the read form `git config [options] <key>`:
 * exactly one `section.name` key, no value, and only options that do not write.
 * `git config user.name` prints the value; `git config user.name x` sets it.
 * @param {string[]} subArgs - The arguments after `config`
 * @returns {boolean}
 */
export function isGitConfigKeyRead(subArgs) {
  const keys = [];
  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    if (arg.startsWith("-")) {
      const name = arg.split("=")[0];
      if (GIT_CONFIG_READ_VALUE_FLAGS.has(name)) {
        i += arg.includes("=") ? 0 : 1;
      } else if (!GIT_CONFIG_READ_FLAGS.has(arg)) {
        return false;
      }
    } else {
      keys.push(arg);
    }
  }
  return (
    keys.length === 1 &&
    /^[A-Za-z0-9][\w-]*(?:\.[^\s$]+)?\.[A-Za-z][\w-]*$/.test(keys[0])
  );
}

/** Absolute system directories in BLACKLIST_PATHS, which an assignment value may name freely. */
const SYSTEM_DIR_BLACKLIST = new Set(["/etc/", "/private/", "/var/", "/usr/"]);

/**
 * Env template files that hold no secrets and are meant to be read and committed
 * (`.env.example`, `.env-sample`, `.env_template`).
 */
const ENV_TEMPLATE_NAME = /^\.env[._-](?:example|sample|template)$/;

/**
 * @param {string} target - A lowercased path
 * @param {{ignoreSystemDirs?: boolean}} [options] - ignoreSystemDirs skips the absolute
 *   system directories, for values such as `PATH=/usr/local/bin:$PATH` that name no file
 * @returns {boolean}
 */
function isPathBlacklisted(target, options = {}) {
  if (!target) {
    return false;
  }
  // git names a file in a commit or the index as `<rev>:<path>` (`git show HEAD:.gemini/hooks/x.js`),
  // so each part after a colon is also checked. This is a loop rather than a recursion per colon,
  // so a word with thousands of colons (inline JSON) cannot overflow the stack.
  const colon = target.indexOf(":");
  if (
    colon !== -1 &&
    target
      .slice(colon + 1)
      .split(":")
      .some((part) => isLiteralPathBlacklisted(part, options))
  ) {
    return true;
  }
  return isLiteralPathBlacklisted(target, options);
}

/**
 * The checks of isPathBlacklisted for one path, without splitting it at colons.
 * @param {string} target - A lowercased path
 * @param {{ignoreSystemDirs?: boolean}} [options]
 * @returns {boolean}
 */
function isLiteralPathBlacklisted(target, options) {
  if (!target) {
    return false;
  }
  target = foldFilesystemCase(target);
  // `.agents/` is a symlink farm into `.gemini/`, so check `.agents/x` as `.gemini/x`.
  const canonicalTarget = path.posix
    .normalize(target)
    .replace(/(?<=^|\/)\.agents\//g, ".gemini/");
  const normalizedTarget = canonicalTarget.endsWith("/")
    ? canonicalTarget
    : canonicalTarget + "/";

  // Check for exact match or sub-directory match
  for (const b of BLACKLIST_PATHS) {
    if (options.ignoreSystemDirs && SYSTEM_DIR_BLACKLIST.has(b)) {
      continue;
    }
    const canonicalBlacklist = path.posix.normalize(b);
    const normalizedBlacklist = canonicalBlacklist.endsWith("/")
      ? canonicalBlacklist
      : canonicalBlacklist + "/";

    if (
      normalizedTarget === normalizedBlacklist ||
      normalizedTarget.startsWith(normalizedBlacklist) ||
      (!normalizedBlacklist.startsWith("/") &&
        normalizedTarget.includes("/" + normalizedBlacklist))
    ) {
      return true;
    }
  }

  if (/(?:^|\/)\.git(?:$|\/)/.test(canonicalTarget)) {
    return true;
  }

  if (/(?:^|\/)\.ssh(?:$|\/)/.test(canonicalTarget)) {
    return true;
  }

  // Global git config, where a written `core.fsmonitor`, `core.pager`, or alias would run behind
  // a later read-only git command (the repo's own `.git/config` is covered above).
  if (
    /(?:^|\/)(?:\.gitconfig|\.config\/git\/config)(?:$|\/)/.test(
      canonicalTarget,
    )
  ) {
    return true;
  }

  // Credential stores of git, curl, the AWS CLI, gh, Terraform, Docker, kubectl, gcloud, npm,
  // pip and GnuPG, and the Gemini auth files the README names (`~/.config/gemini/`,
  // `.dev/rc.local.sh`, and the CLI's OAuth tokens: `oauth_creds.json`, the file keychain
  // `gemini-credentials.json`, whose key derives from the host and user names, and the MCP and
  // A2A token files, also under `~/.cache/.gemini/` in the sandbox).
  if (
    /(?:^|\/)(?:\.git-credentials|\.netrc)(?:$|\/)/.test(canonicalTarget) ||
    /(?:^|\/)(?:\.terraform\.d\/credentials\.tfrc\.json|\.docker\/config\.json|\.kube\/config)(?:$|\/)/.test(
      canonicalTarget,
    ) ||
    /(?:^|\/)(?:\.config\/gcloud|\.gnupg|\.npmrc|\.pypirc)(?:$|\/)/.test(
      canonicalTarget,
    ) ||
    /(?:^|\/)(?:\.aws|\.config\/gh|\.config\/gemini)(?:$|\/)/.test(
      canonicalTarget,
    ) ||
    /(?:^|\/)\.gemini\/(?:oauth_creds|gemini-credentials|mcp-oauth-tokens|a2a-oauth-tokens)\.json(?:$|\/)/.test(
      canonicalTarget,
    ) ||
    /(?:^|\/)\.dev\/rc\.local\.sh(?:$|\/)/.test(canonicalTarget)
  ) {
    return true;
  }
  // Terraform's CLI config can hold a `credentials` token. Only the home-directory copy is
  // denied (`~/.terraformrc`, or `terraform.rc` on Windows), because repositories such as
  // this one track a test `.terraformrc` that agents need to read.
  if (
    /^(?:~[^/]*|\$\{?home\}?|\/root|\/(?:users|home)\/[^/]+)\/\.terraformrc$/.test(
      canonicalTarget,
    ) ||
    /(?:^|\/)terraform\.rc$/.test(canonicalTarget)
  ) {
    return true;
  }

  if (
    /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:$|[._-])/.test(
      path.basename(canonicalTarget),
    )
  ) {
    return true;
  }

  if (
    /(?:^|\/)\.gemini\/settings\.json(?:$|\/)/.test(canonicalTarget) ||
    /(?:^|\/)block-restricted-commands\.m?js(?:$|\/)/.test(canonicalTarget)
  ) {
    return true;
  }
  // The other agents' hook wiring: Claude Code's settings (hooks and permission rules) and agy's
  // hooks.json, which the `.agents/` rewrite above checks as `.gemini/hooks.json`.
  if (
    /(?:^|\/)\.claude\/settings(?:\.local)?\.json(?:$|\/)/.test(
      canonicalTarget,
    ) ||
    /(?:^|\/)\.gemini\/hooks\.json(?:$|\/)/.test(canonicalTarget)
  ) {
    return true;
  }
  // Private keys and certificate bundles, and another process's environment.
  if (
    /\.(?:pem|p12|pfx)(?:$|\/)/.test(canonicalTarget) ||
    /^\/proc\/.*\/environ(?:$|\/)/.test(canonicalTarget)
  ) {
    return true;
  }
  // Check for ".env" as an exact filename or path segment (e.g. .env, dir/.env, .env/file, .env.local,
  // .env-prod, .env_local). `.envrc` does not match, because `rc` follows `.env` directly. Templates
  // such as `.env.example` hold no secrets, so they are allowed. A `prod.env` name is not matched,
  // because a shell word such as `process.env` would then be denied.
  if (
    canonicalTarget
      .split("/")
      .some(
        (segment) =>
          /^\.env(?:[._-][^/]*)?$/.test(segment) &&
          !ENV_TEMPLATE_NAME.test(segment),
      )
  ) {
    return true;
  }
  return false;
}

/** Names of the content-search tool: the built-in and the orchestrator's alias. */
const GREP_TOOL_NAMES = new Set([
  "grep_search",
  "GrepSearch",
  "search_file_content",
]);

/**
 * Returns true when `arg` is one of the long options `names`, alone or with `=value`. git's
 * option parser accepts any unambiguous prefix of a long option (`--upl=x` is
 * `--upload-pack=x`, `--templ=dir` is `--template=dir`), so every prefix matches. An
 * ambiguous prefix makes git fail without running anything, so matching it too is harmless.
 * @param {string} arg - One argument
 * @param {string[]} names - Long option names without the leading `--`
 * @returns {boolean}
 */
export function isGitLongOption(arg, names) {
  const m = arg.match(/^--([^=]+)/);
  return m !== null && names.some((name) => name.startsWith(m[1]));
}

/**
 * Returns true for a git clone option that can install hooks that run during the initial
 * checkout: a template directory or a config value (`--template`, `--config`, `-c`).
 * @param {string} a - One argument
 * @returns {boolean}
 */
function isCloneHookOption(a) {
  return (
    isGitLongOption(a, ["template", "config"]) ||
    (/^-[a-zA-Z]*c/.test(a) && !a.startsWith("--"))
  );
}

/**
 * Returns true when git clone options can run a command: a hook option (isCloneHookOption), an
 * option that names a command (GIT_EXEC_OPTION_NAMES, `--upload-pack=...`), or `-u` (upload-pack) in a
 * short-option cluster. These are the `git clone` checks, applied to the options that
 * `gh repo clone` and `gh gist clone` pass to git after `--`.
 * @param {string[]} args - The options passed to git clone
 * @returns {boolean}
 */
export function cloneArgsRunCommand(args) {
  return args.some(
    (a) =>
      isCloneHookOption(a) ||
      isGitLongOption(a, GIT_EXEC_OPTION_NAMES) ||
      (/^-[a-zA-Z]*u/.test(a) && !a.startsWith("--")),
  );
}

/**
 * Protected sample paths, each paired with a decoy that differs only in the protected name.
 * Stripping wildcards misses patterns such as `.gemini/hook?/*.mjs` or `.e*v`, so a glob is
 * also matched against these samples. A glob that matches the sample but not its decoy names
 * the protected path; one that matches both (`**\/*.js`) is a broad wildcard and is left to
 * the tool's default excludes and .gitignore filtering. Because a decoy drops the letters of the
 * protected name, a glob is also compared with two decoys that keep every letter and add a `q`
 * at the start or at the end of each name (see letterDecoy and suffixLetterDecoy). A glob that
 * matches both, such as `**\/*test*` or `**\/*e*`, counts as broad.
 */
const PROTECTED_GLOB_SAMPLES = [
  [".env", ".qqq"],
  [".env.local", ".qqq.local"],
  ["x/.env", "x/.qqq"],
  ["x/.env.local", "x/.qqq.local"],
  [".gemini/hooks", ".gemini/qqqqq"],
  [".gemini/hooks/x.js", ".gemini/qqqqq/x.js"],
  [
    ".gemini/hooks/block-restricted-commands.mjs",
    ".gemini/qqqqq/qqqqqqqqqqqqqqqqqqqqqqqqq.mjs",
  ],
  [".gemini/hooks/constants.mjs", ".gemini/qqqqq/qqqqqqqqq.mjs"],
  [".gemini/hooks/test-vectors.json", ".gemini/qqqqq/qqqqqqqqqqqq.json"],
  [".gemini/settings.json", ".gemini/qqqqqqqq.json"],
  [".agents/hooks/x.js", ".agents/qqqqq/x.js"],
  [
    ".agents/hooks/block-restricted-commands.mjs",
    ".agents/qqqqq/qqqqqqqqqqqqqqqqqqqqqqqqq.mjs",
  ],
  [".agents/hooks/constants.mjs", ".agents/qqqqq/qqqqqqqqq.mjs"],
  [".agents/hooks/test-vectors.json", ".agents/qqqqq/qqqqqqqqqqqq.json"],
  [".git", ".qqq"],
  [".git/config", ".qqq/config"],
  ["x/.git/config", "x/.qqq/config"],
  [".ssh/config", ".qqq/config"],
  ["x/.ssh/config", "x/.qqq/config"],
  ["id_rsa", "qqqqqq"],
  [".dev/rc.local.sh", ".dev/qqqqqqqq.sh"],
  ["x/.gemini/oauth_creds.json", "x/.gemini/qqqqqqqqqqq.json"],
  [".claude/settings.json", ".claude/qqqqqqqq.json"],
  [".claude/settings.local.json", ".claude/qqqqqqqq.local.json"],
  [".agents/hooks.json", ".agents/qqqqq.json"],
  [".gemini/hooks.json", ".gemini/qqqqq.json"],
  ["x/server.pem", "x/server.qqq"],
  ["x/client.p12", "x/client.qqq"],
  ["x/bundle.pfx", "x/bundle.qqq"],
  ["/proc/1/environ", "/proc/1/qqqqqqq"],
];

/**
 * Returns the decoy of a sample path that keeps its letters: each name gets a `q` at its start,
 * before any leading dot (`.gemini/hooks/x.js` becomes `q.gemini/qhooks/qx.js`). A glob that
 * matches the sample but not this decoy anchors a name at its start (`h*`, `test-*`), and a
 * glob that spells a leading dot (`.e*v`, `.*nv*`) anchors it too.
 * @param {string} sample
 * @returns {string}
 */
export function letterDecoy(sample) {
  return sample.replace(/(^|\/)(?=[^/])/g, "$1q");
}

/**
 * Returns the decoy of a sample path that keeps its letters and adds a `q` at the end of each
 * name (`.gemini/hooks/x.js` becomes `.geminiq/hooksq/x.jsq`). A glob that matches the sample
 * but not this decoy anchors a name at its end (`*nv`, `*ettings.json`, `*sa`).
 * @param {string} sample
 * @returns {string}
 */
export function suffixLetterDecoy(sample) {
  return sample.replace(/(?<=[^/])(?=\/|$)/g, "q");
}

/**
 * Returns true when a lowercased, brace-expanded glob matches a protected sample path but
 * neither of its decoys (see PROTECTED_GLOB_SAMPLES). A pattern the matcher rejects is
 * treated as protected, so the hook fails closed, and so is one still being matched at the
 * deadline.
 * @param {string} pattern
 * @param {number} [deadline] - Date.now() value after which the pattern counts as protected
 * @returns {boolean}
 */
export function globTargetsProtectedPath(pattern, deadline = Infinity) {
  if (!/[*?]/.test(pattern)) {
    return false;
  }
  // The samples are repo-relative, so a pattern under a literal prefix such as an absolute
  // dir_path (`/home/u/repo/.gemini/orch*/**`) is also tried from each later segment
  const segments = pattern.split("/");
  const suffixes = [pattern];
  for (let i = 1; i < segments.length && !/[*?[{]/.test(segments[i - 1]); i++) {
    suffixes.push(segments.slice(i).join("/"));
  }
  // matchesGlob has no dot option, so `*` and `**` never match a segment starting with `.`,
  // while the glob tools match dot directories. Each sample is also tried with the leading dot
  // removed from its directory segments (not the last one, so `e*` still misses `.env`), which
  // lets `**/constants.mjs` and `*/hooks/*` reach the hook files.
  const undot = (p) => p.replace(/(^|\/)\.(?=[^/]*\/)/g, "$1");
  // A glob that matches both letter decoys finds the letters anywhere in a name (`**/*test*`),
  // so it is broad; one that misses either anchors a name at its start or end (`.e*v`, `*nv`)
  const names = (suffix, sample, decoy) =>
    path.posix.matchesGlob(sample, suffix) &&
    !path.posix.matchesGlob(decoy, suffix) &&
    !(
      path.posix.matchesGlob(letterDecoy(sample), suffix) &&
      path.posix.matchesGlob(suffixLetterDecoy(sample), suffix)
    );
  try {
    return suffixes.some(
      (suffix) =>
        Date.now() > deadline ||
        PROTECTED_GLOB_SAMPLES.some(
          ([sample, decoy]) =>
            names(suffix, sample, decoy) ||
            names(suffix, undot(sample), undot(decoy)),
        ),
    );
  } catch {
    return true;
  }
}

/**
 * Returns true when a shell word with glob characters names a protected path once its
 * wildcards are removed, so `cat .env*` is checked as `.env`. Unlike the file-tool check
 * this does not match the glob against sample paths, because a shell word may be a regex
 * (`grep '.*' file`), and a word too large to expand is left to the literal check.
 * @param {string} word - A lowercased, normalized shell word
 * @returns {boolean}
 */
export function shellGlobNamesProtectedPath(word) {
  if (!/[*?[]/.test(word)) {
    return false;
  }
  const candidates = expandGlobCandidates(word) || [];
  return candidates.some((candidate) => {
    const normalized = path.posix.normalize(candidate);
    const stripped = normalized
      .replace(/^(?:\*+\/)+/, "x/")
      .replace(/[*?]/g, "");
    return isPathBlacklisted(normalized) || isPathBlacklisted(stripped);
  });
}

/**
 * Commands whose file operands may be written, so a glob operand that bash expands to a single
 * protected file (`tee .gemini/s*.json`) is a write to it. mv, dd, and truncate are denied
 * outright (DESTRUCTIVE_BINS).
 */
const SHELL_WRITE_COMMANDS = new Set(["tee", "cp", "ln", "install", "rsync"]);

/**
 * Returns true when a shell word that is always a file name (a redirect target, or an operand
 * of a SHELL_WRITE_COMMANDS command) is a glob that matches a protected sample path, such as
 * `.gemini/s*.json` or `.gemini/settings.jso?`. Bash expands a redirect target that matches
 * exactly one file, so stripping the wildcards (shellGlobNamesProtectedPath) is not enough
 * there. A word too large to expand counts as protected.
 * @param {string} word - A lowercased, normalized shell word
 * @param {number} deadline - Date.now() value after which the word counts as protected
 * @returns {boolean}
 */
export function shellFileGlobTargetsProtectedPath(word, deadline) {
  if (!/[*?[]/.test(word)) {
    return false;
  }
  const candidates = expandGlobCandidates(word);
  return (
    candidates === null ||
    candidates.some((candidate) =>
      globTargetsProtectedPath(
        path.posix.normalize(candidate).replace(/(?<=.)\/+$/, ""),
        deadline,
      ),
    )
  );
}

/**
 * Returns true when an assignment word such as `f=.env` stores a protected path, which a
 * later `cat "$f"` would read without the path ever appearing as an argument. Each
 * `:`-separated entry of a list value is checked. System directories such as `/usr/` are
 * not counted, so `PATH=/usr/local/bin:$PATH` and `TMPDIR=/var/tmp` are allowed.
 * @param {string} word - An assignment word (NAME=value)
 * @returns {boolean}
 */
export function assignsProtectedPath(word) {
  const value = word.slice(word.indexOf("=") + 1).replace(/^["']|["']$/g, "");
  if (!value) {
    return false;
  }
  return [value, ...value.split(":")].some((entry) => {
    if (!entry) {
      return false;
    }
    const canonical = path.posix.normalize(
      entry.replace(/\\/g, "/").toLowerCase(),
    );
    return (
      isPathBlacklisted(canonical, { ignoreSystemDirs: true }) ||
      shellGlobNamesProtectedPath(canonical)
    );
  });
}

/** Builtins whose `NAME=value` arguments assign variables (`export f=.env`). */
const DECLARATION_BUILTINS = new Set([
  "export",
  "declare",
  "typeset",
  "readonly",
  "local",
]);

/** Most literal candidates one glob may expand to before the hook gives up and denies. */
const MAX_GLOB_CANDIDATES = 256;

/** Most literal candidates all the globs of one file-tool call may expand to. */
const MAX_TOTAL_GLOB_CANDIDATES = 1024;

/**
 * Time the protected-sample matching of one tool call may take before it denies. The hook's
 * timeout in settings.json is 5000 ms, and a timed-out hook does not block the tool.
 */
const GLOB_CHECK_BUDGET_MS = 2000;

/**
 * Lists the characters a bracket class such as `a-cx` matches, expanding
 * ranges. Returns null when the class matches more than MAX_GLOB_CANDIDATES
 * characters, so the caller denies instead of guessing.
 */
export function expandBracketClass(body) {
  const chars = new Set();
  const list = [...body];
  for (let i = 0; i < list.length; i++) {
    if (list[i + 1] === "-" && i + 2 < list.length) {
      const start = list[i].codePointAt(0);
      const end = list[i + 2].codePointAt(0);
      if (end - start + 1 > MAX_GLOB_CANDIDATES) {
        return null;
      }
      for (let code = start; code <= end; code++) {
        chars.add(String.fromCodePoint(code));
      }
      i += 2;
    } else {
      chars.add(list[i]);
    }
    if (chars.size > MAX_GLOB_CANDIDATES) {
      return null;
    }
  }
  return [...chars];
}

/**
 * Rewrites the glob syntax that expandGlobCandidates does not list: a bracket class with a POSIX
 * class (`[[:alpha:]]`) becomes `?`, an extglob group that matches its alternatives
 * (`@(a|b)`, `+(a|b)`) becomes the brace list `{a,b}`, one that may also match nothing
 * (`?(a)`, `*(a)`) becomes `{,a}`, and a negated group `!(a)` becomes `*`. The file tools'
 * glob library turns extglob on, so `.gemini/@(hooks)/x` reads `.gemini/hooks/x`.
 * @param {string} pattern
 * @returns {string}
 */
export function rewriteExtendedGlob(pattern) {
  let out = pattern.replace(/\[[!^]?(?:[^\][]|\[:[a-z]+:\])*\]/g, (match) =>
    match.includes("[:") ? "?" : match,
  );
  for (let prev = ""; prev !== out;) {
    prev = out;
    out = out.replace(/([@+?*!])\(([^()]*)\)/g, (match, kind, body) => {
      const alternatives = body.split("|").join(",");
      if (kind === "!") {
        return "*";
      }
      return kind === "@" || kind === "+"
        ? `{${alternatives}}`
        : `{,${alternatives}}`;
    });
  }
  return out;
}

/**
 * Expands the body of a brace range (`a..c`, `1..10..2`) the way bash and minimatch do.
 * @param {string} body - The text between the braces
 * @returns {string[]|null} The values, or null when the body is not a range. A range longer
 *   than MAX_GLOB_CANDIDATES returns one value more than that, so the caller refuses it.
 */
export function braceRange(body) {
  const match =
    /^(?:(-?\d+)\.\.(-?\d+)|([a-z])\.\.([a-z]))(?:\.\.(-?\d+))?$/i.exec(body);
  if (!match) {
    return null;
  }
  const letters = match[3] !== undefined;
  const start = letters ? match[3].charCodeAt(0) : Number(match[1]);
  const end = letters ? match[4].charCodeAt(0) : Number(match[2]);
  const step = Math.abs(Number(match[5] ?? 1)) || 1;
  const values = [];
  for (
    let v = start;
    start <= end ? v <= end : v >= end;
    v += start <= end ? step : -step
  ) {
    values.push(letters ? String.fromCharCode(v) : String(v));
    if (values.length > MAX_GLOB_CANDIDATES) {
      break;
    }
  }
  return values;
}

/**
 * Expands brace alternatives (`{a,b}`), brace ranges (`{a..c}`, `{1..3}`), and bracket classes (`[ab]`, `[a-c]` with ranges expanded)
 * into literal candidate patterns, so `.[e]nv*` is checked as `.env*` and `.gemini/{hooks,x}/*`
 * as `.gemini/hooks/*`. A negated class (`[!x]`, `[^x]`) can match almost any character, so it
 * becomes `?`. POSIX classes and extglobs are rewritten first (see rewriteExtendedGlob).
 * Returns null when the expansion would exceed MAX_GLOB_CANDIDATES.
 * @param {string} pattern
 * @returns {string[]|null}
 */
export function expandGlobCandidates(pattern) {
  let pending = [rewriteExtendedGlob(pattern)];
  const done = [];
  while (pending.length > 0) {
    const next = [];
    for (const item of pending) {
      const brace = /\{([^{}]*)\}/.exec(item);
      const bracket = /\[(!|\^)?([^\][]*)\]/.exec(item);
      if (brace && (!bracket || brace.index <= bracket.index)) {
        const alts = braceRange(brace[1]) ?? brace[1].split(",");
        for (const alt of alts) {
          next.push(
            item.slice(0, brace.index) +
              alt +
              item.slice(brace.index + brace[0].length),
          );
        }
      } else if (bracket) {
        const before = item.slice(0, bracket.index);
        const after = item.slice(bracket.index + bracket[0].length);
        const chars = bracket[1] ? ["?"] : expandBracketClass(bracket[2]);
        if (chars === null) {
          return null;
        }
        for (const ch of chars.length > 0 ? chars : [""]) {
          next.push(before + ch + after);
        }
      } else {
        done.push(item);
      }
      if (next.length + done.length > MAX_GLOB_CANDIDATES) {
        return null;
      }
    }
    pending = next;
  }
  return done;
}

/** Gemini CLI's edit tool, which finds a relative path that does not exist (see editPathIsSearched). */
const EDIT_TOOL_NAMES = new Set(["replace"]);

/**
 * Returns a path with Gemini CLI's `@file` prefix removed, the way its file tools read a path
 * that does not exist as written (`@.env` opens `.env`), or null when it has no such prefix.
 * @param {unknown} value
 * @returns {string|null}
 */
export function stripAtPrefix(value) {
  if (typeof value !== "string" || !value.startsWith("@") || value.length < 2) {
    return null;
  }
  return value.slice(1).replace(/^[\\/]+/, "");
}

/**
 * Returns a path with its percent-encoding decoded, the way Gemini CLI's resolveToRealPath reads
 * every file-tool path before it opens it (`.gemini/settings%2Ejson` opens `settings.json`), or
 * null when decoding changes nothing or fails (the CLI then uses the path as written). The CLI
 * also converts a `file://` URL there, but only after resolving the path against the working
 * directory, so a tool's path never starts with it at that point.
 * @param {unknown} value
 * @returns {string|null}
 */
export function decodePercentPath(value) {
  if (typeof value !== "string" || !value.includes("%")) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(value);
    return decoded === value ? null : decoded;
  } catch {
    return null;
  }
}

/**
 * Returns a copy of a file-tool input with `transform` applied to each path and glob, or null
 * when it changes none (`transform` returns null for a value it leaves as is). Only the fields
 * the file tools read as paths are changed; the grep tool's `pattern` is a regular expression.
 * @param {string} tool_name
 * @param {unknown} toolInput
 * @param {(value: unknown) => string|null} transform
 * @returns {object|null}
 */
function mapPathFields(tool_name, toolInput, transform) {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) {
    return null;
  }
  const fields = [
    ...new Set([...PATH_KEYS, "include_pattern", "include", "paths"]),
  ];
  if (tool_name === "glob") {
    fields.push("pattern");
  }
  let changed = false;
  const strip = (v) => {
    const mapped = transform(v);
    if (mapped === null) {
      return v;
    }
    changed = true;
    return mapped;
  };
  const copy = { ...toolInput };
  for (const field of fields) {
    copy[field] = Array.isArray(copy[field])
      ? copy[field].map(strip)
      : strip(copy[field]);
  }
  return changed ? copy : null;
}

/**
 * Returns true when Gemini CLI's edit tool would search the workspace for `filePath` instead of
 * opening it: a relative path that does not exist under the working directory, as written or
 * without an `@` prefix. The CLI then edits the one file whose path ends with it
 * (`settings.json` can be `.gemini/settings.json`), which the path rules cannot see.
 * The CLI decides a path is relative before it removes NUL characters, so `\0/settings.json` is
 * searched for too; it then joins the cleaned path onto the working directory to test it.
 * @param {unknown} filePath - The edit tool's file_path, as sent
 * @param {string} cwd - The session's working directory
 * @returns {boolean}
 */
export function editPathIsSearched(filePath, cwd) {
  if (typeof filePath !== "string" || path.isAbsolute(filePath)) {
    return false;
  }
  const clean = filePath.replace(/\0/g, "");
  if (!clean) {
    return false;
  }
  const stripped = stripAtPrefix(clean);
  return ![clean, stripped].some(
    (p) => p !== null && p !== "" && fs.existsSync(path.join(cwd, p)),
  );
}

/**
 * Returns the lowercased non-flag arguments of a command. For git and gh, the values of global
 * flags that take an argument are skipped too.
 * @param {string} baseName
 * @param {string[]} args
 * @returns {string[]}
 */
export function positionalArgs(baseName, args) {
  const consuming =
    baseName === "gh"
      ? GH_FLAGS_CONSUMING_ARG
      : baseName === "git"
        ? GIT_GLOBAL_FLAGS_CONSUMING_ARG
        : undefined;
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("-")) {
      if (consuming?.has(arg)) {
        i++;
      }
      continue;
    }
    positionals.push(arg.toLowerCase());
  }
  return positionals;
}

/**
 * Returns true when `sequence` appears in `list` at the start, or, when `anywhere` is set, at
 * any position.
 * @param {string[]} list
 * @param {string[]} sequence
 * @param {boolean} anywhere
 * @returns {boolean}
 */
export function hasSequence(list, sequence, anywhere) {
  const lastStart = anywhere ? list.length - sequence.length : 0;
  for (let start = 0; start <= lastStart; start++) {
    if (sequence.every((word, i) => list[start + i] === word)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the tool a command really runs: `npx eslint .` and `pnpm exec eslint .` run `eslint`
 * with the arguments that follow it.
 * @param {{baseName: string, args: string[]}} exec
 * @returns {{tool: string, args: string[]}}
 */
export function resolveTool({ baseName, args }) {
  let rest = args;
  if (PACKAGE_MANAGERS.has(baseName)) {
    const subIdx = rest.findIndex((arg) => !arg.startsWith("-"));
    if (subIdx === -1 || (rest[subIdx] !== "exec" && rest[subIdx] !== "dlx")) {
      return { tool: baseName, args };
    }
    rest = rest.slice(subIdx + 1);
  } else if (!PACKAGE_RUNNERS.has(baseName)) {
    return { tool: baseName, args };
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("-")) {
      if (RUNNER_FLAGS_CONSUMING_ARG.has(arg)) {
        i++;
      }
      continue;
    }
    // Strip a version suffix: `eslint@9` and `@scope/pkg@1` run `eslint` and `pkg`.
    return {
      tool: path.basename(arg).toLowerCase().replace(/@.*$/, ""),
      args: rest.slice(i + 1),
    };
  }
  return { tool: baseName, args };
}

/**
 * Returns true when grep is pointed at files or directories (recursive, or given file operands)
 * rather than filtering piped input.
 * @param {string[]} args
 * @returns {boolean}
 */
export function grepSearchesFiles(args) {
  let patternFromFlag = false;
  let operands = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      operands += args.length - i - 1;
      break;
    }
    if (arg === "-") {
      continue; // explicit stdin
    }
    if (arg.startsWith("--")) {
      const name = arg.split("=")[0];
      if (name === "--recursive" || name === "--dereference-recursive") {
        return true;
      }
      patternFromFlag ||= name === "--regexp" || name === "--file";
      if (!arg.includes("=") && GREP_FLAGS_CONSUMING_ARG.has(name)) {
        i++;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      for (let j = 1; j < arg.length; j++) {
        const flag = arg[j];
        if (flag === "r" || flag === "R") {
          return true;
        }
        if (GREP_SHORT_FLAGS_CONSUMING_ARG.includes(flag)) {
          patternFromFlag ||= flag === "e" || flag === "f";
          if (j === arg.length - 1) {
            i++; // the value is the next argument
          }
          break;
        }
      }
      continue;
    }
    operands++;
  }
  return operands > (patternFromFlag ? 0 : 1);
}

/** Conditions referenced by SKILL_ALTERNATIVES `when` keys. */
const SKILL_CONDITIONS = {
  "searches-files": grepSearchesFiles,
  recursive: (args) =>
    args.some((arg) => arg === "--recursive" || /^-[a-zA-Z]*R/.test(arg)),
};

/**
 * Returns the SKILL_ALTERNATIVES entry that replaces one of the parsed commands, if any. The
 * commands include those run by wrappers (`watch 'git status'`, `command git diff`).
 * @param {{baseName: string, args: string[]}[]} execs
 * @returns {{skill: string, scripts: string}|undefined}
 */
export function findSkillAlternative(execs) {
  for (const exec of execs) {
    const { tool, args } = resolveTool(exec);
    const alternative = SKILL_ALTERNATIVES.find(
      (alt) =>
        alt.bins.includes(tool) &&
        (!alt.sequence ||
          hasSequence(positionalArgs(tool, args), alt.sequence, false)) &&
        (!alt.when || SKILL_CONDITIONS[alt.when](args)),
    );
    if (alternative) {
      return alternative;
    }
  }
  return undefined;
}

/** The platform sync script, with or without its extension (`gemini-dir-update.js`). */
const PLATFORM_SYNC_SCRIPT = /^gemini-dir-update(?:\.[cm]?js)?$/;

/** Runtimes that run a JavaScript file named by their first operand. */
const SCRIPT_RUNTIMES = new Set(["node", "bun", "deno", "tsx", "ts-node"]);

/** npm's names for its `run` subcommand. */
const NPM_RUN_SUBCOMMANDS = new Set(["run", "run-script", "rum", "urn"]);

/**
 * Returns true when a parsed command runs the platform sync (`gemini-dir-update.js`), which
 * overwrites `.gemini/` from another checkout, hooks included, so developers run it from a
 * terminal. The script runs as a file (`./gemini-dir-update.js`), through a runtime
 * (`node .gemini/tools/orchestrator/gemini-dir-update.js`), through a package runner, or as the
 * `update` package script (`npm --prefix .gemini run update`). Reading, editing, and testing
 * the script stay allowed: only a runtime's script operand is checked, and the test file
 * (`gemini-dir-update.test.js`) has another name.
 * @param {{executable: string, baseName: string, args: string[]}} exec
 * @returns {boolean}
 */
export function runsPlatformSync(exec) {
  const fileName = (word) =>
    path.posix.basename(word.replace(/\\/g, "/")).toLowerCase();
  if (PLATFORM_SYNC_SCRIPT.test(fileName(exec.executable))) {
    return true;
  }
  const { tool, args } = resolveTool(exec);
  if (PLATFORM_SYNC_SCRIPT.test(tool)) {
    return true;
  }
  if (PACKAGE_MANAGERS.has(tool)) {
    // `--prefix .gemini` puts its value among the positionals, so `run update` may come later.
    const positionals = positionalArgs(tool, args);
    return (
      [...NPM_RUN_SUBCOMMANDS].some((run) =>
        hasSequence(positionals, [run, "update"], true),
      ) ||
      (tool === "yarn" && positionals[0] === "update")
    );
  }
  if (!SCRIPT_RUNTIMES.has(canonicalInterpreterName(tool))) {
    return false;
  }
  // An option may take the next word as its value (`node -r x script.js`), so each operand
  // after an option is checked, up to the first operand that must be the script.
  let afterOption = false;
  for (const arg of args) {
    if (arg.startsWith("-")) {
      afterOption = !arg.includes("=");
      continue;
    }
    if (PLATFORM_SYNC_SCRIPT.test(fileName(arg))) {
      return true;
    }
    if (!afterOption && arg !== "run") {
      return false;
    }
    afterOption = false;
  }
  return false;
}

/**
 * @param {string} name
 * @returns {boolean}
 */
function isSecretName(name) {
  return SECRET_ENV_NAME.test(name);
}

/**
 * Returns true when the command string expands a secret-named variable (`$GITHUB_TOKEN`,
 * `${AWS_SECRET_ACCESS_KEY}`) or uses indirect expansion (`${!name}`, `${!prefix*}`), which
 * hides the variable being read. Quotes are ignored on purpose: nested `bash -c '...'` payloads
 * expand later.
 * @param {string} cmdStr
 * @returns {boolean}
 */
export function readsSecretVariable(cmdStr) {
  if (cmdStr.includes("${!")) {
    return true;
  }
  return Array.from(cmdStr.matchAll(/\$\{?([A-Za-z_]\w*)/g)).some((match) =>
    isSecretName(match[1]),
  );
}

/**
 * Returns true when `env` runs no command, i.e. prints the environment.
 * @param {string[]} args
 * @returns {boolean}
 */
export function envRunsNoCommand(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("-S") || arg.startsWith("--split-string")) {
      return false;
    }
    if (ENV_FLAGS_CONSUMING_ARG.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-") || /^[A-Za-z_]\w*=/.test(arg)) {
      continue;
    }
    return false;
  }
  return true;
}

/**
 * Returns true when a parsed command dumps the environment or prints a secret-named variable.
 * @param {{baseName: string, args: string[]}} exec
 * @returns {boolean}
 */
export function revealsEnvironment({ baseName, args }) {
  const positionals = args.filter((arg) => !arg.startsWith("-"));
  switch (baseName) {
  case "env":
    return envRunsNoCommand(args);
  case "printenv":
    return positionals.length === 0 || positionals.some(isSecretName);
  case "set":
    return args.length === 0;
  case "export":
    return positionals.length === 0;
  case "declare":
  case "typeset":
    return (
      positionals.length === 0 ||
        positionals.some((arg) => !arg.includes("=") && isSecretName(arg))
    );
  case "launchctl":
    return (
      positionals[0] === "getenv" && positionals.slice(1).some(isSecretName)
    );
  case "ps":
    // BSD `ps e`/`ps eww` and macOS `ps -E` print each process's environment.
    return (
      /^[a-z]*e[a-z]*$/i.test(args[0] ?? "") ||
        args.some((arg) => /^-[a-zA-Z]*E/.test(arg))
    );
  default:
    return false;
  }
}

/**
 * Returns true when a parsed command prints credentials (see SECRET_COMMANDS).
 * @param {{baseName: string, args: string[]}} exec
 * @returns {boolean}
 */
export function printsCredentials({ baseName, args }) {
  const positionals = positionalArgs(baseName, args);
  return SECRET_COMMANDS.some(
    (cmd) =>
      cmd.bin === baseName &&
      hasSequence(positionals, cmd.sequence, true) &&
      (!cmd.flags || args.some((arg) => cmd.flags.includes(arg))),
  );
}

/** The result of a tool call no rule denies. */
const ALLOW = Object.freeze({ decision: "allow" });

/**
 * Returns a deny result. The rule id is internal, for tests and debugging: the agent sees one
 * reason for every rule (see DENY_HINT), so it cannot learn which rewording would pass.
 * @param {string} rule
 * @param {object} [details] - Extra fields, such as the skill and scripts of skill-alternative
 * @returns {{decision: 'deny', rule: string}}
 */
function deny(rule, details = {}) {
  return { decision: "deny", rule, ...details };
}

/**
 * Checks whether a tool call is safe or should be blocked.
 * Fast, 100% deterministic, zero-network evaluation.
 * @param {string} tool_name
 * @param {unknown} rawToolInput
 * @param {string} [cwd] - The session's working directory (the hook input's `cwd`)
 * @returns {{decision: 'allow'}|{decision: 'deny', rule: string}}
 */
export function evaluateRules(tool_name, rawToolInput, cwd = process.cwd()) {
  if (
    EDIT_TOOL_NAMES.has(tool_name) &&
    editPathIsSearched(rawToolInput?.file_path, cwd)
  ) {
    return deny("edit-path-searched");
  }
  // The file tools read `@.env` as `.env` when no `@.env` exists, and then decode
  // percent-encoding (`%2Eenv`), so check every reading the CLI might open.
  const stripped = mapPathFields(tool_name, rawToolInput, stripAtPrefix);
  const readings = [rawToolInput, stripped];
  for (const input of [rawToolInput, stripped]) {
    readings.push(
      input === null
        ? null
        : mapPathFields(tool_name, input, decodePercentPath),
    );
  }
  for (const input of readings) {
    const result = input === null ? ALLOW : evaluateInput(tool_name, input);
    if (result.decision === "deny") {
      return result;
    }
  }
  return ALLOW;
}

/**
 * The checks of evaluateRules for one reading of the tool input.
 * @param {string} tool_name
 * @param {unknown} rawToolInput
 * @returns {{decision: 'allow'}|{decision: 'deny', rule: string}}
 */
export function evaluateInput(tool_name, rawToolInput) {
  // Check the names a case-insensitive file system opens, not the spelling (`ſ` is `s`)
  const tool_input = foldFilesystemCase(rawToolInput);
  let cmdStr = "";
  if (
    tool_name === "run_shell_command" &&
    tool_input &&
    typeof tool_input.command === "string"
  ) {
    cmdStr = tool_input.command.trim();
  }
  // Read comments, ANSI-C strings and here-documents the way bash does before any check.
  // Normalize the untrimmed text: trimming first would drop the \r of a final `EOF\r` delimiter line.
  const heredocBodies = [];
  if (cmdStr) {
    try {
      cmdStr = normalizeShellSource(tool_input.command, heredocBodies).trim();
    } catch {
      return deny("unparseable-command");
    }
  }

  // 0. Check for command substitutions (which could bypass static analysis)
  if (cmdStr && hasUnanalyzableExpansion(cmdStr)) {
    return deny("command-substitution");
  }

  // 1. Check destructive shell commands
  if (
    cmdStr &&
    splitStatements(cmdStr).some((stmt) => isStatementDestructive(stmt))
  ) {
    return deny("destructive-command");
  }

  // 2. Check mutating git commands
  if (
    cmdStr &&
    splitStatements(cmdStr).some((stmt) => isStatementMutatingGit(stmt))
  ) {
    return deny("mutating-vcs");
  }

  // 3. Check sensitive file paths - canonicalize paths to defeat traversal. PATH_KEYS holds the
  // path fields of every agent's tools (file_path, notebook_path, agy's TargetFile, ...).
  for (const rawTarget of PATH_KEYS.map((key) => tool_input?.[key])) {
    if (typeof rawTarget !== "string" || !rawTarget) {
      continue;
    }
    const canonicalTarget = path.posix.normalize(
      rawTarget.replace(/\\/g, "/").toLowerCase(),
    );
    if (isPathBlacklisted(canonicalTarget)) {
      return deny("protected-path");
    }
  }

  // 3b. Check glob-style targets of the file tools (glob, grep_search, read_many_files).
  const globTargets = [];
  if (typeof tool_input?.include_pattern === "string") {
    globTargets.push(tool_input.include_pattern);
  }
  if (Array.isArray(tool_input?.include)) {
    globTargets.push(
      ...tool_input.include.filter((entry) => typeof entry === "string"),
    );
  } else if (typeof tool_input?.include === "string") {
    globTargets.push(tool_input.include);
  }
  if (tool_name === "glob" && typeof tool_input?.pattern === "string") {
    globTargets.push(tool_input.pattern);
  }
  // Older read_many_files versions name their glob list `paths`.
  if (Array.isArray(tool_input?.paths)) {
    globTargets.push(
      ...tool_input.paths.filter((entry) => typeof entry === "string"),
    );
  } else if (typeof tool_input?.paths === "string") {
    globTargets.push(tool_input.paths);
  }
  // A pattern is matched inside dir_path, so `.gemini` + `hooks/*.js` is checked as `.gemini/hooks/*.js`.
  for (const base of [tool_input?.dir_path, tool_input?.path]) {
    if (typeof base === "string" && base) {
      const relativeTargets = globTargets.filter(
        (pattern) => !pattern.startsWith("/"),
      );
      globTargets.push(
        ...relativeTargets.map((pattern) =>
          path.posix.join(base.replace(/\\/g, "/"), pattern),
        ),
      );
    }
  }
  const canonicalPatterns = globTargets.map((pattern) =>
    path.posix.normalize(pattern.replace(/\\/g, "/").toLowerCase()),
  );
  // The cheap literal checks run on every pattern first, so a protected path anywhere in a long
  // list is found before the slower matching against the protected samples.
  if (canonicalPatterns.some((pattern) => isPathBlacklisted(pattern))) {
    return deny("protected-path");
  }
  // Also test each brace/bracket expansion with wildcards removed, so `**/.env*` is checked
  // as `x/.env` and `.[e]nv` as `.env`. Leading wildcard-only segments become a relative
  // placeholder first, so `**/var/*.go` is checked as the relative `x/var/.go`, not `/var/`.
  const globCandidates = [];
  for (const canonicalPattern of canonicalPatterns) {
    const candidates = expandGlobCandidates(canonicalPattern);
    if (
      candidates === null ||
      globCandidates.length + candidates.length > MAX_TOTAL_GLOB_CANDIDATES
    ) {
      return deny("too-many-glob-candidates");
    }
    for (const candidate of candidates) {
      const normalized = path.posix.normalize(candidate);
      const stripped = normalized
        .replace(/^(?:\*+\/)+/, "x/")
        .replace(/[*?]/g, "");
      if (isPathBlacklisted(normalized) || isPathBlacklisted(stripped)) {
        return deny("protected-glob");
      }
      globCandidates.push(normalized);
    }
  }
  // Gemini CLI runs the tool when a hook times out, so the sample matching stops and denies
  // once it has used GLOB_CHECK_BUDGET_MS of the hook's time.
  const deadline = Date.now() + GLOB_CHECK_BUDGET_MS;
  if (
    globCandidates.some((candidate) =>
      globTargetsProtectedPath(candidate, deadline),
    )
  ) {
    return deny("protected-glob");
  }
  // Without the default excludes or the .gitignore filter, a wildcard include also matches
  // .env, .git, and other ignored local files. Anything but a plain path counts as a wildcard,
  // because glob also expands extglobs (`@(.env)`) and backslash escapes (`\.env`).
  if (
    tool_name === "read_many_files" &&
    (tool_input?.useDefaultExcludes === false ||
      tool_input?.file_filtering_options?.respect_git_ignore === false) &&
    globTargets.some((pattern) => !/^[\w ./@+=,~-]+$/.test(pattern))
  ) {
    return deny("unfiltered-read");
  }
  // no_ignore searches gitignored files (local .env files, logs). Read a gitignored file that is
  // not protected (a log, `.gemini/tmp` output) with the git skill's read-ignored-file.js, which
  // enforces .aiexclude; .env files stay denied on every route. GrepSearch is the orchestrator's
  // alias for grep_search (registered in agent-runner.js) and search_file_content is the
  // tool's older Gemini CLI name; both take the same input.
  if (GREP_TOOL_NAMES.has(tool_name) && tool_input?.no_ignore === true) {
    return deny("grep-no-ignore");
  }

  if (cmdStr) {
    let execs;
    try {
      execs = splitStatements(cmdStr).flatMap((stmt) => parseStatement(stmt));
    } catch {
      return deny("unparseable-command");
    }
    // The command runs in dir_path, so `cat settings.json` there is checked as
    // `.gemini/settings.json` when dir_path is `.gemini`.
    const shellDir =
      typeof tool_input?.dir_path === "string" && tool_input.dir_path
        ? path.posix.normalize(
          tool_input.dir_path.replace(/\\/g, "/").toLowerCase(),
        )
        : "";
    const inShellDir = (word) =>
      shellDir && !word.startsWith("/") && !word.startsWith("~")
        ? [path.posix.join(shellDir, word)]
        : [];
    // The tokenizer splits `${x:-.env}` at its braces, so parameter expansions are checked
    // in the raw text: each word that holds one, and each `${x:-word}` on its own (its word
    // may contain spaces).
    const expansionWords = [
      ...cmdStr.split(/[\s;|&<>()]+/),
      ...[...cmdStr.matchAll(PARAMETER_EXPANSION_WITH_WORD)].map(
        (match) => match[0],
      ),
    ];
    for (const word of expansionWords) {
      const candidates = parameterExpansionCandidates(word).map((candidate) =>
        path.posix.normalize(candidate.replace(/\\/g, "/").toLowerCase()),
      );
      if (
        candidates
          .flatMap((candidate) => [candidate, ...inShellDir(candidate)])
          .some(isPathBlacklisted)
      ) {
        return deny("protected-path");
      }
    }
    // `patch` reads the files to change from the diff headers, which an inline diff (a
    // here-document or here-string) puts in the command text itself.
    if (execs.some((exec) => exec.baseName === "patch")) {
      for (const target of [cmdStr, ...heredocBodies].flatMap(
        diffHeaderPaths,
      )) {
        const canonical = path.posix.normalize(
          target.replace(/\\/g, "/").toLowerCase(),
        );
        if ([canonical, ...inShellDir(canonical)].some(isPathBlacklisted)) {
          return deny("protected-path");
        }
      }
    }
    // Gemini CLI runs the tool when a hook times out, so file-name globs stop being matched
    // against the protected samples, and count as protected, after GLOB_CHECK_BUDGET_MS.
    const fileGlobDeadline = Date.now() + GLOB_CHECK_BUDGET_MS;
    for (const exec of execs) {
      if (
        !NON_SHELL_TEXT_COMMANDS.has(exec.baseName) &&
        exec.args.some((arg) => ARRAY_SUBSCRIPT_SUBSTITUTION.test(arg))
      ) {
        return deny("array-subscript-substitution");
      }
      const canonicalExec = path.posix.normalize(
        exec.executable.replace(/\\/g, "/").toLowerCase(),
      );
      const execStripped = canonicalExec.replace(
        /^\/usr\/(?:local\/)?(?:bin|sbin)\//,
        "",
      );
      if (
        [execStripped, ...inShellDir(canonicalExec)].some((candidate) =>
          isPathBlacklisted(candidate),
        )
      ) {
        return deny("protected-path");
      }
      const patternOperands = patternOperandIndexes(exec.baseName, exec.args);
      // A word names a path itself, through the value after each `=` (`make CONFIG=.env`), and
      // through the file after each `@` or `<` up to curl's `;type=` options (`curl -d @.env`,
      // `-F name=@file`). A value may name a system directory, as an assignment may. Bash expands
      // globs and variables over whole words only, so only the whole word gets the glob check.
      const canonicalWithDir = (word) => {
        const canonical = path.posix.normalize(
          word.replace(/\\/g, "/").toLowerCase(),
        );
        return [canonical, ...inShellDir(canonical)];
      };
      const wordNamesProtectedPath = (word, globs) =>
        canonicalWithDir(word).some(
          (candidate) =>
            isPathBlacklisted(candidate) ||
            (globs && shellGlobNamesProtectedPath(candidate)),
        ) ||
        word
          .split("=")
          .slice(1)
          .map((_, index, values) => values.slice(index).join("="))
          .flatMap(canonicalWithDir)
          .some((candidate) =>
            isPathBlacklisted(candidate, { ignoreSystemDirs: true }),
          ) ||
        word
          .split(/[@<]/)
          .slice(1)
          .map((file) => file.split(";")[0])
          .flatMap(canonicalWithDir)
          .some((candidate) => isPathBlacklisted(candidate));
      for (const [argIndex, rawArg] of exec.args.entries()) {
        // awk and sed can write or read a file named inside their program text
        for (const word of programTextFileWords(exec.baseName, rawArg)) {
          const canonicalWord = path.posix.normalize(
            word.replace(/\\/g, "/").toLowerCase(),
          );
          if (
            [canonicalWord, ...inShellDir(canonicalWord)].some(
              isPathBlacklisted,
            )
          ) {
            return deny("protected-path");
          }
        }
        if (patternOperands.has(argIndex)) {
          continue;
        }
        let arg = rawArg;
        if (arg.startsWith("-")) {
          if (arg.includes("=")) {
            arg = arg.slice(arg.indexOf("=") + 1).replace(/^["']|["']$/g, "");
          } else if (/^-[a-zA-Z](.+)$/.test(arg)) {
            // In a cluster like `-so.env`, the rest of the word is the value of whichever letter
            // takes one, so each letter's possible value is checked.
            for (let c = 1; c < arg.length && /[A-Za-z0-9]/.test(arg[c]); c++) {
              if (
                wordNamesProtectedPath(
                  arg.slice(c + 1).replace(/^["']|["']$/g, ""),
                  false,
                )
              ) {
                return deny("protected-path");
              }
            }
            continue;
          } else {
            continue;
          }
        }
        if (!arg || arg.startsWith("-")) {
          continue;
        }
        if (wordNamesProtectedPath(arg, true)) {
          return deny("protected-path");
        }
        // A redirect target (the `<` pseudo-executable) or a write command's operand is always a
        // file name, so its glob is also matched against the protected samples.
        if (
          (exec.baseName === "<" || SHELL_WRITE_COMMANDS.has(exec.baseName)) &&
          canonicalWithDir(arg).some((candidate) =>
            shellFileGlobTargetsProtectedPath(candidate, fileGlobDeadline),
          )
        ) {
          return deny("protected-glob");
        }
      }
    }
    // The platform sync overwrites .gemini/, hooks included, from another checkout. Agents may
    // read and edit it, but developers run it.
    if (execs.some(runsPlatformSync)) {
      return deny("platform-sync");
    }
    // Secret environment variables, environment dumps, and commands that print credentials.
    // A here-document body expands variables too, so it is read with the command.
    if (
      [cmdStr, ...heredocBodies].some(readsSecretVariable) ||
      execs.some((exec) => revealsEnvironment(exec) || printsCredentials(exec))
    ) {
      return deny("secret-env");
    }
    // Raw commands that a repository skill replaces. This runs after every security check, so a
    // command it names is only redirected when nothing else denies it.
    const alternative = findSkillAlternative(execs);
    if (alternative) {
      return deny("skill-alternative", {
        skill: alternative.skill,
        scripts: alternative.scripts,
      });
    }
  }

  // 4. Block unauthorized subagent spawning via hook. This rule only applies when a
  // settings.json BeforeTool matcher routes invoke_agent here; none does by default,
  // because it would block every subagent, including the planner.
  if (tool_name === "invoke_agent") {
    return deny("subagent");
  }

  // 5. Block external GitHub PR/issue web fetches
  if (tool_name === "web_fetch" && tool_input) {
    const targetStr =
      `${tool_input.url || ""} ${tool_input.prompt || ""}`.toLowerCase();
    if (
      targetStr.includes("github.com") &&
      (targetStr.includes("/pull") || targetStr.includes("/issues"))
    ) {
      return deny("github-web-fetch");
    }
  }

  return ALLOW;
}

/**
 * Time the rules may take before the hook denies, counted from the process start. The hook's
 * timeout in settings.json is 5000 ms from the spawn, and Gemini CLI runs the tool when a hook
 * times out, so the hook must answer first. Claude Code and agy allow 10 seconds.
 */
const EVALUATION_BUDGET_MS = 3500;

/**
 * Returns the evaluateWithTimeout worker's message as a result. Anything but a well-formed
 * allow is a deny.
 * @param {unknown} message
 * @returns {{decision: 'allow'}|{decision: 'deny', rule: string}}
 */
export function workerResult(message) {
  if (message?.decision === "allow") {
    return ALLOW;
  }
  if (message?.decision !== "deny" || typeof message.rule !== "string") {
    return deny("evaluation-error");
  }
  return message.rule === "skill-alternative"
    ? deny(message.rule, {
      skill: String(message.skill),
      scripts: String(message.scripts),
    })
    : deny(message.rule);
}

/**
 * Runs evaluateRules in a worker thread and denies when it errors or has not answered within
 * budgetMs. The rules are synchronous, so only a worker can be stopped part way through an
 * input that makes them slow.
 * @param {string} tool_name
 * @param {object} tool_input
 * @param {number} [budgetMs]
 * @param {string} [cwd] - The session's working directory, where relative paths are resolved
 * @returns {Promise<{decision: 'allow'}|{decision: 'deny', rule: string}>}
 */
export function evaluateWithTimeout(
  tool_name,
  tool_input,
  budgetMs = EVALUATION_BUDGET_MS,
  cwd = process.cwd(),
) {
  return new Promise((resolve) => {
    // stdout: true keeps anything the worker prints out of the hook's JSON answer
    // execArgv is cleared so a parent's flags (`--input-type=module -e`) cannot break the worker.
    const worker = new Worker(fileURLToPath(import.meta.url), {
      workerData: { tool_name, tool_input, cwd },
      stdout: true,
      execArgv: [],
    });
    worker.stdout.resume();
    let settled = false;
    const finish = (result) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        worker.terminate().catch(() => {});
        resolve(result);
      }
    };
    const timer = setTimeout(() => finish(deny("timeout")), budgetMs);
    worker.once("message", (message) => finish(workerResult(message)));
    worker.once("error", () => finish(deny("evaluation-error")));
    worker.once("exit", () => finish(deny("evaluation-error")));
  });
}

/** Claude Code tools that take the input fields of a Gemini CLI tool, mapped to its name. */
const CLAUDE_GEMINI_TOOLS = new Map([
  ["Bash", "run_shell_command"],
  ["Glob", "glob"],
  ["Grep", "grep_search"],
  ["WebFetch", "web_fetch"],
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Maps an agy tool call onto the Gemini CLI tool the rules check (see toRequest).
 * @param {unknown} name
 * @param {Record<string, unknown>} args
 * @returns {{tool_name: string, tool_input: object}}
 */
function agyTool(name, args) {
  if (name === "run_command") {
    return {
      tool_name: "run_shell_command",
      tool_input: { ...args, command: args.CommandLine, dir_path: args.Cwd },
    };
  }
  if (name === "read_url_content") {
    return { tool_name: "web_fetch", tool_input: { ...args, url: args.Url } };
  }
  // Text typed into a running command is a command line when that command is a shell.
  if (
    (name === "manage_task" || name === "send_command_input") &&
    typeof args.Input === "string"
  ) {
    return {
      tool_name: "run_shell_command",
      tool_input: { command: args.Input },
    };
  }
  // grep_search's Includes and find_by_name's Pattern are file-name globs, matched inside the
  // search directory.
  const globs = [
    args.Includes,
    name === "find_by_name" ? args.Pattern : undefined,
  ]
    .flat()
    .filter((glob) => typeof glob === "string");
  if (globs.length > 0) {
    return {
      tool_name: `agy:${name}`,
      tool_input: {
        ...args,
        include: globs,
        dir_path: args.SearchDirectory ?? args.SearchPath,
      },
    };
  }
  return { tool_name: `agy:${name}`, tool_input: args };
}

/**
 * Converts an agent's hook payload (see AGENTS) into the Gemini CLI form the rules check,
 * `{ tool_name, tool_input, cwd }`, plus `shownName` and `shownInput`, the call as the agent
 * sent it, for the deny reason. A tool with no Gemini CLI counterpart keeps its input under the
 * name `<agent>:<tool>`, so the path checks of every tool apply (PATH_KEYS) but no rule of one
 * Gemini CLI tool does. Gemini CLI payloads pass through unchanged.
 * @param {string} agent - One of AGENTS
 * @param {unknown} payload - The parsed stdin JSON
 * @returns {{tool_name: string, tool_input: unknown, cwd: string|undefined, shownName: string,
 *   shownInput: unknown}|null} null for a payload that is not a JSON object, has no tool name, or
 *   runs a shell command that is not a string: the agent changed its payload, so deny
 */
export function toRequest(agent, payload) {
  const request = payloadRequest(agent, payload);
  const valid =
    request !== null &&
    typeof request.shownName === "string" &&
    request.shownName !== "" &&
    (request.tool_name !== "run_shell_command" ||
      typeof request.tool_input?.command === "string");
  return valid ? request : null;
}

/**
 * The mapping of toRequest, before its checks.
 * @param {string} agent
 * @param {unknown} payload
 * @returns {{tool_name: unknown, tool_input: any, cwd: string|undefined, shownName: unknown,
 *   shownInput: unknown}|null}
 */
function payloadRequest(agent, payload) {
  if (!isPlainObject(payload)) {
    return null;
  }
  const cwd =
    typeof payload.cwd === "string" && payload.cwd ? payload.cwd : undefined;
  if (agent === "agy") {
    const toolCall = isPlainObject(payload.toolCall) ? payload.toolCall : {};
    const args = isPlainObject(toolCall.args) ? toolCall.args : {};
    return {
      ...agyTool(toolCall.name, args),
      cwd,
      shownName: toolCall.name,
      shownInput: toolCall.args,
    };
  }
  const { tool_name, tool_input } = payload;
  if (agent === "claude") {
    // Grep's `glob` filter names files, as grep_search's `include` does.
    const input =
      tool_name === "Grep" && isPlainObject(tool_input)
        ? { ...tool_input, include: tool_input.glob }
        : tool_input;
    const mapped = CLAUDE_GEMINI_TOOLS.get(tool_name) ?? `claude:${tool_name}`;
    return {
      tool_name: mapped,
      tool_input: input,
      cwd,
      shownName: tool_name,
      shownInput: tool_input,
    };
  }
  return {
    tool_name,
    tool_input,
    cwd,
    shownName: tool_name,
    shownInput: tool_input,
  };
}

/**
 * Returns the reason shown to the agent for a denied call. Every rule gets the same text (see
 * DENY_HINT), except the redirect to a repository skill, which names the skill and its scripts.
 * @param {{tool_name: unknown, tool_input: any, shownName: unknown, shownInput: unknown}} request
 * @param {{rule: string, skill?: string, scripts?: string}} result
 * @param {string} cwd - The session's working directory
 * @returns {string}
 */
export function denyReason(request, result, cwd) {
  // A write_file payload can be megabytes; the reason only needs to identify the call
  const input = JSON.stringify(request.shownInput || {});
  const shownInput =
    input.length > MAX_ECHOED_INPUT
      ? `${input.slice(0, MAX_ECHOED_INPUT)}…(truncated)`
      : input;
  const call = `tool call ${request.shownName}(${shownInput})`;
  if (result.rule === "skill-alternative") {
    return `${call} was blocked: a repository skill replaces this command (use the ${result.skill} skill: ${result.scripts}, in .agents/skills/${result.skill}/scripts/). ${DENY_HINT}`;
  }
  const searched =
    EDIT_TOOL_NAMES.has(request.tool_name) &&
    editPathIsSearched(request.tool_input?.file_path, cwd);
  const hint = searched ? `${EDIT_PATH_HINT} ${DENY_HINT}` : DENY_HINT;
  return `${call} was detected as potentially destructive. ${hint}`;
}

/** Printed on stderr when the hook is started with an unknown agent. */
export const USAGE = `Usage: block-restricted-commands.mjs [${AGENTS.join("|")}] (default gemini)
Reads a pre-tool hook payload on stdin and prints the agent's allow or deny answer on stdout.
`;

/**
 * Answers one raw hook payload for an agent. Returns the response to print (null for none), the
 * exit code, text for stderr, and the internal result. An unknown agent, a payload toRequest
 * rejects, a timeout and an evaluation error are all denied.
 * @param {string} agent
 * @param {string} rawInput - The stdin text
 * @param {number} [budgetMs] - Time the rules may take (see evaluateWithTimeout)
 * @param {string} [fallbackCwd] - Working directory when the payload has no `cwd`
 * @returns {Promise<{response: object|null, exitCode: number, stderr: string, result: object}>}
 */
export async function runHook(
  agent,
  rawInput,
  budgetMs = EVALUATION_BUDGET_MS,
  fallbackCwd = process.cwd(),
) {
  if (!AGENTS.includes(agent)) {
    // Exit code 2 blocks the call under Gemini CLI and Claude Code even if the JSON is ignored.
    const reason = `The block-restricted-commands hook was started for the unknown agent "${agent}"; denying for safety.`;
    return {
      response: formatResponse(agent, "deny", reason),
      exitCode: 2,
      stderr: USAGE,
      result: deny("unknown-agent"),
    };
  }
  let payload;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    payload = undefined;
  }
  const request = toRequest(agent, payload);
  if (request === null) {
    return {
      response: formatResponse(
        agent,
        "deny",
        "Failed to parse input parameters.",
      ),
      exitCode: 0,
      stderr: "",
      result: deny("invalid-payload"),
    };
  }
  const cwd = request.cwd ?? fallbackCwd;
  const result = await evaluateWithTimeout(
    request.tool_name,
    request.tool_input,
    budgetMs,
    cwd,
  );
  const response =
    result.decision === "allow"
      ? formatResponse(agent, "allow")
      : formatResponse(agent, "deny", denyReason(request, result, cwd));
  return { response, exitCode: 0, stderr: "", result };
}

/**
 * Reads the hook payload from `stdin` and answers it (see runHook).
 * @param {string} agent
 * @param {AsyncIterable<Buffer>} [stdin]
 * @param {number} [budgetMs] - Gemini CLI's timeout runs from the spawn, so by default node
 *   startup and reading stdin come out of the budget
 * @returns {ReturnType<typeof runHook>}
 */
export async function main(agent, stdin = process.stdin, budgetMs) {
  let rawInput = "";
  if (AGENTS.includes(agent)) {
    const buffers = [];
    for await (const chunk of stdin) {
      buffers.push(chunk);
    }
    rawInput = Buffer.concat(buffers).toString("utf-8");
  }
  return runHook(
    agent,
    rawInput,
    budgetMs ?? Math.max(0, EVALUATION_BUDGET_MS - performance.now()),
  );
}

/**
 * The answer when the hook crashes: a security hook must never allow by default.
 * @param {string} agent
 * @returns {{response: object|null, exitCode: number, stderr: string, result: object}}
 */
export function crashResult(agent) {
  return {
    response: formatResponse(
      agent,
      "deny",
      "Hook crashed; denying for safety.",
    ),
    exitCode: 0,
    stderr: "",
    result: deny("hook-crashed"),
  };
}

/**
 * Prints an answer of runHook and exits (see respondAndExit).
 * @param {{response: object|null, exitCode: number, stderr: string}} answer
 * @returns {Promise<never>}
 */
async function respond({ response, exitCode, stderr }) {
  if (stderr) {
    await new Promise((resolve) => process.stderr.write(stderr, resolve));
  }
  return respondAndExit(response, exitCode);
}

/**
 * Returns true when this module is the process entry point. Compares real
 * paths so the guard also holds when invoked through a symlink (e.g. .agents/).
 * The evaluateWithTimeout worker shares the entry point's argv, so it is excluded.
 */
export function isMainModule() {
  if (!process.argv[1] || !isMainThread) {
    return false;
  }
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  silenceOutput();
  const agent = agentFromArgv();
  // Fail closed on an unexpected crash: a security hook must never allow by default.
  main(agent).catch(crashResult.bind(null, agent)).then(respond);
} else if (
  !isMainThread &&
  workerData &&
  typeof workerData.tool_name !== "undefined"
) {
  // The evaluateWithTimeout worker: answer and let the parent decide what a crash means.
  parentPort.postMessage(
    evaluateRules(workerData.tool_name, workerData.tool_input, workerData.cwd),
  );
}
