# Review a Code Change

Review the staged changes, unless the request names something else (a branch, base, commit, pull request, or file list). Report findings only; do not modify files until I approve fixes.

The bar: find what a careful principal engineer would block a merge for, and leave out what they would not bother to mention.

## 1. Get the change

Use the `git` skill scripts rather than raw `git diff`:

- **Staged (default):** `node .gemini/skills/git/scripts/get_diff_to_review.js --staged`
- **All uncommitted:** `node .gemini/skills/git/scripts/get_diff_to_review.js --head`
- **Branch against its base:** `node .gemini/skills/git/scripts/get_branch_changes.js [-b <base>]`
- **One commit:** `git show <sha>` (no skill script covers a single commit's diff)
- **Pull request:** review its branch against its base; `node .gemini/skills/github-pr/scripts/find_pr.js` gives both. Ask before switching branches if you are not on it.

Size the change first with `--stat`. Skip generated, vendored, and lock files unless the change is about them. If the diff is empty, say so and stop.

## 2. Understand it before judging it

- Work out what the change is meant to do from the request, commit messages, PR description, or the code itself. If you had to infer it, say so.
- Read each changed function in full, along with its callers and callees. A hunk on its own is not enough context to call something a bug.
- Know the rules the code must follow: `.gemini/system.md`, plus the `SKILL.md` of any skill the change touches.

## 3. Look for problems

Spend effort where failure is expensive. In rough priority order:

- **Wrong behavior:** Does it do what it claims for every input, including empty, missing, malformed, very large, concurrent, and error cases? Does it break existing callers, backward compatibility, or a documented contract?
- **Security:** Untrusted input reaching shells, file paths, queries, or templates; path or symlink escapes; missing auth checks; secrets in code, logs, or the diff itself.
- **Failure handling:** Errors that are swallowed, logged and ignored, or reported as success; partial updates left behind on failure; missing timeouts or cleanup.
- **Incomplete change:** Callers of changed signatures, references to removed code, and docs, help text, or config that no longer match.
- **Tests:** New behavior and failure paths without tests, assertions that cannot fail, or existing tests weakened to make them pass.
- **Design:** Only where it carries a real cost, such as duplicated logic that will drift, leaky abstractions, or coupling that makes the next change harder.

Mention problems in unchanged code only when the change relies on or worsens them, and list them separately.

Run relevant unit tests or linters when that helps confirm a finding and has no side effects. Never run tests that touch real infrastructure, cloud accounts, or remote services.

## 4. Verify before reporting

A false positive costs more than a miss. For every candidate finding:

- Re-read the code and check whether a caller, guard, type, or test already prevents it.
- Name the concrete trigger: the input or sequence of events, and the wrong result it produces. If you cannot, drop the finding or mark it **Suspected** and say what would confirm it.
- Merge findings that share a root cause.

## 5. Report

Open with one sentence on what the change does and a verdict: **Ready**, **Ready after minor fixes**, or **Needs changes**.

Then list findings by severity, writing "None" under any empty group:

- **Critical:** Causes incorrect results, data loss, a security exposure, or a crash in realistic use. Blocks the merge.
- **Major:** Likely to cause bugs or outages later, such as missing error handling, a race under plausible conditions, a risky path with no test, or a fragile design. Fix before merging.
- **Minor:** Worth fixing but safe to defer. Keep this short and skip anything a formatter or linter enforces.

For each finding give:

1. **Location:** `path:line`, using line numbers from the new version of the file.
2. **Problem:** What goes wrong and the trigger that causes it.
3. **Fix:** The smallest correct fix; a short patch when it fits, otherwise the approach.

End with the **Top 3 Priorities** (fewer if there are fewer findings).

## Large changes

If the change is too large to review thoroughly in one pass, rank its areas by risk, review the highest-risk area in full, and stop for me to say continue. As a subagent that cannot wait for a reply, review as many of the highest-risk areas as you can cover thoroughly and list the rest as not reviewed. Prefer depth over breadth.
