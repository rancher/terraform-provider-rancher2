export const DESTRUCTIVE_BINS = new Set([
  "rm",
  "rmdir",
  "shred",
  "truncate",
  "mv",
  "chmod",
  "chown",
  "eval",
  // `fc -s` runs a history entry, which `history -s` can set to any command.
  "fc",
  "unlink",
  "dd",
  // These run a command string or script the hook cannot analyse.
  "script",
  "osascript",
  "parallel",
  // These schedule a command to run later, outside the session.
  "at",
  "batch",
  "crontab",
  "launchctl",
  // Shells and script interpreters without the -c/stdin analysis that bash, sh, and the
  // other SHELL_WRAPPERS get: any use of them is denied.
  "csh",
  "tcsh",
  "mksh",
  "yash",
  "pwsh",
  "expect",
  "tclsh",
  "wish",
]);

/**
 * Shell reserved words that may precede the real command in a statement
 * (e.g. `if rm -rf x`, `do rm -rf x`, `! rm -rf x`). They are skipped at command
 * position the same way environment assignments are.
 */
export const SHELL_RESERVED_WORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "while",
  "until",
  "do",
  "done",
  "esac",
  "!",
]);

/**
 * Reserved words that start a loop header (`for f in a b`, `select f in a b`). The rest
 * of the statement is a word list, not a command, so nothing in it is executed.
 */
export const LOOP_HEADER_WORDS = new Set(["for", "select"]);

/**
 * Reserved words whose bodies cannot be split into statements reliably (case patterns
 * end in `)`, function bodies are deferred, and `coproc` takes an optional name before
 * its command), so any statement using them is denied.
 */
export const UNPARSEABLE_WORDS = new Set(["case", "function", "coproc"]);

/**
 * Environment variables whose value is executed as a command by git, ssh, or common
 * tools, or that point them at config or code that runs commands. Assigning them in a
 * command line can run arbitrary code behind a read-only command.
 */
export const EXEC_ENV_VARS = new Set([
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "GIT_ASKPASS",
  "GIT_PROXY_COMMAND",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  // `ext` makes git run its `ext::` URL as a command.
  "GIT_ALLOW_PROTOCOL",
  // These point git (and gh, for XDG_CONFIG_HOME and GH_CONFIG_DIR) at a config or hooks
  // directory the agent wrote.
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "XDG_CONFIG_HOME",
  "GH_CONFIG_DIR",
  // A nested Gemini CLI reads its settings (which can disable this hook), trusted folders, and
  // home directory from these, and runs the IDE server command.
  "GEMINI_CLI_HOME",
  "GEMINI_CLI_SYSTEM_SETTINGS_PATH",
  "GEMINI_CLI_SYSTEM_DEFAULTS_PATH",
  "GEMINI_CLI_TRUSTED_FOLDERS_PATH",
  "GEMINI_CLI_IDE_SERVER_STDIO_COMMAND",
  "SSH_ASKPASS",
  "GH_PAGER",
  "GH_EDITOR",
  "GH_BROWSER",
  "BROWSER",
  "PAGER",
  "MANPAGER",
  "EDITOR",
  "VISUAL",
  "LESSOPEN",
  "LESSCLOSE",
  "BASH_ENV",
  // bash expands PS4 (including command substitutions) for every line it traces with -x.
  "PS4",
  "PROMPT_COMMAND",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  // perl and ruby load modules and options from these, and tools such as shasum are perl scripts.
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "RUBYLIB",
]);

/**
 * NODE_OPTIONS may be set when every option is one of these (memory and diagnostics only).
 * `--require`, `--import`, `--loader`, and anything else that loads code are denied.
 * `ENV` is not in EXEC_ENV_VARS: only interactive POSIX shells source it, and
 * `ENV=staging make ...` is a common, harmless assignment.
 */
export const SAFE_NODE_OPTION =
  /^--(?:max-old-space-size=\d+|enable-source-maps|no-warnings|trace-warnings)$/;

/**
 * Pager variables and git pager config may still be set to a plain pager (e.g.
 * `GIT_PAGER=cat git log`), which agents commonly do to avoid an interactive pager.
 */
export const PAGER_VARS = new Set([
  "GIT_PAGER",
  "GH_PAGER",
  "PAGER",
  "MANPAGER",
]);
export const SAFE_PAGER_VALUE = /^(?:cat|less|more)?(?:\s+-[A-Za-z]+)*$/;

/**
 * Builtins that set variables from their arguments (`export GIT_PAGER=...`, `read EDITOR`,
 * `printf -v PAGER ...`, `declare -n ref=GIT_SSH_COMMAND`).
 */
export const VAR_SETTING_BUILTINS = new Set([
  "export",
  "declare",
  "typeset",
  "readonly",
  "local",
  "read",
  "mapfile",
  "readarray",
  "printf",
  "getopts",
  "let",
]);

/**
 * Git config keys that are safe to override with `git -c key=value`. Any other key is
 * denied, because many keys (alias.*, core.sshCommand, core.pager, diff.external,
 * credential.helper, filter.*, ...) make git execute their value as a command.
 */
export const SAFE_GIT_CONFIG_KEY =
  /^(?:color\..+|core\.(?:quotepath|abbrev)|log\..+|status\..+|advice\..+|i18n\..+|pretty\..+|format\.pretty|column\.ui|user\.(?:name|email)|init\.defaultbranch|grep\.(?:linenumber|patterntype|extendedregexp|column|fullname)|diff\.(?:renames|algorithm|context|noprefix|mnemonicprefix|relative|interhunkcontext|indentheuristic|colormoved|statgraphwidth))$/;

/**
 * Git config keys whose value is a pager command; allowed only with a SAFE_PAGER_VALUE.
 */
export const GIT_PAGER_CONFIG_KEY = /^(?:core\.pager|pager\.[^.]+)$/;

/**
 * Git global options (before the subcommand) that consume the next argument.
 */
export const GIT_GLOBAL_OPTIONS_WITH_ARG = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--list-cmds",
  "--attr-source",
]);

/**
 * Long options that make git run a command they name, on any subcommand. git accepts any
 * unambiguous prefix of a long option (`--upl=...` is `--upload-pack=...`), so they are matched
 * by prefix (see isGitLongOption). They are checked on every subcommand and in every argument
 * position, including external `git-<name>` commands and aliases the hook cannot see, so a
 * harmless prefix such as `git status --u` (`--untracked-files`) is also denied.
 */
export const GIT_EXEC_OPTION_NAMES = [
  "upload-pack",
  "receive-pack",
  "exec",
  "open-files-in-pager",
  "extcmd",
];

export const SHELL_WRAPPERS = new Set([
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
  "bash",
  "sh",
  "zsh",
  "dash",
  "ash",
  "fish",
  "ksh",
  "node",
  "python",
  "python2",
  "python3",
  "ruby",
  "perl",
  "find",
  "watch",
  "su",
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
 * awk variants. Their program text can run commands (`system()`, `print | "cmd"`,
 * `"cmd" | getline`) or come from a file (`-f`), so such invocations are denied.
 */
export const AWK_BINS = new Set(["awk", "gawk", "nawk", "mawk", "busybox-awk"]);

/**
 * rsync options that delete files at the source or destination.
 */
export const RSYNC_DESTRUCTIVE_OPTION =
  /^--(?:del(?:ete(?:-[a-z]+)*)?|remove-(?:source|sent)-files)(?:=|$)/;

export const MUTATING_GIT_SUBCOMMANDS = new Set([
  "push",
  "commit",
  "reset",
  "checkout",
  "rebase",
  "clean",
  "restore",
  "add",
  // Built-in synonym for add
  "stage",
  "rm",
  "mv",
  "merge",
  "stash",
  "pull",
  "cherry-pick",
  "switch",
  "apply",
  "revert",
  "bisect",
  "worktree",
  // Internal plumbing behind `git submodule`: `submodule--helper foreach` runs a command.
  "submodule--helper",
  "gc",
  "repack",
  "config",
  "update-ref",
  "symbolic-ref",
  "am",
  "filter-branch",
  "filter-repo",
  "update-index",
  "read-tree",
  "checkout-index",
  // Rewrite history or refs (git 2.45+ replay, 2.51+ history)
  "history",
  "replay",
  // Run an arbitrary program or git subcommand the hook never sees
  "merge-index",
  "for-each-repo",
  "hook",
  // Import patches or commit to another VCS
  "quiltimport",
  "citool",
  "p4",
  "svn",
  "merge-file",
  "maintenance",
  "fast-import",
  "prune",
  "credential",
  "credential-store",
  "credential-cache",
  "difftool",
  "mergetool",
  "send-email",
  "instaweb",
  "daemon",
  "send-pack",
  "http-push",
  "init",
]);

/**
 * Git subcommands that are read-only by default but mutate (or run commands) with
 * one of these sub-verbs, e.g. `git reflog expire` or `git submodule foreach`.
 */
export const GIT_MUTATING_SUBVERBS = new Map([
  ["reflog", new Set(["expire", "delete", "drop"])],
  [
    "notes",
    new Set(["add", "append", "copy", "edit", "merge", "prune", "remove"]),
  ],
  [
    "submodule",
    new Set([
      "add",
      "update",
      "deinit",
      "sync",
      "set-url",
      "set-branch",
      "absorbgitdirs",
      "init",
      "foreach",
    ]),
  ],
  ["sparse-checkout", new Set(["init", "set", "add", "reapply", "disable"])],
  // contrib, but shipped with most git packages; push and pull reach the remote
  ["subtree", new Set(["add", "merge", "pull", "push", "split"])],
  ["rerere", new Set(["forget", "clear", "gc"])],
  ["refs", new Set(["migrate"])],
  [
    "lfs",
    new Set([
      "push",
      "pull",
      "checkout",
      "migrate",
      "prune",
      "install",
      "uninstall",
      "lock",
      "unlock",
    ]),
  ],
]);

export const MUTATING_REMOTE_SUBCOMMANDS = new Set([
  "add",
  "rename",
  "remove",
  "rm",
  "set-head",
  "set-branches",
  "set-url",
  "prune",
  "update",
]);

export const MUTATING_GH_VERBS = new Set([
  "merge",
  "close",
  "create",
  "delete",
  "edit",
  "reopen",
  "comment",
  "review",
  "api",
  "alias",
  "config",
  "ready",
  "lock",
  "unlock",
  "update-branch",
  "transfer",
  "pin",
  "unpin",
  "upload",
  // `gh run download` and `gh release download` write files into the workspace (an artifact
  // can hold `.gemini/settings.json`).
  "download",
  "rerun",
  "cancel",
  "fork",
  "rename",
  "archive",
  "unarchive",
  "sync",
  "set-default",
  "login",
  "logout",
  "refresh",
  "setup-git",
  "token",
  "install",
  "upgrade",
  "item-add",
  "item-archive",
  "item-create",
  "item-delete",
  "item-edit",
  "field-create",
  "field-delete",
  "mark-template",
  "link",
  "unlink",
  "copy",
  "delete-asset",
  // Built-in aliases: `new` is `create` (pr, issue, repo, release, gist) and `co` is `pr checkout`.
  "new",
  "co",
]);

/**
 * gh command groups denied outright: they manage secrets, credentials, or code that
 * runs locally or remotely (extensions, codespaces).
 */
export const MUTATING_GH_NOUNS = new Set([
  "secret",
  "variable",
  "extension",
  "ext",
  "extensions",
  "ssh-key",
  "gpg-key",
  "codespace",
  "cs",
]);

/**
 * gh sub-verbs that mutate only within a specific command group, because the same word
 * is a read-only command group elsewhere (e.g. `gh workflow run` versus `gh run list`).
 */
export const GH_NOUN_MUTATING_VERBS = new Map([
  ["workflow", new Set(["run", "enable", "disable"])],
  ["issue", new Set(["develop"])],
  ["label", new Set(["clone"])],
  // `gh auth git-credential get` prints the token, like the denied `gh auth token`. `switch`
  // changes the active account; it is listed here so the deny does not rely on the git list.
  ["auth", new Set(["git-credential", "switch"])],
]);

/**
 * gh top-level commands, with their built-in aliases and help topics (`gh environment`,
 * `gh reference`). Any other first command word is a user alias (including gh's default `co`
 * alias for `pr checkout`) or an extension, which can run anything, so it is denied. Add a new
 * gh command here once it is known to be safe. `discussion`, `skill`, `copilot`, and
 * `telemetry` stay denied until their verbs are reviewed.
 */
export const KNOWN_GH_COMMANDS = new Set([
  "accessibility",
  "actions",
  "agent-task",
  "alias",
  "api",
  "attestation",
  "auth",
  "browse",
  "cache",
  "codespace",
  "cs",
  "completion",
  "config",
  "environment",
  "exit-codes",
  "extension",
  "ext",
  "extensions",
  "formatting",
  "gist",
  "gpg-key",
  "help",
  "issue",
  "label",
  "licenses",
  "org",
  "pr",
  "preview",
  "project",
  "reference",
  "release",
  "repo",
  "rs",
  "ruleset",
  "run",
  "search",
  "secret",
  "ssh-key",
  "status",
  "variable",
  "version",
  "workflow",
]);

/** find tests whose operand is a pattern matched against path names, not a path find opens. */
export const FIND_PATTERN_TESTS = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-lname",
  "-ilname",
]);

/** grep options whose value is a file-name glob that only removes files from the search. */
export const GREP_EXCLUDE_OPTIONS = new Set(["--exclude", "--exclude-dir"]);

/**
 * gh command groups with nested groups (`gh repo deploy-key add`, `gh repo autolink create`),
 * the only ones whose third command word is a verb. In other groups it is a value, such as
 * the branch in `gh pr view develop`.
 */
export const GH_NESTED_GROUP_NOUNS = new Set(["repo"]);

export const GH_FLAGS_CONSUMING_ARG = new Set([
  "-R",
  "--repo",
  "-B",
  "--base",
  "-H",
  "--head",
  "-t",
  "--title",
  "-b",
  "--body",
  "-a",
  "--assignee",
  "-l",
  "--label",
  "-m",
  "--milestone",
  "-p",
  "--project",
  "-r",
  "--reviewer",
  "-F",
  "--body-file",
  "-S",
  "--search",
  "--json",
  "-q",
  "--jq",
  "-L",
  "--limit",
  "--state",
  "-A",
  "--author",
  "-T",
  "--template",
  "--branch",
  "--workflow",
  "--status",
  "--event",
  "--commit",
  "--user",
  "--created",
  "--app",
]);

export const BLACKLIST_PATHS = [
  "/etc/",
  "/private/",
  "/var/",
  "/usr/",
  "~/.ssh/",
  "id_rsa",
  "/.git/",
  ".gemini/hooks/",
];

export const TMUX_EXEC_SUBCOMMANDS = new Set([
  "new",
  "new-session",
  "neww",
  "new-window",
  "split",
  "splitw",
  "split-window",
  "run",
  "run-shell",
  "send",
  "send-keys",
  "respawn-pane",
  "respawn-window",
  "pipe-pane",
  "command-prompt",
  "source-file",
]);

/**
 * Input keys that name a file or directory a tool touches, across the agents the hook serves
 * (see the adapters in block-restricted-commands.mjs). Each string value is checked as a path.
 */
export const PATH_KEYS = [
  // Gemini CLI and Claude Code
  "file_path",
  "path",
  "dir_path",
  "notebook_path",
  // agy
  "Path",
  "TargetFile",
  "AbsolutePath",
  "DirectoryPath",
  "SearchDirectory",
  "SearchPath",
  "Cwd",
];

/** git global flags that consume the following argument (before the subcommand). */
export const GIT_GLOBAL_FLAGS_CONSUMING_ARG = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
]);

/** env flags that consume the following argument. */
export const ENV_FLAGS_CONSUMING_ARG = new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
]);

/**
 * Environment variable names treated as secrets. Reading one (`$NAME`,
 * `${NAME}`) is denied; assigning one (`NAME=value cmd`) is allowed.
 * Covers GITHUB_TOKEN, GH_TOKEN, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN,
 * AWS_ACCESS_KEY_ID, TF_FILE_HMAC_SECRET_KEY, and similar.
 */
export const SECRET_ENV_NAME =
  /TOKEN|SECRET|PASSW(?:OR)?D|PASSPHRASE|CREDENTIAL|PRIVATE_?KEY|API_?KEY|ACCESS_?KEY/i;

/**
 * Commands that print credentials. A command matches when `bin` is the
 * executable and `sequence` appears, in order and adjacent, among its
 * non-flag arguments. When `flags` is set, one of them must also be present.
 */
export const SECRET_COMMANDS = [
  { bin: "gh", sequence: ["auth", "token"] },
  { bin: "gh", sequence: ["auth", "status"], flags: ["-t", "--show-token"] },
  { bin: "aws", sequence: ["configure", "get"] },
  { bin: "aws", sequence: ["configure", "export-credentials"] },
  { bin: "aws", sequence: ["sts", "get-session-token"] },
  { bin: "aws", sequence: ["sts", "assume-role"] },
  { bin: "aws", sequence: ["sts", "get-federation-token"] },
  { bin: "aws", sequence: ["ecr", "get-login-password"] },
  { bin: "aws", sequence: ["secretsmanager", "get-secret-value"] },
  {
    bin: "aws",
    sequence: ["ssm", "get-parameter"],
    flags: ["--with-decryption"],
  },
  {
    bin: "aws",
    sequence: ["ssm", "get-parameters"],
    flags: ["--with-decryption"],
  },
  { bin: "git", sequence: ["credential", "fill"] },
  { bin: "security", sequence: ["find-generic-password"] },
  { bin: "security", sequence: ["find-internet-password"] },
  { bin: "security", sequence: ["dump-keychain"] },
];

/**
 * Raw commands that a repository skill replaces. A command matches when its
 * executable is in `bins`, its leading non-flag arguments equal `sequence`
 * (if set), and the named `when` condition (if set) holds. Mutating git and
 * gh commands are already denied by the mutating-vcs checks.
 */
export const SKILL_ALTERNATIVES = [
  {
    bins: ["gh"],
    sequence: ["pr"],
    skill: "github-pr",
    scripts: "find_pr.js, read_comments.js",
  },
  {
    bins: ["gh"],
    sequence: ["search", "prs"],
    skill: "github-pr",
    scripts: "find_pr.js",
  },
  {
    bins: ["gh"],
    sequence: ["issue"],
    skill: "github-issues",
    scripts: "list_issues.js, read_issue.js",
  },
  {
    bins: ["gh"],
    sequence: ["search", "issues"],
    skill: "github-issues",
    scripts: "list_issues.js",
  },
  {
    bins: ["gh"],
    sequence: ["run"],
    skill: "github-ci",
    scripts:
      "list_runs.js, find_failed_runs.js, get_failed_log.js, download_logs.js",
  },
  {
    bins: ["gh"],
    sequence: ["workflow"],
    skill: "github-ci",
    scripts: "list_runs.js",
  },
  {
    bins: ["git"],
    sequence: ["status"],
    skill: "git",
    scripts: "get_files_changed.js, get_modified_paths.js, get_staged_files.js",
  },
  {
    bins: ["git"],
    sequence: ["diff"],
    skill: "git",
    scripts: "get_diff_to_review.js, get_branch_changes.js",
  },
  {
    bins: ["git"],
    sequence: ["log"],
    skill: "git",
    scripts: "get_commit_log.js, get_commit_files.js",
  },
  {
    bins: ["grep", "egrep", "fgrep"],
    when: "searches-files",
    skill: "codebase-search",
    scripts: "grep.js",
  },
  {
    bins: ["rg", "rga", "ag", "ack"],
    skill: "codebase-search",
    scripts: "grep.js",
  },
  {
    bins: ["find", "fd", "locate"],
    skill: "codebase-search",
    scripts: "find-files.js",
  },
  {
    bins: ["ls"],
    when: "recursive",
    skill: "codebase-search",
    scripts: "find-files.js",
  },
  {
    bins: [
      "eslint",
      "prettier",
      "golangci-lint",
      "cspell",
      "shellcheck",
      "shfmt",
      "markdownlint",
      "markdownlint-cli2",
      "actionlint",
      "gitleaks",
      "gofmt",
    ],
    skill: "code-validation",
    scripts: "lint.js, format.js",
  },
];

/** Package runners whose first positional argument is the real tool. */
export const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx"]);

/** Package managers whose `exec`/`dlx` subcommand runs a tool. */
export const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn"]);

/** Package runner flags that consume the following argument. */
export const RUNNER_FLAGS_CONSUMING_ARG = new Set([
  "-p",
  "--package",
  "--prefix",
  "-c",
  "--call",
]);

/** grep flags that consume the following argument. */
export const GREP_FLAGS_CONSUMING_ARG = new Set([
  "--regexp",
  "--file",
  "--max-count",
  "--after-context",
  "--before-context",
  "--context",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--exclude-from",
  "--label",
  "--devices",
  "--directories",
  "--binary-files",
]);

/** grep short flags that consume an argument (attached or following). */
export const GREP_SHORT_FLAGS_CONSUMING_ARG = "efmABCdD";
