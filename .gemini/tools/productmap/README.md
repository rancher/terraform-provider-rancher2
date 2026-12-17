# productmap

A deterministic, pass/fail check that a product's tests cover what the product actually offers.
It is part of layer 1 of the trust pyramid (deterministic verification).

- For a **terraform provider**, every entry point in the provider schema must be described in a
  curated **product map**. From the map, the tool derives the lifecycle permutations each entry
  point needs, such as create, targeted apply, taint, drift, import and destroy. Every permutation
  must then be exercised by a test that says so in an annotation comment.
- For **any product** (including one that is not a provider, such as the `.gemini/` tooling
  itself), every use case in the product's Gherkin feature files must be run by a test of its tier.
  See [Maps without a provider](#maps-without-a-provider).

The tool lives in `.gemini/tools/productmap/` so that it travels with the `.gemini/` directory to
every repository that syncs it (ADR 0009). It doesn't depend on anything else in the repository.
It reads `terraform providers schema -json`, JSON files, Gherkin files and comments in test files,
so you can reuse it in any repository (see
[Reusing it in another provider](#reusing-it-in-another-provider)).

```sh
make productmap          # regenerate product-map/surface.json and product-map/MATRIX.md
make productmap-check    # fail if the surface or matrix is stale or the map has findings
node .gemini/tools/productmap/cli.js --help
```

## Files

| File                       | Written by        | Purpose                                                                                                                  |
| -------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `product-map/map.json`     | people            | The curated map: what each entry point is for, how each attribute behaves, and the user workflows that must be tested    |
| `product-map/surface.json` | `surface` command | The normalized provider schema: every entry point and attribute, with its schema flags. Diffs show API changes in review |
| `product-map/MATRIX.md`    | `matrix` command  | The coverage matrix: every required permutation, its status and the tests that cover it. Reviewers read this             |

The surface and the matrix are generated, committed and kept current by `make productmap-check`
in CI. Both are written in the layout Prettier produces, so the formatter doesn't fight the tool.

## Commands and exit codes

| Command              | What it does                                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `surface`            | Runs `terraform providers schema -json` in a temporary directory against the locally built provider (via `dev_overrides`) and writes the surface file |
| `surface --check`    | Compares the committed surface with the provider's schema and lists every difference instead of writing                                               |
| `surface --schema f` | Reads saved `terraform providers schema -json` output instead of running terraform                                                                    |
| `matrix`             | Evaluates the map against the surface and the annotations, and writes the matrix                                                                      |
| `check`              | Evaluates the map, prints every finding and a coverage summary that lists every known defect, and verifies that the matrix is current                 |

Common options: `--root <dir>` (the repository root; default is the current directory) and
`--map <file>` (default `product-map/map.json`). `surface` also accepts `--terraform <bin>`.

The tool exits with `0` on pass, `1` on findings or a stale surface or matrix, and `2` on usage
or configuration errors (for example an unreadable map, invalid JSON or a missing `provider.source`).

## The map format

```json
{
  "provider": { "source": "rancher/file", "directory": "bin" },
  "surface": "surface.json",
  "matrix": "MATRIX.md",
  "tests": { "include": ["test/**/*_test.go"], "exclude": ["test/data/**"] },
  "permutations": { "resources": ["create", "replan", "destroy"] },
  "resources": {
    "file_local": {
      "description": "Writes a file to the local filesystem.",
      "attributes": {
        "contents": "update",
        "directory": "replace",
        "id": "computed"
      },
      "exempt": { "import": "Why this permutation cannot apply." }
    }
  },
  "dataSources": {
    "file_local": {
      "description": "Reads a file.",
      "attributes": { "directory": "input", "contents": "output" }
    }
  },
  "workflows": {
    "local-basic": {
      "description": "What the user is doing.",
      "tier": "medium",
      "uses": ["file_local", "data.file_local"]
    }
  }
}
```

- `provider.source` is the provider's source address. `provider.directory` is where the build
  puts the provider binary, relative to the root; the default is `bin`.
- `surface` and `matrix` are paths relative to the map; the matrix defaults to `MATRIX.md`.
- The map itself (the `--map` path), `surface`, `matrix` and `provider.directory` must resolve
  inside the root, after following symbolic links. The tool exits with `2` before it reads or
  writes a path outside it.
- `tests.include` and `tests.exclude` are globs relative to the root that select the files to
  scan for annotations. `node_modules` is always skipped.
- `permutations` optionally replaces the default permutations of a kind.
- Entry points are listed by kind: `resources`, `dataSources`, `ephemeralResources`,
  `listResources`, `actions` and `functions`. Each entry needs a `description`, maps **every**
  attribute in the surface (nested attributes are written as `parent.child`) to a behaviour, and
  may exempt required permutations, giving a reason for each one.
- `workflows` are curated user journeys that no feature file describes, for example a release
  check on real infrastructure. Each one needs a `description`, a `tier` (`small`, `medium` or
  `large`) and the mapped entry points it `uses`. A workflow counts as covered only by a test at
  its declared tier.
- `features.include` (optional) lists globs, relative to the root, of the Gherkin feature files
  that describe what the product's audiences do with it. See [Features and use cases](#features-and-use-cases).
  When it is set, every mapped entry point must be used by a use case or a workflow.
- `regenerate` (optional) is the command line that regenerates the generated files. The matrix
  header and the stale-file messages tell people to run it. The default is `make productmap`.
- `name` (optional) names the product in the matrix of a map without a provider.

### Maps without a provider

A map with no `surface` describes a product through its features only: it needs `tests` and
`features`, and the `surface` command exits with a configuration error. The `.gemini/` tooling is
mapped this way, with the `.gemini/` directory as the root:

```json
{
  "name": "the .gemini agent platform",
  "regenerate": "npm run productmap",
  "tests": { "include": ["features/steps/**/*.js"] },
  "features": { "include": ["features/**/*.feature"] }
}
```

## Features and use cases

Features are written in Gherkin and run by a BDD runner (godog for the provider's
`features/users`, cucumber-js for `.gemini/features`). Each Rule of a feature is one use case, and the tags carry the map's metadata:

```gherkin
@audience:users @feature:state-recovery
Feature: Recover files from state

  @usecase:restore-from-snapshot @tier:medium @uses:file_local,file_local_snapshot
  Rule: I restore a file from my state snapshot when it changes or goes missing

    @known-issue:KI-1
    Scenario: A missing file is restored from the snapshot
      ...
```

| Tag                                 | On                 | Meaning                                                                                                 |
| ----------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------- |
| `@feature:<id>`                     | Feature (required) | The feature's id, unique across the feature files                                                       |
| `@audience:<who>`                   | Feature (required) | Who the feature serves: `users` for the provider, `contributors` for the tooling                        |
| `@usecase:<id>`                     | Rule (required)    | The use case's id, unique across the feature files                                                      |
| `@tier:<tier>`                      | Rule (required)    | The tier of the test that runs the use case: `small`, `medium` or `large`                               |
| `@uses:<a>,<b>`                     | Rule               | The mapped entry points the use case relies on. Required, and checked against the map, for `users` only |
| `@known-issue`, `@known-issue:<id>` | Scenario or Rule   | The scenario documents a defect; the runner skips it unless asked to run known defects                  |

A scenario outside a Rule belongs to no use case and is a finding. A use case is covered when a
test at its tier carries a `feature.<id>` annotation for its feature, which says that test runs
the feature. The matrix lists every feature with a table of its use cases.

### Attribute behaviours

| Behaviour  | Allowed for | Meaning                                                     | Adds the permutation  |
| ---------- | ----------- | ----------------------------------------------------------- | --------------------- |
| `update`   | resources   | Changing the attribute updates the resource in place        | `update:<attribute>`  |
| `replace`  | resources   | Changing the attribute replaces the resource                | `replace:<attribute>` |
| `computed` | resources   | Set by the provider only                                    | none                  |
| `input`    | other kinds | Configurable input of a data source, function or other kind | none                  |
| `output`   | other kinds | Value the provider returns                                  | none                  |

The behaviour must agree with the schema. An attribute the schema marks configurable
(`required`, `optional`, a function `parameter`, a `variadic` parameter or a nested `block`) must
be `update`, `replace` or `input`. Any other attribute must be `computed` or `output`.

### Default permutations

| Kind          | Permutations                                                                                             |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| `resources`   | `create`, `targeted-apply`, `replan`, `forced-replace`, `drift`, `targeted-destroy`, `import`, `destroy` |
| `dataSources` | `read`                                                                                                   |
| other kinds   | none by default; they only need to be mapped unless `permutations` adds some                             |

Resources also need one `update:<attribute>` or `replace:<attribute>` permutation for each
attribute classified `update` or `replace`.

## Annotations

A test claims coverage with a comment, normally placed directly above the step or test function
that exercises it:

```go
// product-map: file_local create targeted-apply replan
// product-map: data.file_local read
// product-map: file_local_snapshot update:update_trigger known-defect
// product-map: workflow.linux-release
// product-map: feature.state-recovery
```

- The subject is the entry point's address: `<name>` for resources, `data.<name>`,
  `ephemeral.<name>`, `list.<name>`, `action.<name>`, `function.<name>`, `workflow.<id>`, or
  `feature.<id>` on the test that runs a feature's scenarios.
- List one or more permutations after the subject. Workflow and feature annotations take none.
- `known-defect` (anywhere after the subject) marks a test that documents a defect instead of
  passing. Such a test should skip loudly and say why.
- `#` comments work too, for HCL or shell test files.
- A file's tier comes from its Go build constraint (`//go:build medium` or `large`). Files in
  other languages declare it with a `product-map-tier: <tier>` comment (for example
  `// product-map-tier: medium` in cucumber-js step definitions). Files with neither are `small`.

## Coverage statuses

| Status                  | Meaning                                                                  |
| ----------------------- | ------------------------------------------------------------------------ |
| `covered`               | At least one annotated test exercises the permutation and passes         |
| `covered, KNOWN DEFECT` | Some scenarios pass, while other annotated tests document a defect       |
| `KNOWN DEFECT`          | Every annotated test documents a defect: the permutation is known broken |
| `MISSING`               | No annotated test. This is a finding                                     |
| `exempt`                | The map exempts the permutation, giving a reason                         |

A use case is `KNOWN DEFECT` when every one of its scenarios is tagged `@known-issue`, and
`covered, KNOWN DEFECT` when only some are. The `check` summary lists every known defect with its
`file:line` (the scenario's line for use cases), so they stay visible until someone fixes them.

## Findings

| Code                   | Cause                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `unmapped`             | An entry point is in the surface but not in the map                                                                   |
| `unmapped-attribute`   | An attribute is in the surface but not in the map                                                                     |
| `stale`                | An entry point is in the map but not in the surface                                                                   |
| `stale-attribute`      | An attribute is in the map but not in the surface                                                                     |
| `invalid-entry`        | An entry has no description, or an exemption has no reason                                                            |
| `invalid-behaviour`    | An attribute behaviour is unknown for its kind, or disagrees with whether the schema lets the attribute be configured |
| `stale-exemption`      | An exemption names a permutation the entry doesn't require                                                            |
| `invalid-workflow`     | A workflow has no description, an unknown tier, or `uses` that are missing or unmapped                                |
| `malformed-annotation` | An annotation names no subject, no permutation, or gives permutations to a workflow or feature                        |
| `unknown-subject`      | An annotation names an entry point, workflow or feature that isn't in the map or the feature files                    |
| `unknown-permutation`  | An annotation names a permutation its subject doesn't require                                                         |
| `uncovered`            | A required permutation has no annotated test                                                                          |
| `uncovered-workflow`   | A workflow has no annotated test                                                                                      |
| `workflow-tier`        | A workflow is only exercised by tests at a tier other than the one it declares                                        |
| `invalid-gherkin`      | A feature file has a structure the parser can't read, such as a step outside a scenario or an unclosed doc string     |
| `invalid-feature`      | A feature has no single `@feature` or `@audience` tag, or its id is already used                                      |
| `invalid-usecase`      | A Rule has no single `@usecase` or valid `@tier` tag, unmapped or missing `@uses`, no scenarios, or a used id         |
| `orphan-scenario`      | A scenario is outside any Rule, so it belongs to no use case                                                          |
| `empty-scenario`       | A scenario has no steps (counting backgrounds), or an outline has no examples                                         |
| `uncovered-usecase`    | No test carries a `feature.<id>` annotation for the use case's feature                                                |
| `usecase-tier`         | A use case's feature is only run by tests at a tier other than the one the use case declares                          |
| `unused-entry`         | With features included, an entry point is used by no `users` use case and no workflow                                 |

## Reusing it in another provider

1. Sync `.gemini/` into the repository (or copy `.gemini/tools/productmap/`). It needs Node 22 or
   later and has no npm dependencies.
2. Create `product-map/map.json` with `provider`, `surface` and `tests`, build the provider into
   `provider.directory`, and run `node .gemini/tools/productmap/cli.js surface`.
3. Run `check`. Each `unmapped` finding is one entry or attribute to describe and classify.
4. Annotate the tests, run `matrix`, and commit the map, surface and matrix.
5. Run `surface --check` and `check` in CI after the provider builds.
