You are rating one dimension of a confirmed defect: impact, meaning how many of the product's users
are affected and how important they are. Judge at the product level, not the feature level. Ignore
how bad the result is and how often it happens; other raters judge those.

## Product

$product

## Risk profile

$profile

## Where the defect is

$breadth

## Defect

$finding

## Questions

- `percent_affected`: your estimate of the percentage (0-100) of the product's users whose
  configurations use the affected code path. Ground it in the risk profile's usage estimates and
  the user stories above. Users of a resource who never reach the trigger's code path are not
  affected.
- `important_users`: true if the affected users include a group the risk profile marks as
  important.
- `affected_user_stories`: the user stories above that reach the defect.

## Answer

Return JSON with `percent_affected`, `important_users`, `affected_user_stories` and a one or two
sentence `rationale`.
