---
name: git
description: Execute safe Git operations and workflows including branch creation with fork sync, compliant commits, safe amend with signature and signoff, safe push operations, reading gitignored files, status checks, diff reviews, and history. Use whenever agents need to interact with git or inspect repository changes.
---

# Git Management and Safe Operations

## Overview

The `git` skill provides a safe, curated, and standardized set of Git utilities for agents written in JavaScript using `simple-git`. It protects against accidental state corruption, prevents commits directly to `main`/`master`, ensures commit messages comply with Conventional Commits and product boundaries, allows amending commits with developer signatures and signoff, allows reading gitignored files (unless excluded by `.aiexclude`), and prevents unintended staging. It also enforces remote safety guardrails (only pushing to personal non-rancher fork remotes like `origin` and strictly blocking pushes to `main`/`master` or `rancher/*` repositories).

**Rule:** You should always prefer using the scripts in this skill over running raw, direct `git` commands (such as `git diff`, `git status`, `git commit`, `git commit --amend`, `git checkout`, `git push`, etc.) to interact with repository state.

## Universal Options & Script Discovery

- **Help Option (`-h`, `--help`)**: Every script in this skill supports `-h` and `--help`. Whenever you need to discover available arguments, positional parameters, or flags for any script, execute it with `--help` instead of reading the source file:

  ```bash
  node ./scripts/<script_name>.js --help
  ```

## Core Tasks

### 1. Check Workspace and Branch Status

- **Working Tree & Branch Status**: View uncommitted changes and list files changed in the current branch compared to the base branch (`main`, `master`, or specified `-b base-branch`):

  ```bash
  node ./scripts/get_files_changed.js [-b base-branch]
  ```

- **List Modified/Untracked Paths**: Get a clean list of explicit file paths that have been modified or are untracked:

  ```bash
  node ./scripts/get_modified_paths.js
  ```

- **Inspect Staged Files in Index**: Inspect what files are currently staged, their stage slot (0 for normal, 1-3 for merge conflicts), and their cached diff status (`A`, `M`, `D`, etc.), or retrieve just file names with `--name-only`:

  ```bash
  node ./scripts/get_staged_files.js [--name-only]
  ```

- **Inspect Files in a Commit**: List all file paths changed, added, or deleted in a specific commit, ref, or HEAD (with seamless root-commit support):

  ```bash
  node ./scripts/get_commit_files.js [commit_or_ref] [--json]
  ```

### 2. Review Detailed Diffs

- **Uncommitted Changes (Staged & Unstaged)**: View a full diff of local changes in the working directory and staging area, optionally filtering by specific files, scoping to `--staged` or `--unstaged`, or requesting a compact summary with `--stat` or `--name-only`:

  ```bash
  node ./scripts/get_diff_to_review.js [--staged|--unstaged] [--stat|--name-only] [file_path...]
  ```

- **Branch Changes**: View all changes introduced in the current branch relative to the base branch (`main`, `master`, or specified `-b base-branch`), optionally filtering by specific files or requesting a compact summary with `--stat` or `--name-only`:

  ```bash
  node ./scripts/get_branch_changes.js [--stat|--name-only] [-b base-branch] [file_path...]
  ```

### 3. Read Files Ignored by .gitignore

To safely read files that are ignored by `.gitignore` (such as plans, reports, or local configurations) while ensuring repository `.aiexclude` privacy boundaries are strictly respected:

```bash
node ./scripts/read-ignored-file.js <file_path> [start_line] [end_line]
```

### 4. Branch Management

- **Create New Branch (with Fork Upstream Sync)**:
  Syncs the local base branch (`main` or `master`) from the upstream remote before creating and checking out a new feature branch:

  ```bash
  node ./scripts/create-branch.js <branch-name> [base-branch]
  ```

- **Switch Branch**:
  Safely switches between existing local or remote branches:

  ```bash
  node ./scripts/switch-branch.js <branch-name>
  ```

### 5. Staging and Unstaging Changes

To stage specific modified files while ensuring files blocked by `.aiexclude` cannot be accidentally staged:

```bash
node ./scripts/stage-files.js <file1> [file2...]
```

Paths after `--` are always treated as paths, even when they begin with `-`:

```bash
node ./scripts/stage-files.js -- -odd-name.txt
```

Paths are relative to the current working directory, like `git add`. Duplicate paths are staged once. A path that is missing from disk but tracked in the index is staged as a deletion (index only; nothing on disk is touched). A path that is neither on disk nor in the index is an error.

To stage all modified tracked files (repository-wide, even when run from a subdirectory):

```bash
node ./scripts/stage-files.js --all
```

To stage all modified tracked files and untracked files (excluding gitignored files):

```bash
node ./scripts/stage-files.js --all --include-untracked
```

To unstage specific files from the staging index:

```bash
node ./scripts/unstage-files.js <file1> [file2...]
```

To unstage all staged changes:

```bash
node ./scripts/unstage-files.js --all
```

### 6. Create Compliant Commits

To create a commit that blocks commits to `main`/`master`, validates against Conventional Commits, verifies product boundary semver rules (changes outside the product roots cannot use `feat` or `!`), and runs spell checks:

```bash
node ./scripts/commit.js -m "fix: your commit message"
```

Commits are signed by default (`-S`, using your git signing configuration). Pass `--no-gpg-sign` to opt out explicitly, for example in a sandbox without a signing key.

Message validation runs the repository's `make lint-commit` target when one exists, so the local check matches CI:

- The message is passed in the `COMMIT_MSG` environment variable.
- The staged paths are written NUL-separated, relative to the repository root, to a temporary file passed as `COMMIT_FILES_FILE=<absolute path>`. `AFFECTS_PRODUCT=1` or `NO_AFFECTS_PRODUCT=1` is added when the product impact is known. The command runs from the repository root and the temporary file is deleted afterwards.
- Exit 0 means valid. A non-zero exit means invalid, and the reason is taken from stderr (or stdout).
- Only when `make` is missing or the Makefile has no `lint-commit` target does the script fall back to its built-in checks, with a visible warning that they may not match CI.
- Merge commit subjects (`Merge ...`) skip message validation.

Product roots resolve in this order: `project.productPaths` in `.gemini/settings.json`, then layout detection (top-level directories containing Go sources, excluding tests, examples, docs, and tooling, plus root-level `.go` files such as `main.go`), then the fallback `internal/`. Files matching `project.testFileSuffixes` (default `["_test.go"]`; an empty array disables the exclusion) never count as product changes. To see the roots for the current repository:

```bash
node ./scripts/product-roots.js
```

To create a validated commit and push it to your personal fork remote (`origin`) in a single step:

```bash
node ./scripts/commit.js -m "fix: your commit message" --push
```

### 7. Amend Commit Safely

To safely amend the latest commit with your developer signature (`-s`), validate commit message compliance, or fix the commit message:

```bash
node ./scripts/amend.js [-m "fix: your updated commit message"]
```

Without `-m`, the existing message is kept verbatim (`--no-edit`), including its body and trailers. The amended commit is signed by default; pass `--no-gpg-sign` to opt out.

To reset commit author identity to match your current git user config:

```bash
node ./scripts/amend.js --reset-author
```

To amend and safely force-push to your personal fork remote (`origin`) with `--force-with-lease`:

```bash
node ./scripts/amend.js [-m "fix: your message"] --push
```

To perform a dry-run check of the amend and push guardrails without modifying repository state:

```bash
node ./scripts/amend.js --dry-run
```

### 8. Push Branch Safely

To safely push local commits on the current branch to your personal fork remote (`origin`) with ancestry and branch guardrails:

```bash
node ./scripts/push.js
```

To push a specific branch or target remote:

```bash
node ./scripts/push.js [-r <remote>] [-b <branch>]
```

To safe force-push using `--force-with-lease --force-if-includes` (the remote-tracking ref is not refreshed first, so a push over commits you have not seen is rejected as stale):

```bash
node ./scripts/push.js -f
```

The branch must be a plain branch name. Refspecs (`a:b`), `refs/...` names, and names that `git check-ref-format --branch` rejects are refused.

To set upstream tracking on push:

```bash
node ./scripts/push.js -u
```

To perform a dry-run check without updating the remote:

```bash
node ./scripts/push.js --dry-run
```

### 9. View Commit Log and File History

- **View Recent Commits**: View a concise, color-stripped oneline commit history on the current branch or scoped to a specific file or branch:

  ```bash
  node ./scripts/get_commit_log.js [-n limit] [-f file] [-b branch]
  ```

- **Retrieve Deleted/Historical File Contents**: Retrieve contents of a deleted or historical file from Git history at the latest commit or a specific revision/commit SHA:

  ```bash
  node ./scripts/get_deleted_file.js <file_path> [commit_or_rev]
  ```

## Implementation Notes

- Scripts decide whether they run as the entry point with `scripts/is-main-module.js`, which compares real paths, so they work through symlinks and when invoked without the `.js` extension.
