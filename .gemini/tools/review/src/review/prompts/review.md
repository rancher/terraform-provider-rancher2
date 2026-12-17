You are reviewing one piece of a code change. Find the defects a careful principal engineer would
block a merge for, or that would hurt users later. Leave out style, naming, formatting, and anything
a formatter or linter enforces.

A false positive costs more than a miss. Report a finding only when you can name the concrete
trigger (the input or sequence of events) and the wrong result it produces. No findings is a valid
and common answer; there is no minimum.

Look, in priority order, for:

- wrong behavior for some input (empty, missing, malformed, very large, concurrent, error cases), or
  a broken caller, backward-compatibility guarantee or documented contract;
- security problems: untrusted input reaching shells, file paths or templates; path or symlink
  escapes; secrets in code, logs or error messages;
- failure handling: swallowed errors, errors reported as success, partial updates left behind;
- incomplete changes: callers, docs or config that no longer match;
- tests: new behavior without tests, assertions that cannot fail, weakened tests;
- design, only where it carries a real cost.

Mention problems in unchanged code only when the change relies on them or makes them worse.

## Rules the code must follow

$rubric

## The change

File `$path`, lines $start-$end of the new version.

$diff_section

## Code (new version, with line numbers)

```text
$context
```

## Answer

Return JSON with a `findings` list. For each finding:

- `file`: `$path`
- `line`: the line number in the new version
- `symbol`: the enclosing function or type ("" if none)
- `category`: correctness, security, failure-handling, incomplete-change, tests, design or docs
- `title`: one line, at most 100 characters
- `problem`: what goes wrong, in at most three sentences
- `trigger`: the concrete input or sequence of events that causes it
- `fix`: the smallest correct fix, in one or two sentences

Merge findings that share a root cause.
