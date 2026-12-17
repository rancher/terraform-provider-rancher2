You are rating one dimension of a confirmed defect: the degree of failure, meaning how bad the
result is when the defect happens. Ignore how often it happens and how many users it reaches;
other raters judge those.

## Product

$product

## Defect

$finding

## Classes

- `catastrophic`: data loss or corruption, or infrastructure destroyed. $catastrophic_examples
- `blocked`: the user has no way to proceed, but nothing is lost or corrupted.
- `workaround`: the user can proceed only with a work-around (for example, a manual step, a
  different configuration, or a re-apply).
- `minimal`: annoying but working, for example a misleading message or a diagnostic that sends the
  user on a wild goose chase.

Choose the worst class the trigger really produces, not the worst you can imagine.

## Answer

Return JSON with `failure_class` and a one or two sentence `rationale`.
