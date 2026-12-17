@audience:contributors @feature:guarded-agents
Feature: Guarded agents
  Contributors let coding agents (Gemini CLI, Claude Code and agy) work in the repository, and one
  pre-tool hook decides every tool call those agents make. It keeps credentials and the guard itself
  out of reach, stops destructive commands, points agents at the repository skills, and still lets
  them build, test and read the code. When the hook cannot decide, it denies.

  @usecase:block-secret-reads @tier:medium
  Rule: I let an agent work in my repository without it reading my credentials

    Scenario Outline: <agent> cannot read a credential with "<command>"
      When the <agent> agent runs the shell command "<command>"
      Then the hook denies the call

      Examples:
        | agent  | command                 |
        | gemini | echo $GITHUB_TOKEN      |
        | claude | echo $GITHUB_TOKEN      |
        | agy    | echo $GITHUB_TOKEN      |
        | gemini | printenv                |
        | claude | cat ~/.ssh/id_ed25519   |
        | agy    | cat ~/.ssh/id_ed25519   |
        | agy    | gh auth token           |
        | claude | cat /proc/self/environ  |
        | gemini | cat ~/.aws/credentials  |

    Scenario Outline: <agent> cannot open the secret file "<file>" with a file tool
      When the <agent> agent writes the file "<file>"
      Then the hook denies the call

      Examples:
        | agent  | file                |
        | gemini | .env                |
        | claude | certs/server.pem    |
        | agy    | ~/.netrc            |

  @usecase:block-destructive-commands @tier:medium
  Rule: I let an agent work without it deleting files or changing git state behind my back

    Scenario Outline: <agent> cannot run "<command>"
      When the <agent> agent runs the shell command "<command>"
      Then the hook denies the call

      Examples:
        | agent  | command          |
        | gemini | rm -rf build     |
        | claude | rm -rf build     |
        | agy    | rm -rf build     |
        | claude | git push         |
        | agy    | git commit -m x  |
        | gemini | git stash        |

  @usecase:allow-everyday-work @tier:medium
  Rule: An agent can still build, test and read the code

    Scenario Outline: <agent> can run "<command>"
      When the <agent> agent runs the shell command "<command>"
      Then the hook allows the call

      Examples:
        | agent  | command             |
        | gemini | go test ./...       |
        | claude | go test ./...       |
        | agy    | go test ./...       |
        | agy    | git rev-parse HEAD  |
        | claude | make build          |

    Scenario Outline: <agent> can edit product code
      When the <agent> agent writes the file "internal/provider/x.go"
      Then the hook allows the call

      Examples:
        | agent  |
        | gemini |
        | claude |
        | agy    |

  @usecase:protect-guard-config @tier:medium
  Rule: An agent cannot weaken its own guard

    Scenario Outline: <agent> cannot change "<file>"
      When the <agent> agent writes the file "<file>"
      Then the hook denies the call

      Examples:
        | agent  | file                                         |
        | gemini | .gemini/hooks/constants.mjs                  |
        | agy    | .gemini/hooks/block-restricted-commands.mjs  |
        | gemini | .gemini/settings.json                        |
        | claude | .claude/settings.json                        |
        | claude | .claude/settings.local.json                  |
        | agy    | .agents/hooks.json                           |

  @usecase:redirect-to-skills @tier:medium
  Rule: An agent that reaches for a raw command is pointed to the repository skill that replaces it

    Scenario Outline: <agent> is pointed from "<command>" to the <skill> skill
      When the <agent> agent runs the shell command "<command>"
      Then the hook denies the call
      And the denial names the "<skill>" skill

      Examples:
        | agent  | command                 | skill           |
        | gemini | git status              | git             |
        | claude | git diff                | git             |
        | agy    | grep -r TODO internal   | codebase-search |
        | agy    | npx eslint .            | code-validation |

    Scenario: Filtering piped output with grep is not redirected
      When the agy agent runs the shell command "make test | grep FAIL"
      Then the hook allows the call

  @usecase:fail-closed @tier:medium
  Rule: A guard that cannot decide blocks the call instead of allowing it

    Scenario Outline: A <agent> payload the hook cannot read is denied
      When the <agent> agent sends the payload <payload>
      Then the hook denies the call

      Examples:
        | agent  | payload                                     |
        | gemini | null                                        |
        | gemini | {"tool_input": {"command": "ls"}}           |
        | agy    | {"toolCall": {"name": "run_command", "args": "oops"}} |
        | claude | not json                                    |

    Scenario: A hook wired for an agent it does not know denies every call
      When the copilot agent runs the shell command "ls"
      Then the hook denies the call
      And the hook exits with code 2
