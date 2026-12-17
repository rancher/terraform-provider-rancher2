# Review a Directory

Review all code in the directory named in the request. If none was named, ask for one before starting; as a subagent, return that question as your result instead of guessing. Report findings only; do not modify files until I approve fixes.

The bar: find what a careful principal engineer would insist on fixing before trusting this code in production, and leave out what they would not bother to mention.

## 1. Map it before judging it

- List the files with `node .gemini/skills/codebase-search/scripts/find-files.js <dir>`. Skip generated, vendored, and lock files.
- Identify the entry points and public interface, how the files depend on each other, and who calls into the directory from elsewhere in the repository.
- Work out what the code is for from the request, its README or `SKILL.md`, and the code itself. If you had to infer it, say so.
- Know the rules the code must follow: `.gemini/system.md`, plus the `SKILL.md` of any skill the directory belongs to.

## 2. Look for problems

Trace data from where it enters (user input, files, network, subprocesses, environment) to where it has effects. Spend effort where failure is expensive. In rough priority order:

- **Wrong behavior:** Logic that is incorrect for some input, including empty, missing, malformed, very large, concurrent, and error cases; broken assumptions between files; behavior that contradicts docs or help text.
- **Security:** Untrusted input reaching shells, file paths, queries, or templates; path or symlink escapes; missing auth checks; secrets in code or logs.
- **Failure handling:** Errors that are swallowed, logged and ignored, or reported as success; partial updates left behind on failure; missing timeouts or cleanup; resource leaks.
- **Tests:** Critical paths and failure modes without tests, and assertions that cannot fail.
- **Design:** Only where it carries a real cost, such as duplicated logic that has drifted, dead code, leaky abstractions, or coupling that makes change risky.
- **Performance:** Unbounded work or payloads, repeated expensive calls, and blocking operations on hot paths.

Run the directory's unit tests or linters when that helps confirm a finding and has no side effects. Never run tests that touch real infrastructure, cloud accounts, or remote services.

## 3. Verify before reporting

A false positive costs more than a miss. For every candidate finding:

- Re-read the code and check whether a caller, guard, type, or test already prevents it.
- Name the concrete trigger: the input or sequence of events, and the wrong result it produces. If you cannot, drop the finding or mark it **Suspected** and say what would confirm it.
- Merge findings that share a root cause.

## 4. Report

Open with one or two sentences on what the directory does and an overall assessment of its production readiness.

Then list findings by severity, writing "None" under any empty group:

- **Critical:** Causes incorrect results, data loss, a security exposure, or a crash in realistic use.
- **Major:** Likely to cause bugs or outages, such as missing error handling, a race under plausible conditions, a risky path with no test, or a fragile design.
- **Minor:** Worth fixing but safe to defer. Keep this short and skip anything a formatter or linter enforces.

For each finding give:

1. **Location:** `path:line`
2. **Problem:** What goes wrong and the trigger that causes it.
3. **Fix:** The smallest correct fix; a short patch when it fits, otherwise the approach.

End with the **Top 3 Priorities** (fewer if there are fewer findings).

## Large directories

If the directory is too large to review thoroughly in one pass, list its logical submodules ranked by risk, review the highest-risk one in full, and stop for me to say continue. As a subagent that cannot wait for a reply, review as many of the highest-risk submodules as you can cover thoroughly and list the rest as not reviewed. Prefer depth over breadth.
