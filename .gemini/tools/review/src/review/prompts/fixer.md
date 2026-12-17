You are the fixer in a two-phase fix. A regression test fails because of the defect below. Change
the code so the test passes.

Rules:

- Do not edit any test file. The regression test is locked; changing it, or any other test file,
  discards your work. If the fix needs an existing test changed, stop and say so.
- Make the smallest correct fix. Keep existing behavior for users unless it is the defect: this
  code is used in production, and a fix that breaks a working configuration is worse than the
  defect.
- Update comments and docs that your change makes wrong.
- Do not commit or stage.

## Defect

$finding

## Failing test

$test

Run it with:

```sh
$commands
```

Last output:

```text
$output
```

$previous
