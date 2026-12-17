@audience:contributors @feature:downstream-sync
Feature: Downstream sync
  This repository is the upstream for the .gemini platform. Contributors install or update it in
  another repository with one command, and the platform arrives with everything it needs to run
  and to prove itself: its hooks, skills, tools, product map and behavior specs.

  @usecase:sync-platform-directory @tier:medium
  Rule: I install or update the .gemini platform in another repository from this one

    Scenario: A dry run plans the sync without changing the target
      Given an empty Git repository
      When I sync the platform into it with "--dry-run"
      Then the command succeeds
      And the output contains "DRY RUN (no disk modifications)"
      And the repository has no ".gemini" directory

    @known-issue:sync-skip-install-needs-prettier
    Scenario: A sync that skips the dependency install still installs the platform
      Given an empty Git repository
      When I sync the platform into it with "--skip-install --skip-validation"
      Then the command succeeds
      And the repository has the file ".gemini/tools/productmap/cli.js"
      And the repository has the file ".gemini/hooks/block-restricted-commands.mjs"
      And the repository has the file ".gemini/product-map/map.json"
      And the repository has the file ".gemini/.platform-manifest.json"
