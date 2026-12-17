You are verifying a reported defect. Do not trust the report: re-read the code and check whether a
caller, guard, type or test already prevents the problem.

## Reported finding

$finding

## Code (with line numbers)

```text
$context
```

## Answer

Return JSON with:

- `status`:
  - `confirmed` if you traced the trigger through the code and it produces the wrong result;
  - `refuted` if the code prevents it or the report misreads the code;
  - `suspected` if it is plausible but confirming it needs code that is not shown.
- `trigger`: for `confirmed`, the exact input or sequence of events and the wrong result; otherwise
  "".
- `reason`: one to three sentences. For `refuted`, name the guard or the misreading; for
  `suspected`, say what would confirm it.
