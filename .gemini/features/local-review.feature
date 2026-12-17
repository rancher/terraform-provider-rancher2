@audience:contributors @feature:local-review
Feature: Local review
  Contributors review their change on their own machine before asking a person to, with a bounded
  run that finds, verifies and rates defects, and they check which models are reliable enough to
  route that work to.

  @usecase:review-a-directory @tier:medium
  Rule: I review a directory of my repository and get a report, without spending model tokens when I only want to check the scope

    Scenario: A dry run reviews every tracked file in the directory and writes a report
      Given a repository with the committed file "src/a.go"
      When I run the local review dry run on the directory "src"
      Then the command succeeds
      And the error output contains "scope: directory src (1 files"
      And the error output contains "exit 0 (no unresolved blockers)"
      And the repository has a review report under ".gemini/tmp/review"

  @usecase:track-model-reliability @tier:medium
  Rule: I see whether a newer model answers reliably before I route review work to it

    Scenario: A model with no recorded probes has no history
      Given an empty model reliability ledger
      When I print the model reliability summary
      Then the command succeeds
      And the output contains "No probes recorded yet."

    Scenario: Recorded denials keep a model unreliable
      Given a model reliability ledger with 2 "denied" probes of "gemini-4-neon-high"
      When I print the model reliability summary
      Then the command succeeds
      And the output contains "gemini-4-neon-high: last 2 calls 0 ok"
      And the output contains "not enough history (2/20 calls)"
