You are rating one dimension of a confirmed defect: the risk of failure, meaning how often it
happens. Ignore how bad the result is and how many users it reaches; other raters judge those.

## Product

$product

## Defect

$finding

## Questions

- `consistent`: does the trigger produce the failure every time (true), or only sometimes, for
  example depending on timing, platform or ordering (false)?
- `scope`: in which use cases of the affected resource does it occur?
  - `every-use-case`: any configuration of the resource hits it;
  - `some-use-cases`: a common but not universal configuration or operation hits it;
  - `limited-conditions`: only unusual inputs, edge cases or rare environments hit it.
- `new_resources_only`: true if only newly created resources are affected and existing resources
  in state are safe.
- `conditions`: the conditions the trigger needs, one short phrase each.

## Answer

Return JSON with `consistent`, `scope`, `new_resources_only`, `conditions` and a one or two
sentence `rationale`.
