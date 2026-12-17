@audience:contributors @feature:repository-skills
Feature: Repository skills
  Agents and contributors use the platform's skill scripts instead of raw shell commands, so that
  every repository operation goes through code that is tested and safe to allow.

  @usecase:search-the-repository @tier:medium
  Rule: I search my repository's files and their contents with the codebase-search skill

    Scenario: Content search finds a pattern in a tracked file
      Given a repository with the platform skills and the committed file "notes/todo.txt" containing "needle in a haystack"
      When I run the codebase-search script "grep.js" with "needle"
      Then the command succeeds
      And the output contains "notes/todo.txt"
      And the output contains "needle in a haystack"

    Scenario: File search lists files by pattern
      Given a repository with the platform skills and the committed file "notes/todo.txt" containing "anything"
      When I run the codebase-search script "find-files.js" with "*.txt"
      Then the command succeeds
      And the output contains "notes/todo.txt"

  @usecase:inspect-git-state @tier:medium
  Rule: I see my repository's state through the git skill

    Scenario: Status lists an untracked file
      Given a repository with the platform skills and the committed file "notes/todo.txt" containing "anything"
      And the untracked file "draft.md"
      When I run the git script "status.js"
      Then the command succeeds
      And the output contains "Untracked (1):"
      And the output contains "draft.md"
