# Platform Sync

`gemini-dir-update.js` installs or updates the `.gemini/` platform directory in a target repository from a canonical source checkout. It prunes only files recorded in `.gemini/.platform-manifest.json`. An obsolete platform file from a sync before the manifest existed is removed only when its content matches a shipped version; other leftovers are listed in the sync output for you to delete by hand.

The sync overwrites `.gemini/`, hooks included, so it is developer-only: run it from a terminal. The `block-restricted-commands` hook denies agents running it (see [What the block-restricted-commands hook covers](../../README.md#what-the-block-restricted-commands-hook-covers)).

## Usage

```bash
# Direct script invocation
node .gemini/tools/sync/gemini-dir-update.js /path/to/canonical-repo/.gemini

# Via npm script
npm --prefix .gemini run update -- /path/to/canonical-repo/.gemini

# Via the root wrapper the sync writes into the target
./gemini-dir-update.js /path/to/canonical-repo/.gemini

# Preview changes without modifying disk
node .gemini/tools/sync/gemini-dir-update.js /path/to/canonical-repo/.gemini --dry-run
```

See [Updating or Installing the Platform](../../README.md#updating-or-installing-the-platform-gemini-dir-updatejs) for how the sync picks its target, what it removes, and the first sync after a layout move.

## Dependencies

- Node.js 22.5 or newer, with no packages beyond the Node standard library.
- `../../skills/git/scripts/product-roots.js` and `is-main-module.js`, which ship with the platform.
- After copying, the sync runs the orchestrator's `install-sdk.js` unless `--skip-install` is given.

## Tests

```bash
node --test .gemini/tools/sync/tests/*.test.js
```

The downstream-sync use cases are in [`../../features/downstream-sync.feature`](../../features/downstream-sync.feature).
