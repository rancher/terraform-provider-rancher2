import assert from "node:assert";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertPrUrlRepo,
  getCurrentBranch,
  getCurrentPRNumber,
  getRepoDetails,
  isOptionLike,
  isPrUrl,
  parsePrTarget,
  parsePrUrl,
  sys,
} from "../scripts/auth.js";
import { createPR, parseCreateArgs } from "../scripts/create_pr.js";
import { findPR } from "../scripts/find_pr.js";
import {
  hideResolvedCopilotReviews,
  isCopilotReview,
  minimizeComment,
  parseHideArgs,
} from "../scripts/hide_copilot_review.js";
import { isGraphqlAuthError, readComments } from "../scripts/read_comments.js";
import {
  chunkCycles,
  closeThread,
  filterActionable,
  isWindowsComment,
  normalizeThreads,
  parseRemediateArgs,
} from "../scripts/remediate_pr.js";
import { parseReplyArgs, replyComment } from "../scripts/reply-comment.js";
import { parseResolveArgs, resolveThread } from "../scripts/resolve_comment.js";
import {
  parseRespondArgs,
  respondComment,
} from "../scripts/respond_comment.js";
import {
  parseUpdateArgs,
  printHelp as printUpdateHelp,
  runCli as runUpdateCli,
  updatePR,
} from "../scripts/update_pr.js";

test("github-pr skill - getRepoDetails unit tests", async (t) => {
  await t.test(
    "resolves owner and repo from GH_REPO env variable",
    async () => {
      const originalGhRepo = process.env.GH_REPO;
      try {
        process.env.GH_REPO = "custom-org/custom-repo";
        const details = await getRepoDetails();
        assert.deepStrictEqual(details, {
          owner: "custom-org",
          repo: "custom-repo",
        });
      } finally {
        if (originalGhRepo !== undefined) {
          process.env.GH_REPO = originalGhRepo;
        } else {
          delete process.env.GH_REPO;
        }
      }
    },
  );

  await t.test(
    "resolves owner and repo from GITHUB_REPOSITORY env variable",
    async () => {
      const originalGhRepo = process.env.GH_REPO;
      const originalGithubRepo = process.env.GITHUB_REPOSITORY;
      try {
        delete process.env.GH_REPO;
        process.env.GITHUB_REPOSITORY = "upstream-org/upstream-repo";
        const details = await getRepoDetails();
        assert.deepStrictEqual(details, {
          owner: "upstream-org",
          repo: "upstream-repo",
        });
      } finally {
        if (originalGhRepo !== undefined) {
          process.env.GH_REPO = originalGhRepo;
        } else {
          delete process.env.GH_REPO;
        }
        if (originalGithubRepo !== undefined) {
          process.env.GITHUB_REPOSITORY = originalGithubRepo;
        } else {
          delete process.env.GITHUB_REPOSITORY;
        }
      }
    },
  );
});

test("github-pr skill - getCurrentPRNumber unit tests", async (t) => {
  await t.test(
    "resolves PR number by matching branch in open pulls",
    async () => {
      t.mock.method(sys, "execFileAsync", async (cmd, args) => {
        if (cmd === "git" && args.includes("--show-current")) {
          return { stdout: "feature/skill-update\n" };
        }
        return { stdout: "" };
      });

      const mockOctokit = {
        rest: {
          pulls: {
            list: async () => ({
              data: [
                { number: 101, head: { ref: "main" } },
                { number: 448, head: { ref: "feature/skill-update" } },
              ],
            }),
          },
        },
      };

      const originalGhRepo = process.env.GH_REPO;
      try {
        process.env.GH_REPO = "testowner/testrepo";
        const num = await getCurrentPRNumber(mockOctokit);
        assert.strictEqual(num, 448);
      } finally {
        if (originalGhRepo !== undefined) {
          process.env.GH_REPO = originalGhRepo;
        } else {
          delete process.env.GH_REPO;
        }
      }
    },
  );

  await t.test("uses provided repoDetails parameter directly", async () => {
    t.mock.method(sys, "execFileAsync", async (cmd, args) => {
      if (cmd === "git" && args.includes("--show-current")) {
        return { stdout: "feature/skill-update\n" };
      }
      return { stdout: "" };
    });

    let capturedParams = null;
    const mockOctokit = {
      rest: {
        pulls: {
          list: async (params) => {
            capturedParams = params;
            return {
              data: [{ number: 777, head: { ref: "feature/skill-update" } }],
            };
          },
        },
      },
    };

    const num = await getCurrentPRNumber(mockOctokit, {
      owner: "explicit-owner",
      repo: "explicit-repo",
    });
    assert.strictEqual(num, 777);
    assert.strictEqual(capturedParams.owner, "explicit-owner");
    assert.strictEqual(capturedParams.repo, "explicit-repo");
  });

  await t.test("getCurrentBranch retrieves branch name from git", async () => {
    t.mock.method(sys, "execFileAsync", async (cmd, args) => {
      if (cmd === "git" && args.includes("--show-current")) {
        return { stdout: "feature/ci-skills\n" };
      }
      return { stdout: "" };
    });

    const branch = await getCurrentBranch();
    assert.strictEqual(branch, "feature/ci-skills");
  });

  await t.test("getCurrentPRNumber uses paginate when available", async () => {
    t.mock.method(sys, "execFileAsync", async (cmd, args) => {
      if (cmd === "git" && args.includes("--show-current")) {
        return { stdout: "feature/paginated-branch\n" };
      }
      return { stdout: "" };
    });

    let paginateCalled = false;
    const mockOctokit = {
      paginate: async (endpoint, params) => {
        paginateCalled = true;
        assert.strictEqual(params.state, "open");
        return [
          { number: 101, head: { ref: "other-branch" } },
          { number: 102, head: { ref: "feature/paginated-branch" } },
        ];
      },
      rest: {
        pulls: {
          list: async () => {
            throw new Error("Should have called octokit.paginate");
          },
        },
      },
    };

    const num = await getCurrentPRNumber(mockOctokit, {
      owner: "org",
      repo: "repo",
    });
    assert.strictEqual(paginateCalled, true);
    assert.strictEqual(num, 102);
  });

  await t.test(
    "constrains match to head owner when fork PR shares branch name",
    async () => {
      t.mock.method(sys, "execFileAsync", async (cmd, args) => {
        if (cmd === "git" && args.includes("--show-current")) {
          return { stdout: "feature/shared-branch\n" };
        }
        if (
          cmd === "git" &&
          args.includes("get-url") &&
          args.includes("origin")
        ) {
          return {
            stdout: "git@github.com:myfork/terraform-provider-file.git\n",
          };
        }
        return { stdout: "" };
      });

      const mockOctokit = {
        rest: {
          pulls: {
            list: async () => ({
              data: [
                {
                  number: 101,
                  head: {
                    ref: "feature/shared-branch",
                    repo: { owner: { login: "otherfork" } },
                  },
                },
                {
                  number: 202,
                  head: {
                    ref: "feature/shared-branch",
                    repo: { owner: { login: "myfork" } },
                  },
                },
              ],
            }),
          },
        },
      };

      const num = await getCurrentPRNumber(mockOctokit, {
        owner: "upstream-org",
        repo: "upstream-repo",
      });
      assert.strictEqual(num, 202);
    },
  );

  await t.test(
    "paginates pulls.list beyond page 1 when octokit.paginate is unavailable",
    async () => {
      t.mock.method(sys, "execFileAsync", async (cmd, args) => {
        if (cmd === "git" && args.includes("--show-current")) {
          return { stdout: "feature/page2-branch\n" };
        }
        return { stdout: "" };
      });

      const queriedPages = [];
      const mockOctokit = {
        rest: {
          pulls: {
            list: async (params) => {
              queriedPages.push(params.page);
              if (params.page === 1) {
                const fullPage = Array.from({ length: 100 }, (_, i) => ({
                  number: i + 1,
                  head: { ref: `other-branch-${i}` },
                }));
                return { data: fullPage };
              }
              return {
                data: [{ number: 555, head: { ref: "feature/page2-branch" } }],
              };
            },
          },
        },
      };

      const num = await getCurrentPRNumber(mockOctokit, {
        owner: "org",
        repo: "repo",
      });
      assert.strictEqual(num, 555);
      assert.deepStrictEqual(queriedPages, [1, 2]);
    },
  );
});

test("github-pr skill - replyComment unit tests", async (t) => {
  await t.test("rejects empty commentId or body", async () => {
    await assert.rejects(async () => {
      await replyComment({
        octokit: {},
        owner: "rancher",
        repo: "terraform-provider-file",
        prNumber: 123,
        commentId: null,
        body: "hello",
      });
    }, /Missing comment ID/);

    await assert.rejects(async () => {
      await replyComment({
        octokit: {},
        owner: "rancher",
        repo: "terraform-provider-file",
        prNumber: 123,
        commentId: 456,
        body: "",
      });
    }, /cannot be empty/);
  });

  await t.test("calls createReplyForReviewComment successfully", async () => {
    let captured = null;
    const mockOctokit = {
      rest: {
        pulls: {
          createReplyForReviewComment: async (params) => {
            captured = params;
            return { data: { id: 789, body: params.body } };
          },
        },
      },
    };

    const result = await replyComment({
      octokit: mockOctokit,
      owner: "testowner",
      repo: "testrepo",
      prNumber: 42,
      commentId: 100,
      body: "Thanks for the review!",
    });

    assert.strictEqual(result.type, "review_reply");
    assert.deepStrictEqual(captured, {
      owner: "testowner",
      repo: "testrepo",
      pull_number: 42,
      comment_id: 100,
      body: "Thanks for the review!",
    });
  });

  await t.test(
    "falls back to issue comment when review comment gives 404",
    async () => {
      let capturedIssueComment = null;
      let getCommentCalled = false;
      const mockOctokit = {
        rest: {
          pulls: {
            createReplyForReviewComment: async () => {
              const err = new Error("Not found");
              err.status = 404;
              throw err;
            },
          },
          issues: {
            getComment: async () => {
              getCommentCalled = true;
              return { data: { id: 100 } };
            },
            createComment: async (params) => {
              capturedIssueComment = params;
              return { data: { id: 999 } };
            },
          },
        },
      };

      const result = await replyComment({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 42,
        commentId: 100,
        body: "General conversation reply",
      });

      assert.strictEqual(result.type, "issue_reply");
      assert.strictEqual(getCommentCalled, true);
      assert.match(capturedIssueComment.body, /> In reply to comment #100/);
      assert.match(capturedIssueComment.body, /General conversation reply/);
    },
  );

  await t.test(
    "re-throws 422 validation errors without falling back to issue comment",
    async () => {
      let issueCommentCreated = false;
      const mockOctokit = {
        rest: {
          pulls: {
            createReplyForReviewComment: async () => {
              const err = new Error("Validation Failed");
              err.status = 422;
              throw err;
            },
          },
          issues: {
            getComment: async () => ({ data: { id: 100 } }),
            createComment: async () => {
              issueCommentCreated = true;
            },
          },
        },
      };

      await assert.rejects(
        async () => {
          await replyComment({
            octokit: mockOctokit,
            owner: "testowner",
            repo: "testrepo",
            prNumber: 42,
            commentId: 100,
            body: "invalid body",
          });
        },
        (err) => err.status === 422,
      );

      assert.strictEqual(issueCommentCreated, false);
    },
  );

  await t.test(
    "resolves targetPrNumber from issueComment.issue_url when prNumber omitted",
    async () => {
      let capturedIssueComment = null;
      const mockOctokit = {
        rest: {
          pulls: {
            getReviewComment: async () => {
              const err = new Error("Not Found");
              err.status = 404;
              throw err;
            },
            createReplyForReviewComment: async () => {
              const err = new Error("Not Found");
              err.status = 404;
              throw err;
            },
          },
          issues: {
            getComment: async () => ({
              data: {
                id: 200,
                issue_url:
                  "https://api.github.com/repos/testowner/testrepo/issues/777",
              },
            }),
            createComment: async (params) => {
              capturedIssueComment = params;
              return { data: { id: 999 } };
            },
          },
        },
      };

      const result = await replyComment({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        commentId: 200,
        body: "Replying without known PR number",
      });

      assert.strictEqual(result.type, "issue_reply");
      assert.strictEqual(capturedIssueComment.issue_number, 777);
      assert.match(
        capturedIssueComment.body,
        /Replying without known PR number/,
      );
    },
  );

  await t.test(
    "replies to GraphQL thread ID using addPullRequestReviewThreadReply mutation",
    async () => {
      let capturedQuery = null;
      let capturedVars = null;
      const mockOctokit = {
        graphql: async (query, vars) => {
          capturedQuery = query;
          capturedVars = vars;
          return {
            addPullRequestReviewThreadReply: {
              comment: { id: "PRRC_1", databaseId: 999, body: vars.body },
            },
          };
        },
      };

      const result = await replyComment({
        octokit: mockOctokit,
        commentId: "PRRT_kwDO12345",
        body: "Addressed thread",
      });

      assert.strictEqual(result.type, "thread_reply");
      assert.strictEqual(result.data.databaseId, 999);
      assert.match(capturedQuery, /addPullRequestReviewThreadReply/);
      assert.strictEqual(capturedVars.threadId, "PRRT_kwDO12345");
      assert.strictEqual(capturedVars.body, "Addressed thread");
    },
  );

  await t.test(
    "automatically resolves prNumber from getReviewComment when prNumber is omitted",
    async () => {
      let capturedReply = null;
      const mockOctokit = {
        rest: {
          pulls: {
            getReviewComment: async ({ comment_id }) => {
              assert.strictEqual(comment_id, 100);
              return {
                data: {
                  id: 100,
                  pull_request_url:
                    "https://api.github.com/repos/testowner/testrepo/pulls/88",
                },
              };
            },
            createReplyForReviewComment: async (params) => {
              capturedReply = params;
              return { data: { id: 790, body: params.body } };
            },
          },
        },
      };

      const result = await replyComment({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        commentId: 100,
        body: "Discovered PR reply",
      });

      assert.strictEqual(result.type, "review_reply");
      assert.strictEqual(capturedReply.pull_number, 88);
      assert.strictEqual(capturedReply.comment_id, 100);
    },
  );
});

test("github-pr skill - updatePR unit tests", async (t) => {
  await t.test("throws when neither title nor body is provided", async () => {
    await assert.rejects(async () => {
      await updatePR({
        octokit: {},
        owner: "owner",
        repo: "repo",
        prNumber: 1,
      });
    }, /No title or body updates provided/);
  });

  await t.test(
    "calls octokit.rest.pulls.update with supplied fields",
    async () => {
      let captured = null;
      const mockOctokit = {
        rest: {
          pulls: {
            update: async (params) => {
              captured = params;
              return {
                data: { number: params.pull_number, title: params.title },
              };
            },
          },
        },
      };

      const updated = await updatePR({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 99,
        title: "New PR Title",
      });

      assert.strictEqual(updated.title, "New PR Title");
      assert.strictEqual(captured.title, "New PR Title");
      assert.strictEqual(captured.pull_number, 99);
    },
  );

  await t.test(
    "calls octokit.rest.pulls.update with supplied state",
    async () => {
      let captured = null;
      const mockOctokit = {
        rest: {
          pulls: {
            update: async (params) => {
              captured = params;
              return {
                data: { number: params.pull_number, state: params.state },
              };
            },
          },
        },
      };

      const updated = await updatePR({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 99,
        state: "closed",
      });

      assert.strictEqual(updated.state, "closed");
      assert.strictEqual(captured.state, "closed");
      assert.strictEqual(captured.pull_number, 99);
    },
  );

  await t.test(
    "runCli reads body from --body-file and updates PR successfully",
    async () => {
      let captured = null;
      const mockUpdatePR = async (params) => {
        captured = params;
        return {
          number: params.prNumber,
          title: params.title,
          body: params.body,
          state: "open",
        };
      };

      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "pr-body-file-test-"),
      );
      const bodyFilePath = path.join(tmpDir, "body.md");
      await fs.writeFile(
        bodyFilePath,
        "Detailed body from file content\n",
        "utf8",
      );

      try {
        const res = await runUpdateCli(
          ["99", "-t", "Updated Title", "--body-file", bodyFilePath],
          {
            getRepoDetails: async () => ({
              owner: "testowner",
              repo: "testrepo",
            }),
            getOctokit: async () => ({}),
            findPR: async () => ({ number: 99 }),
            updatePR: mockUpdatePR,
            log: () => {},
            error: () => {},
          },
        );

        assert.strictEqual(res.exitCode, 0);
        assert.strictEqual(captured.title, "Updated Title");
        assert.strictEqual(captured.body, "Detailed body from file content\n");
        assert.strictEqual(captured.prNumber, 99);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "runCli reports error and returns exitCode 1 when --body-file cannot be read",
    async () => {
      const errorLogs = [];
      const res = await runUpdateCli(
        ["99", "-t", "Title", "--body-file", "/nonexistent/path/missing.md"],
        {
          getRepoDetails: async () => ({
            owner: "testowner",
            repo: "testrepo",
          }),
          getOctokit: async () => ({}),
          findPR: async () => ({ number: 99 }),
          updatePR: async () => ({}),
          log: () => {},
          error: (msg) => errorLogs.push(msg),
        },
      );

      assert.strictEqual(res.exitCode, 1);
      assert.ok(
        errorLogs.some((l) =>
          l.includes("Error reading body file '/nonexistent/path/missing.md'"),
        ),
      );
    },
  );

  await t.test(
    "runCli rejects missing flag value and returns exitCode 1",
    async () => {
      const errorLogs = [];
      const res = await runUpdateCli(["99", "-t", "Title", "--body-file"], {
        log: () => {},
        error: (msg) => errorLogs.push(msg),
      });

      assert.strictEqual(res.exitCode, 1);
      assert.ok(
        errorLogs.some((l) =>
          l.includes("Option '--body-file' requires a value."),
        ),
      );
    },
  );
});

test("github-pr skill - resolveThread unit tests", async (t) => {
  await t.test("calls octokit.graphql with threadId", async () => {
    let capturedQuery = null;
    let capturedVars = null;

    const mockOctokit = {
      graphql: async (query, vars) => {
        capturedQuery = query;
        capturedVars = vars;
        return {
          resolveReviewThread: {
            thread: { id: vars.threadId, isResolved: true },
          },
        };
      },
    };

    const thread = await resolveThread({
      octokit: mockOctokit,
      threadId: "PRRT_kwDOAbc123",
    });

    assert.strictEqual(thread.id, "PRRT_kwDOAbc123");
    assert.strictEqual(thread.isResolved, true);
    assert.match(capturedQuery, /resolveReviewThread/);
    assert.strictEqual(capturedVars.threadId, "PRRT_kwDOAbc123");
  });

  await t.test(
    "resolves thread given numeric comment ID by matching review threads",
    async () => {
      let capturedThreadId = null;
      const mockOctokit = {
        graphql: async (query, vars) => {
          if (query.includes("resolveReviewThread")) {
            capturedThreadId = vars.threadId;
            return {
              resolveReviewThread: {
                thread: { id: vars.threadId, isResolved: true },
              },
            };
          }
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      id: "PRRT_match",
                      comments: {
                        pageInfo: { hasNextPage: false },
                        nodes: [{ databaseId: 1001 }],
                      },
                    },
                  ],
                },
              },
            },
          };
        },
        rest: { issues: { listComments: () => {} } },
        paginate: async () => [],
      };

      const thread = await resolveThread({
        octokit: mockOctokit,
        threadId: 1001,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 42,
      });

      assert.strictEqual(thread.id, "PRRT_match");
      assert.strictEqual(capturedThreadId, "PRRT_match");
    },
  );

  await t.test(
    "throws when numeric comment ID is not found in review threads",
    async () => {
      const mockOctokit = {
        graphql: async () => ({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false },
                nodes: [],
              },
            },
          },
        }),
        rest: { issues: { listComments: () => {} } },
        paginate: async () => [],
      };

      await assert.rejects(async () => {
        await resolveThread({
          octokit: mockOctokit,
          threadId: 9999,
          owner: "testowner",
          repo: "testrepo",
          prNumber: 42,
        });
      }, /No review thread found containing comment #9999/);
    },
  );

  await t.test(
    "resolves thread by numeric comment ID automatically discovering prNumber via getReviewComment",
    async () => {
      let queriedPr = null;
      const mockOctokit = {
        graphql: async (query, vars) => {
          if (query.includes("resolveReviewThread")) {
            return {
              resolveReviewThread: {
                thread: { id: vars.threadId, isResolved: true },
              },
            };
          }
          queriedPr = vars.prNumber;
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      id: "PRRT_discovered",
                      comments: {
                        pageInfo: { hasNextPage: false },
                        nodes: [{ databaseId: 2002 }],
                      },
                    },
                  ],
                },
              },
            },
          };
        },
        rest: {
          pulls: {
            getReviewComment: async ({ comment_id }) => {
              assert.strictEqual(comment_id, 2002);
              return {
                data: {
                  id: 2002,
                  pull_request_url:
                    "https://api.github.com/repos/testowner/testrepo/pulls/77",
                },
              };
            },
          },
        },
      };

      const thread = await resolveThread({
        octokit: mockOctokit,
        threadId: 2002,
        owner: "testowner",
        repo: "testrepo",
      });

      assert.strictEqual(thread.id, "PRRT_discovered");
      assert.strictEqual(queriedPr, 77);
    },
  );

  await t.test(
    "calls unresolveReviewThread mutation when unresolve is true",
    async () => {
      let capturedQuery = null;
      let capturedVars = null;

      const mockOctokit = {
        graphql: async (query, vars) => {
          capturedQuery = query;
          capturedVars = vars;
          return {
            unresolveReviewThread: {
              thread: { id: vars.threadId, isResolved: false },
            },
          };
        },
      };

      const thread = await resolveThread({
        octokit: mockOctokit,
        threadId: "PRRT_kwDOAbc123",
        unresolve: true,
      });

      assert.strictEqual(thread.id, "PRRT_kwDOAbc123");
      assert.strictEqual(thread.isResolved, false);
      assert.match(capturedQuery, /unresolveReviewThread/);
      assert.strictEqual(capturedVars?.threadId, "PRRT_kwDOAbc123");
    },
  );
});

test("github-pr skill - findPR unit tests", async (t) => {
  await t.test("rejects PR number zero without calling the API", async () => {
    let called = false;
    const mockOctokit = {
      rest: {
        pulls: {
          get: async () => {
            called = true;
            return { data: {} };
          },
        },
      },
    };
    for (const target of ["0", "#0", "00"]) {
      await assert.rejects(
        findPR({ octokit: mockOctokit, owner: "o", repo: "r", target }),
        /must be a positive integer/,
      );
    }
    assert.strictEqual(called, false);
  });

  await t.test(
    'resolves current branch PR when target is "current" or "HEAD"',
    async () => {
      t.mock.method(sys, "execFileAsync", async (cmd, args) => {
        if (cmd === "git" && args.includes("--show-current")) {
          return { stdout: "feature/skill-update\n" };
        }
        return { stdout: "" };
      });

      const mockOctokit = {
        rest: {
          pulls: {
            list: async () => ({
              data: [{ number: 555, head: { ref: "feature/skill-update" } }],
            }),
            get: async ({ pull_number }) => ({
              data: { number: pull_number, title: "Current PR" },
            }),
          },
        },
      };

      const originalGhRepo = process.env.GH_REPO;
      try {
        process.env.GH_REPO = "testowner/testrepo";

        const prCurrent = await findPR({
          octokit: mockOctokit,
          owner: "testowner",
          repo: "testrepo",
          target: "current",
        });
        assert.strictEqual(prCurrent.number, 555);

        const prHead = await findPR({
          octokit: mockOctokit,
          owner: "testowner",
          repo: "testrepo",
          target: "HEAD",
        });
        assert.strictEqual(prHead.number, 555);
      } finally {
        if (originalGhRepo !== undefined) {
          process.env.GH_REPO = originalGhRepo;
        } else {
          delete process.env.GH_REPO;
        }
      }
    },
  );
  await t.test("treats decimal digit target as PR number", async () => {
    let captured = null;
    const mockOctokit = {
      rest: {
        pulls: {
          get: async (params) => {
            captured = params;
            return { data: { number: params.pull_number, title: "Test PR" } };
          },
        },
      },
    };

    const pr = await findPR({
      octokit: mockOctokit,
      owner: "testowner",
      repo: "testrepo",
      target: "123",
    });

    assert.strictEqual(pr.number, 123);
    assert.strictEqual(captured.pull_number, 123);
  });

  await t.test(
    "treats numeric-prefix branch like 123-fix as branch name, not PR number",
    async () => {
      let listCaptured = null;
      let getCaptured = null;
      const mockOctokit = {
        rest: {
          pulls: {
            list: async (params) => {
              listCaptured = params;
              return { data: [{ number: 999 }] };
            },
            get: async (params) => {
              getCaptured = params;
              return {
                data: { number: params.pull_number, title: "Branch PR" },
              };
            },
          },
        },
      };

      const pr = await findPR({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        target: "123-fix",
      });

      assert.strictEqual(pr.number, 999);
      assert.strictEqual(listCaptured.head, "testowner:123-fix");
      assert.strictEqual(getCaptured.pull_number, 999);
    },
  );

  await t.test(
    "treats # prefixed number like #448 as numeric PR number",
    async () => {
      let captured = null;
      const mockOctokit = {
        rest: {
          pulls: {
            get: async (params) => {
              captured = params;
              return { data: { number: params.pull_number, title: "Hash PR" } };
            },
          },
        },
      };

      const pr = await findPR({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        target: "#448",
      });

      assert.strictEqual(pr.number, 448);
      assert.strictEqual(captured.pull_number, 448);
    },
  );

  await t.test(
    "preserves explicit user:branch format in head filter",
    async () => {
      let listCaptured = null;
      const mockOctokit = {
        rest: {
          pulls: {
            list: async (params) => {
              listCaptured = params;
              return { data: [{ number: 777 }] };
            },
            get: async (params) => ({ data: { number: params.pull_number } }),
          },
        },
      };

      const pr = await findPR({
        octokit: mockOctokit,
        owner: "upstream-org",
        repo: "provider-repo",
        target: "forkuser:feature-branch",
      });

      assert.strictEqual(pr.number, 777);
      assert.strictEqual(listCaptured.head, "forkuser:feature-branch");
    },
  );

  await t.test(
    "falls back to searching open PRs by head.ref when owner:branch query returns empty",
    async () => {
      let callCount = 0;
      const mockOctokit = {
        rest: {
          pulls: {
            list: async (params) => {
              callCount++;
              if (params.head === "upstream-org:fork-feature") {
                return { data: [] };
              }
              return {
                data: [
                  { number: 888, head: { ref: "other" } },
                  { number: 999, head: { ref: "fork-feature" } },
                ],
              };
            },
            get: async (params) => ({
              data: { number: params.pull_number, title: "Found Fork PR" },
            }),
          },
        },
      };

      const pr = await findPR({
        octokit: mockOctokit,
        owner: "upstream-org",
        repo: "provider-repo",
        target: "fork-feature",
      });

      assert.strictEqual(pr.number, 999);
      assert.strictEqual(callCount, 2);
    },
  );

  await t.test(
    "prioritizes open PRs over closed PRs in head.ref fallback search",
    async () => {
      const mockOctokit = {
        rest: {
          pulls: {
            list: async (params) => {
              if (params.head) {
                return { data: [] };
              }
              return {
                data: [
                  {
                    number: 100,
                    state: "closed",
                    head: { ref: "fork-feature" },
                  },
                  { number: 200, state: "open", head: { ref: "fork-feature" } },
                ],
              };
            },
            get: async (params) => ({
              data: { number: params.pull_number, title: "Found Open Fork PR" },
            }),
          },
        },
      };

      const pr = await findPR({
        octokit: mockOctokit,
        owner: "upstream-org",
        repo: "provider-repo",
        target: "fork-feature",
      });

      assert.strictEqual(pr.number, 200);
    },
  );

  await t.test("resolves PR from GitHub PR URL", async () => {
    let captured = null;
    const mockOctokit = {
      rest: {
        pulls: {
          get: async (params) => {
            captured = params;
            return { data: { number: params.pull_number, title: "From URL" } };
          },
        },
      },
    };

    const pr = await findPR({
      octokit: mockOctokit,
      owner: "testowner",
      repo: "testrepo",
      target: "https://github.com/testowner/testrepo/pull/555",
    });

    assert.strictEqual(pr.number, 555);
    assert.strictEqual(captured.pull_number, 555);
  });

  await t.test(
    "prioritizes open PRs over closed PRs in direct head query",
    async () => {
      const queries = [];
      const mockOctokit = {
        rest: {
          pulls: {
            list: async (params) => {
              queries.push(params);
              return {
                data: [
                  { number: 222, state: "closed", head: { ref: "my-feature" } },
                  { number: 333, state: "open", head: { ref: "my-feature" } },
                ],
              };
            },
            get: async (params) => ({
              data: { number: params.pull_number, title: "Open PR" },
            }),
          },
        },
      };

      const pr = await findPR({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        target: "my-feature",
      });

      assert.strictEqual(pr.number, 333);
      assert.strictEqual(queries[0].head, "testowner:my-feature");
    },
  );
});

test("github-pr skill - readComments unit tests", async (t) => {
  await t.test(
    "paginates GraphQL review threads and thread comments",
    async () => {
      let threadQueryCount = 0;
      const mockOctokit = {
        rest: {
          issues: {
            listComments: () => {},
          },
        },
        paginate: async () => [{ id: 1, body: "Issue comment 1" }],
        graphql: async (query, vars) => {
          if (vars.threadId) {
            // Comment pagination
            return {
              node: {
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      databaseId: 1002,
                      body: "Reply comment",
                      author: { login: "dev" },
                    },
                  ],
                },
              },
            };
          }
          threadQueryCount++;
          if (threadQueryCount === 1) {
            return {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: true, endCursor: "c1" },
                    nodes: [
                      {
                        id: "PRRT_1",
                        isResolved: false,
                        comments: {
                          pageInfo: { hasNextPage: true, endCursor: "cc1" },
                          nodes: [
                            {
                              databaseId: 1001,
                              body: "First comment",
                              author: { login: "reviewer" },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            };
          }
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "PRRT_2",
                      isResolved: true,
                      comments: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            databaseId: 1003,
                            body: "Thread 2 comment",
                            author: { login: "reviewer" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          };
        },
      };

      const res = await readComments({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 42,
      });

      assert.strictEqual(res.conversationComments.length, 1);
      assert.strictEqual(res.reviewThreads.length, 2);
      assert.strictEqual(res.reviewThreads[0].id, "PRRT_1");
      assert.strictEqual(res.reviewThreads[0].comments.nodes.length, 2);
      assert.strictEqual(res.reviewThreads[1].id, "PRRT_2");
      assert.strictEqual(res.reviewThreads[1].isResolved, true);
    },
  );

  await t.test(
    "falls back to REST review comments when GraphQL fails and sets id to null",
    async () => {
      const mockOctokit = {
        paginate: async (method) => {
          if (method.name === "listComments") {
            return [{ id: 50, body: "General comment" }];
          }
          return [
            {
              id: 200,
              node_id: "PRRC_abc123",
              user: { login: "reviewer" },
              body: "REST review comment",
              path: "main.go",
              line: 10,
              original_line: 8,
            },
          ];
        },
        graphql: async () => {
          throw new Error("GraphQL forbidden");
        },
        rest: {
          issues: { listComments: { name: "listComments" } },
          pulls: { listReviewComments: { name: "listReviewComments" } },
        },
      };

      const res = await readComments({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 42,
      });

      assert.strictEqual(res.reviewThreads.length, 1);
      assert.strictEqual(res.reviewThreads[0].id, null);
      assert.strictEqual(res.reviewThreads[0].isResolvable, false);
      assert.strictEqual(
        res.reviewThreads[0].comments.nodes[0].databaseId,
        200,
      );
      assert.strictEqual(
        res.reviewThreads[0].comments.nodes[0].originalLine,
        8,
      );
    },
  );

  await t.test(
    "preserves originalLine when line is null in GraphQL query",
    async () => {
      const mockOctokit = {
        graphql: async () => ({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "PRRT_orig",
                    isResolved: false,
                    comments: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          databaseId: 555,
                          body: "Comment on original line",
                          author: { login: "reviewer" },
                          path: "main.go",
                          line: null,
                          originalLine: 42,
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        }),
      };

      const res = await readComments({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 99,
      });

      assert.strictEqual(res.reviewThreads.length, 1);
      const comment = res.reviewThreads[0].comments.nodes[0];
      assert.strictEqual(comment.line, null);
      assert.strictEqual(comment.originalLine, 42);
    },
  );

  await t.test(
    'coerces string prNumber like "#42" to integer for GraphQL query',
    async () => {
      let capturedPr = null;
      const mockOctokit = {
        graphql: async (query, vars) => {
          capturedPr = vars.prNumber;
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false },
                  nodes: [],
                },
              },
            },
          };
        },
      };

      await readComments({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: "#42",
      });

      assert.strictEqual(typeof capturedPr, "number");
      assert.strictEqual(capturedPr, 42);
    },
  );

  await t.test("resolves PR URL in readComments prNumber", async () => {
    let capturedPr = null;
    const mockOctokit = {
      graphql: async (query, vars) => {
        capturedPr = vars.prNumber;
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false },
                nodes: [],
              },
            },
          },
        };
      },
    };

    await readComments({
      octokit: mockOctokit,
      owner: "testowner",
      repo: "testrepo",
      prNumber: "https://github.com/testowner/testrepo/pull/999",
    });

    assert.strictEqual(capturedPr, 999);
  });

  await t.test(
    "filters review threads when unresolvedOnly is true",
    async () => {
      const mockOctokit = {
        graphql: async () => ({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    id: "PRRT_unresolved",
                    isResolved: false,
                    comments: { nodes: [] },
                  },
                  {
                    id: "PRRT_resolved",
                    isResolved: true,
                    comments: { nodes: [] },
                  },
                ],
              },
            },
          },
        }),
      };

      const res = await readComments({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 42,
        unresolvedOnly: true,
      });

      assert.strictEqual(res.reviewThreads.length, 1);
      assert.strictEqual(res.reviewThreads[0].id, "PRRT_unresolved");
      assert.strictEqual(res.reviewThreads[0].isResolved, false);
    },
  );

  await t.test(
    'passes coerced numeric prNumber to REST fallback when prNumber has "#" prefix',
    async () => {
      let capturedParams = null;
      const mockOctokit = {
        graphql: async () => {
          throw new Error("GraphQL error");
        },
        rest: {
          pulls: {
            listReviewComments: async (params) => {
              capturedParams = params;
              return { data: [] };
            },
          },
        },
      };

      await readComments({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: "#77",
      });

      assert.strictEqual(typeof capturedParams.pull_number, "number");
      assert.strictEqual(capturedParams.pull_number, 77);
    },
  );

  await t.test(
    "clears partial GraphQL results when later page fails and falls back cleanly to REST",
    async () => {
      let callCount = 0;
      const mockOctokit = {
        graphql: async () => {
          callCount++;
          if (callCount === 1) {
            return {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: [
                      {
                        id: "PRRT_partial",
                        isResolved: false,
                        comments: { nodes: [{ id: "1", body: "Partial" }] },
                      },
                    ],
                    pageInfo: { hasNextPage: true, endCursor: "cursor_1" },
                  },
                },
              },
            };
          }
          throw new Error("GraphQL secondary page failure");
        },
        rest: {
          pulls: {
            listReviewComments: async () => ({
              data: [
                {
                  id: 999,
                  body: "REST comment",
                  user: { login: "reviewer" },
                  path: "file.js",
                  line: 10,
                  created_at: "2026-10-20T00:00:00Z",
                },
              ],
            }),
          },
        },
      };

      const res = await readComments({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 448,
      });

      assert.strictEqual(res.reviewThreads.length, 1);
      assert.strictEqual(res.reviewThreads[0].id, null);
      assert.strictEqual(
        res.reviewThreads[0].comments.nodes[0].databaseId,
        999,
      );
      assert.strictEqual(
        res.reviewThreads[0].comments.nodes[0].body,
        "REST comment",
      );
    },
  );
});

test("github-pr skill - parseReplyArgs unit tests", async (t) => {
  await t.test("parses [comment_id, body]", () => {
    const parsed = parseReplyArgs(["123", "Fixed in commit abc"]);
    assert.deepStrictEqual(parsed, {
      prNumber: undefined,
      commentId: 123,
      body: "Fixed in commit abc",
    });
  });

  await t.test("parses unquoted multi-word body [comment_id, ...words]", () => {
    const parsed = parseReplyArgs(["123", "Looks", "good", "to", "me"]);
    assert.deepStrictEqual(parsed, {
      prNumber: undefined,
      commentId: 123,
      body: "Looks good to me",
    });
  });

  await t.test("parses [pr_number, comment_id, ...words]", () => {
    const parsed = parseReplyArgs(["42", "123", "Looks", "great"]);
    assert.deepStrictEqual(parsed, {
      prNumber: 42,
      commentId: 123,
      body: "Looks great",
    });
  });

  await t.test("parses [comment_id, ...words, #pr_number]", () => {
    const parsed = parseReplyArgs(["123", "Looks", "great", "#42"]);
    assert.deepStrictEqual(parsed, {
      prNumber: 42,
      commentId: 123,
      body: "Looks great",
    });
  });

  await t.test(
    "reads two leading numbers as '<pr> <comment_id>', so a trailing '#N' stays in the body",
    () => {
      // A body ending in an issue reference is common; reading '#470' as the PR would misroute the reply
      assert.deepStrictEqual(
        parseReplyArgs(["469", "3012345678", "Fixed", "in", "#470"]),
        {
          prNumber: 469,
          commentId: 3012345678,
          body: "Fixed in #470",
        },
      );
      assert.deepStrictEqual(parseReplyArgs(["100", "200", "#5"]), {
        prNumber: 100,
        commentId: 200,
        body: "#5",
      });
      // '-p' removes the ambiguity
      assert.deepStrictEqual(parseReplyArgs(["100", "-m", "200", "-p", "5"]), {
        prNumber: 5,
        commentId: 100,
        body: "200",
      });
    },
  );

  await t.test(
    "keeps a trailing bare number in the body instead of treating it as the PR",
    () => {
      const parsed = parseReplyArgs(["3012345678", "Fixed", "in", "PR", "42"]);
      assert.deepStrictEqual(parsed, {
        prNumber: undefined,
        commentId: 3012345678,
        body: "Fixed in PR 42",
      });
    },
  );

  await t.test(
    "rejects unknown options instead of posting them as the body",
    () => {
      assert.deepStrictEqual(parseReplyArgs(["123", "--dry-run", "text"]), {
        error:
          "Unknown option: --dry-run. Use -m for a body that starts with '-'.",
      });
    },
  );

  await t.test("rejects -m and -p without a value", () => {
    assert.deepStrictEqual(parseReplyArgs(["123", "-m"]), {
      error: "Option '-m' requires a value.",
    });
    // '#0' must not become a falsy PR that falls back to comment-owner or current-PR lookup
    const zero = { error: "The PR number must be a positive integer." };
    assert.deepStrictEqual(parseReplyArgs(["123", "body", "#0"]), zero);
    assert.deepStrictEqual(parseReplyArgs(["123", "body", "-p", "0"]), zero);
    assert.deepStrictEqual(parseReplyArgs(["#0", "123", "body"]), zero);
    assert.deepStrictEqual(parseReplyArgs(["123", "body", "-p"]), {
      error: "Option '-p' requires a value.",
    });
    assert.deepStrictEqual(parseReplyArgs(["123", "-p", "--body", "x"]), {
      error: "Option '-p' requires a value.",
    });
  });

  await t.test("allows an option-like body after -m", () => {
    assert.deepStrictEqual(
      parseReplyArgs(["123", "-m", "--force", "is", "now", "rejected"]),
      {
        prNumber: undefined,
        commentId: 123,
        body: "--force is now rejected",
      },
    );
  });

  await t.test("parses # prefixed comment_id and pr_number", () => {
    const parsed = parseReplyArgs(["#42", "#123", "Looks", "great"]);
    assert.deepStrictEqual(parsed, {
      prNumber: 42,
      commentId: 123,
      body: "Looks great",
    });
  });

  await t.test("parses GraphQL thread ID in parseReplyArgs", () => {
    const parsed1 = parseReplyArgs(["PRRT_kwDOAbc123", "Fixed in commit abc"]);
    assert.deepStrictEqual(parsed1, {
      prNumber: undefined,
      commentId: "PRRT_kwDOAbc123",
      body: "Fixed in commit abc",
    });

    const parsed2 = parseReplyArgs([
      "42",
      "PRRT_kwDOAbc123",
      "Fixed in commit abc",
    ]);
    assert.deepStrictEqual(parsed2, {
      prNumber: 42,
      commentId: "PRRT_kwDOAbc123",
      body: "Fixed in commit abc",
    });
  });

  await t.test('parses "current" keyword in parseReplyArgs', () => {
    const parsed1 = parseReplyArgs(["current", "123", "Looks great"]);
    assert.deepStrictEqual(parsed1, {
      prNumber: undefined,
      commentId: 123,
      body: "Looks great",
    });

    const parsed2 = parseReplyArgs(["123", "Looks great", "current"]);
    assert.deepStrictEqual(parsed2, {
      prNumber: undefined,
      commentId: 123,
      body: "Looks great",
    });
  });

  await t.test(
    "parses [comment_id, pr_number, ...words] with larger comment ID or hash prefix",
    () => {
      const parsed1 = parseReplyArgs([
        "1958291048",
        "448",
        "Fixed",
        "in",
        "commit",
      ]);
      assert.deepStrictEqual(parsed1, {
        prNumber: 448,
        commentId: 1958291048,
        body: "Fixed in commit",
      });

      const parsed2 = parseReplyArgs(["123", "#448", "Addressed", "note"]);
      assert.deepStrictEqual(parsed2, {
        prNumber: 448,
        commentId: 123,
        body: "Addressed note",
      });

      const parsed3 = parseReplyArgs(["123", "current", "Addressed", "note"]);
      assert.deepStrictEqual(parsed3, {
        prNumber: undefined,
        commentId: 123,
        body: "Addressed note",
      });

      const parsed4 = parseReplyArgs([
        "PRRT_kwDO123",
        "448",
        "Addressed",
        "thread",
      ]);
      assert.deepStrictEqual(parsed4, {
        prNumber: 448,
        commentId: "PRRT_kwDO123",
        body: "Addressed thread",
      });

      const parsed5 = parseReplyArgs([
        "PRRT_kwDO123",
        "current",
        "Addressed",
        "thread",
      ]);
      assert.deepStrictEqual(parsed5, {
        prNumber: undefined,
        commentId: "PRRT_kwDO123",
        body: "Addressed thread",
      });

      const parsed6 = parseReplyArgs(["999", "448", "Fixed", "in", "commit"]);
      assert.deepStrictEqual(parsed6, {
        prNumber: 448,
        commentId: 999,
        body: "Fixed in commit",
      });
    },
  );

  await t.test("parses -m and --body flags in parseReplyArgs", () => {
    const res1 = parseReplyArgs(["123", "-m", "Fixed issue in commit"]);
    assert.deepStrictEqual(res1, {
      prNumber: undefined,
      commentId: 123,
      body: "Fixed issue in commit",
    });

    const res2 = parseReplyArgs([
      "448",
      "999",
      "--body",
      "Detailed explanation",
    ]);
    assert.deepStrictEqual(res2, {
      prNumber: 448,
      commentId: 999,
      body: "Detailed explanation",
    });

    const res3 = parseReplyArgs(["PRRT_kwDO123", "-m", "Thread reply"]);
    assert.deepStrictEqual(res3, {
      prNumber: undefined,
      commentId: "PRRT_kwDO123",
      body: "Thread reply",
    });
  });

  await t.test("parses PR URL in parseReplyArgs", () => {
    const res = parseReplyArgs([
      "https://github.com/owner/repo/pull/448",
      "123",
      "URL reply",
    ]);
    assert.deepStrictEqual(res, {
      prNumber: 448,
      commentId: 123,
      body: "URL reply",
      prUrl: "https://github.com/owner/repo/pull/448",
    });
  });

  await t.test(
    "does not treat a non-anchored /pull/N string as a PR URL",
    () => {
      const res = parseReplyArgs(["123", "see", "notes/pull/5"]);
      assert.deepStrictEqual(res, {
        prNumber: undefined,
        commentId: 123,
        body: "see notes/pull/5",
      });
    },
  );

  await t.test("parses branch target in parseReplyArgs", () => {
    const res1 = parseReplyArgs(["feature-branch", "123", "Branch reply"]);
    assert.deepStrictEqual(res1, {
      prTarget: "feature-branch",
      prNumber: undefined,
      commentId: 123,
      body: "Branch reply",
    });

    const res2 = parseReplyArgs([
      "feature-branch",
      "123",
      "-m",
      "Explicit message",
    ]);
    assert.deepStrictEqual(res2, {
      prTarget: "feature-branch",
      prNumber: undefined,
      commentId: 123,
      body: "Explicit message",
    });
  });

  await t.test(
    "parses -p and --pr flags unambiguously in parseReplyArgs",
    () => {
      const res1 = parseReplyArgs(["123", "--pr", "448", "-m", "Reply body"]);
      assert.deepStrictEqual(res1, {
        prNumber: 448,
        commentId: 123,
        body: "Reply body",
      });

      const res2 = parseReplyArgs([
        "50",
        "-p",
        "1000",
        "-m",
        "Small comment on large PR",
      ]);
      assert.deepStrictEqual(res2, {
        prNumber: 1000,
        commentId: 50,
        body: "Small comment on large PR",
      });

      const res3 = parseReplyArgs([
        "PRRT_abc",
        "--pr",
        "current",
        "-m",
        "Thread reply",
      ]);
      assert.deepStrictEqual(res3, {
        prNumber: undefined,
        commentId: "PRRT_abc",
        body: "Thread reply",
        pinCurrent: true,
      });

      // Only an explicit '-p current' pins the current PR; positional 'current' is the default
      assert.strictEqual(
        parseReplyArgs(["-p", "current", "123", "-m", "x"]).pinCurrent,
        true,
      );
      assert.strictEqual(
        parseReplyArgs(["current", "123", "x"]).pinCurrent,
        undefined,
      );
      assert.strictEqual(
        parseReplyArgs(["123", "-p", "42", "-m", "x"]).pinCurrent,
        undefined,
      );
    },
  );

  await t.test("returns empty object for fewer than 2 arguments", () => {
    assert.deepStrictEqual(parseReplyArgs([]), {});
    assert.deepStrictEqual(parseReplyArgs(["123"]), {});
  });
});

test("github-pr skill - parseResolveArgs unit tests", async (t) => {
  await t.test("sets pinCurrent only for an explicit '-p current'", () => {
    assert.strictEqual(
      parseResolveArgs(["-p", "current", "123"]).pinCurrent,
      true,
    );
    assert.strictEqual(
      parseResolveArgs(["--pr", "current", "PRRT_abc"]).pinCurrent,
      true,
    );
    assert.strictEqual(
      parseResolveArgs(["current", "123"]).pinCurrent,
      undefined,
    );
    assert.strictEqual(parseResolveArgs(["123"]).pinCurrent, undefined);
    assert.strictEqual(
      parseResolveArgs(["-p", "42", "123"]).pinCurrent,
      undefined,
    );
  });

  await t.test("rejects a non-positive PR number", () => {
    const zero = {
      error: "The PR number must be a positive integer.",
      unresolve: false,
    };
    assert.deepStrictEqual(parseResolveArgs(["-p", "0", "PRRT_x"]), zero);
    assert.deepStrictEqual(parseResolveArgs(["#0", "PRRT_x"]), zero);
    assert.deepStrictEqual(parseResolveArgs(["PRRT_x", "0"]), zero);
  });

  await t.test("returns empty object when args is empty", () => {
    assert.deepStrictEqual(parseResolveArgs([]), { unresolve: false });
    assert.deepStrictEqual(parseResolveArgs(undefined), { unresolve: false });
  });

  await t.test("parses single thread ID or numeric comment ID", () => {
    const res1 = parseResolveArgs(["PRRT_abc123"]);
    assert.deepStrictEqual(res1, {
      threadId: "PRRT_abc123",
      prNumber: undefined,
      prTarget: "current",
      unresolve: false,
    });

    const res2 = parseResolveArgs(["98765"]);
    assert.deepStrictEqual(res2, {
      threadId: "98765",
      prNumber: undefined,
      prTarget: "current",
      unresolve: false,
    });
  });

  await t.test("parses [thread_id, pr_number]", () => {
    const res = parseResolveArgs(["PRRT_abc123", "42"]);
    assert.deepStrictEqual(res, {
      threadId: "PRRT_abc123",
      prNumber: 42,
      prTarget: "42",
      unresolve: false,
    });
  });

  await t.test("parses [pr_number, thread_id] and [current, thread_id]", () => {
    const res1 = parseResolveArgs(["42", "PRRT_abc123"]);
    assert.deepStrictEqual(res1, {
      threadId: "PRRT_abc123",
      prNumber: 42,
      prTarget: "42",
      unresolve: false,
    });

    const res2 = parseResolveArgs(["current", "PRRT_abc123"]);
    assert.deepStrictEqual(res2, {
      threadId: "PRRT_abc123",
      prNumber: undefined,
      prTarget: "current",
      unresolve: false,
    });

    const res3 = parseResolveArgs(["42", "12345"]);
    assert.deepStrictEqual(res3, {
      threadId: 12345,
      prNumber: 42,
      prTarget: "42",
      unresolve: false,
    });

    const res4 = parseResolveArgs(["12345", "42"]);
    assert.deepStrictEqual(res4, {
      threadId: 12345,
      prNumber: 42,
      prTarget: "42",
      unresolve: false,
    });

    const res5 = parseResolveArgs(["#42", "12345"]);
    assert.deepStrictEqual(res5, {
      threadId: 12345,
      prNumber: 42,
      prTarget: "42",
      unresolve: false,
    });

    const res6 = parseResolveArgs(["12345", "#42"]);
    assert.deepStrictEqual(res6, {
      threadId: 12345,
      prNumber: 42,
      prTarget: "42",
      unresolve: false,
    });
  });

  await t.test("parses --unresolve flag", () => {
    const res1 = parseResolveArgs(["PRRT_abc123", "--unresolve"]);
    assert.deepStrictEqual(res1, {
      threadId: "PRRT_abc123",
      prNumber: undefined,
      prTarget: "current",
      unresolve: true,
    });

    const res2 = parseResolveArgs(["--unresolve", "42", "PRRT_abc123"]);
    assert.deepStrictEqual(res2, {
      threadId: "PRRT_abc123",
      prNumber: 42,
      prTarget: "42",
      unresolve: true,
    });
  });

  await t.test("parses PR URL in parseResolveArgs", () => {
    const res = parseResolveArgs([
      "https://github.com/owner/repo/pull/448",
      "9999",
    ]);
    assert.deepStrictEqual(res, {
      threadId: 9999,
      prNumber: 448,
      prTarget: "448",
      unresolve: false,
      prUrl: "https://github.com/owner/repo/pull/448",
    });
  });

  await t.test(
    "rejects mistyped flags so a typo never resolves the thread",
    () => {
      assert.deepStrictEqual(parseResolveArgs(["PRRT_x", "--unresolved"]), {
        error: "Unknown option: --unresolved",
        unresolve: false,
      });
      assert.deepStrictEqual(parseResolveArgs(["PRRT_x", "-u"]), {
        error: "Unknown option: -u",
        unresolve: false,
      });
    },
  );

  await t.test(
    "rejects -p without a value and extra positional arguments",
    () => {
      assert.deepStrictEqual(parseResolveArgs(["PRRT_x", "-p"]), {
        error: "Option '-p' requires a value.",
        unresolve: false,
      });
      assert.deepStrictEqual(parseResolveArgs(["42", "PRRT_x", "extra"]), {
        error: "Unexpected argument: extra",
        unresolve: false,
      });
      assert.deepStrictEqual(
        parseResolveArgs(["-p", "42", "PRRT_x", "extra", "--unresolve"]),
        {
          error: "Unexpected argument: extra",
          unresolve: true,
        },
      );
    },
  );

  await t.test(
    "parses -p and --pr flags unambiguously in parseResolveArgs",
    () => {
      const res1 = parseResolveArgs(["50", "--pr", "1000"]);
      assert.deepStrictEqual(res1, {
        threadId: "50",
        prNumber: 1000,
        prTarget: "1000",
        unresolve: false,
      });

      const res2 = parseResolveArgs(["PRRT_abc", "-p", "448", "--unresolve"]);
      assert.deepStrictEqual(res2, {
        threadId: "PRRT_abc",
        prNumber: 448,
        prTarget: "448",
        unresolve: true,
      });
    },
  );
});

test("github-pr skill - respondComment unit tests", async (t) => {
  await t.test("throws when body is empty or whitespace", async () => {
    await assert.rejects(async () => {
      await respondComment({
        octokit: {},
        owner: "testowner",
        repo: "testrepo",
        prNumber: 10,
        body: "",
      });
    }, /Comment body cannot be empty/);
  });

  await t.test(
    "creates general issue comment when commentId is general or 0",
    async () => {
      let captured = null;
      const mockOctokit = {
        rest: {
          issues: {
            createComment: async (params) => {
              captured = params;
              return { data: { id: 777 } };
            },
          },
        },
      };

      const resGeneral = await respondComment({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 42,
        commentId: "general",
        body: "General feedback note",
      });
      assert.strictEqual(resGeneral.type, "general_comment");
      assert.strictEqual(captured.issue_number, 42);
      assert.strictEqual(captured.body, "General feedback note");

      const resZero = await respondComment({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 42,
        commentId: 0,
        body: "Zero comment note",
      });
      assert.strictEqual(resZero.type, "general_comment");
      assert.strictEqual(captured.body, "Zero comment note");
    },
  );

  await t.test(
    "delegates to replyComment when commentId is numeric",
    async () => {
      let capturedReply = null;
      const mockOctokit = {
        rest: {
          pulls: {
            createReplyForReviewComment: async (params) => {
              capturedReply = params;
              return { data: { id: 888 } };
            },
          },
        },
      };

      const res = await respondComment({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        prNumber: 42,
        commentId: 301,
        body: "Review thread reply",
      });

      assert.strictEqual(res.type, "review_reply");
      assert.strictEqual(capturedReply.comment_id, 301);
      assert.strictEqual(capturedReply.pull_number, 42);
      assert.strictEqual(capturedReply.body, "Review thread reply");
    },
  );
});

test("github-pr skill - parseRespondArgs unit tests", async (t) => {
  await t.test("rejects a non-positive PR number", () => {
    const zero = { error: "The PR number must be a positive integer." };
    assert.deepStrictEqual(
      parseRespondArgs(["-p", "0", "general", "hi"]),
      zero,
    );
    assert.deepStrictEqual(parseRespondArgs(["#0", "general", "hi"]), zero);
    assert.strictEqual(
      parseRespondArgs(["#10", "general", "hi"]).prTarget,
      "#10",
    );
  });

  await t.test("sets pinCurrent only for an explicit '-p current'", () => {
    assert.strictEqual(
      parseRespondArgs(["-p", "current", "PRRT_abc", "Thanks"]).pinCurrent,
      true,
    );
    assert.strictEqual(
      parseRespondArgs(["--pr", "current", "-m", "Thanks"]).pinCurrent,
      true,
    );
    assert.strictEqual(
      parseRespondArgs(["current", "PRRT_abc", "Thanks"]).pinCurrent,
      undefined,
    );
    assert.strictEqual(
      parseRespondArgs(["PRRT_abc", "Thanks"]).pinCurrent,
      undefined,
    );
    assert.strictEqual(
      parseRespondArgs(["-p", "42", "general", "hi"]).pinCurrent,
      undefined,
    );
  });

  await t.test("returns empty object when args is empty", () => {
    assert.deepStrictEqual(parseRespondArgs([]), {});
    assert.deepStrictEqual(parseRespondArgs(), {});
  });

  await t.test("parses general comment on current PR", () => {
    const res = parseRespondArgs(["general", "Great", "job", "team"]);
    assert.deepStrictEqual(res, {
      prTarget: "current",
      commentId: "general",
      body: "Great job team",
    });
  });

  await t.test("parses [current, general, ...words]", () => {
    const res = parseRespondArgs(["current", "general", "Looks", "clean"]);
    assert.deepStrictEqual(res, {
      prTarget: "current",
      commentId: "general",
      body: "Looks clean",
    });
  });

  await t.test("parses [current, comment_id, ...words]", () => {
    const res = parseRespondArgs([
      "current",
      "999",
      "Resolved",
      "in",
      "commit",
    ]);
    assert.deepStrictEqual(res, {
      prTarget: "current",
      commentId: 999,
      body: "Resolved in commit",
    });
  });

  await t.test("parses [pr_number, comment_id, ...words]", () => {
    const res = parseRespondArgs(["448", "999", "Resolved", "in", "commit"]);
    assert.deepStrictEqual(res, {
      prTarget: "448",
      commentId: 999,
      body: "Resolved in commit",
    });
  });

  await t.test(
    "parses [comment_id, pr_number, ...words] with larger comment ID",
    () => {
      const res = parseRespondArgs(["999", "448", "Resolved", "in", "commit"]);
      assert.deepStrictEqual(res, {
        prTarget: "448",
        commentId: 999,
        body: "Resolved in commit",
      });
    },
  );

  await t.test("parses [pr_number, general, ...words]", () => {
    const res = parseRespondArgs(["448", "general", "PR", "level", "note"]);
    assert.deepStrictEqual(res, {
      prTarget: "448",
      commentId: "general",
      body: "PR level note",
    });
  });

  await t.test(
    "parses [pr_number, quoted body] and [#pr_number, ...words] with omitted commentId",
    () => {
      assert.deepStrictEqual(
        parseRespondArgs(["448", "Direct note without general"]),
        {
          prTarget: "448",
          commentId: "general",
          body: "Direct note without general",
        },
      );
      assert.deepStrictEqual(
        parseRespondArgs(["#448", "Direct", "note", "without", "general"]),
        {
          prTarget: "#448",
          commentId: "general",
          body: "Direct note without general",
        },
      );
    },
  );

  await t.test(
    "rejects a bare leading number followed by unquoted words as ambiguous",
    () => {
      const res = parseRespondArgs(["5", "files", "changed"]);
      assert.ok(res.error);
      assert.match(res.error, /^Ambiguous arguments: '5'/);
      assert.strictEqual(res.body, undefined);
    },
  );

  await t.test("rejects unknown options and -m / -p without a value", () => {
    assert.deepStrictEqual(parseRespondArgs(["--dry-run", "text"]), {
      error:
        "Unknown option: --dry-run. Use -m for a body that starts with '-'.",
    });
    assert.deepStrictEqual(parseRespondArgs(["general", "-m"]), {
      error: "Option '-m' requires a value.",
    });
    assert.deepStrictEqual(parseRespondArgs(["-p"]), {
      error: "Option '-p' requires a value.",
    });
  });

  await t.test("parses -p / --pr with an optional comment ID", () => {
    assert.deepStrictEqual(parseRespondArgs(["-p", "5", "files", "changed"]), {
      prTarget: "5",
      commentId: "general",
      body: "files changed",
    });
    assert.deepStrictEqual(
      parseRespondArgs(["--pr", "448", "999", "-m", "Addressed"]),
      {
        prTarget: "448",
        commentId: 999,
        body: "Addressed",
      },
    );
    assert.deepStrictEqual(
      parseRespondArgs(["-p", "feat-x", "general", "Overall", "LGTM"]),
      {
        prTarget: "feat-x",
        commentId: "general",
        body: "Overall LGTM",
      },
    );
  });

  await t.test("parses bare words targeting current PR", () => {
    const res = parseRespondArgs(["Direct", "comment", "on", "current", "PR"]);
    assert.deepStrictEqual(res, {
      prTarget: "current",
      commentId: "general",
      body: "Direct comment on current PR",
    });
  });

  await t.test("parses [branch_name, comment_id, ...words]", () => {
    const res = parseRespondArgs(["feat-x", "123", "Fixed", "here"]);
    assert.deepStrictEqual(res, {
      prTarget: "feat-x",
      commentId: 123,
      body: "Fixed here",
    });
  });

  await t.test("parses GraphQL thread ID in parseRespondArgs", () => {
    const res1 = parseRespondArgs(["PRRT_kwDOAbc123", "Fixed", "here"]);
    assert.deepStrictEqual(res1, {
      prTarget: "current",
      commentId: "PRRT_kwDOAbc123",
      body: "Fixed here",
    });

    const res2 = parseRespondArgs(["448", "PRRT_kwDOAbc123", "Fixed", "here"]);
    assert.deepStrictEqual(res2, {
      prTarget: "448",
      commentId: "PRRT_kwDOAbc123",
      body: "Fixed here",
    });
  });

  await t.test(
    "parses # prefixed PR number and comment ID in parseRespondArgs",
    () => {
      const res = parseRespondArgs([
        "#448",
        "#999",
        "Resolved",
        "in",
        "commit",
      ]);
      assert.deepStrictEqual(res, {
        prTarget: "#448",
        commentId: 999,
        body: "Resolved in commit",
      });
    },
  );

  await t.test("parses -m and --body flags in parseRespondArgs", () => {
    const res1 = parseRespondArgs(["general", "-m", "Overall LGTM"]);
    assert.deepStrictEqual(res1, {
      prTarget: "current",
      commentId: "general",
      body: "Overall LGTM",
    });

    const res2 = parseRespondArgs([
      "448",
      "999",
      "--body",
      "Addressed in commit",
    ]);
    assert.deepStrictEqual(res2, {
      prTarget: "448",
      commentId: 999,
      body: "Addressed in commit",
    });

    const res3 = parseRespondArgs(["-m", "Quick comment"]);
    assert.deepStrictEqual(res3, {
      prTarget: "current",
      commentId: "general",
      body: "Quick comment",
    });
  });

  await t.test("parses PR URL in parseRespondArgs", () => {
    const res = parseRespondArgs([
      "https://github.com/owner/repo/pull/448",
      "general",
      "URL comment",
    ]);
    // The URL is kept as the target so findPR can check that it belongs to the target repository
    assert.deepStrictEqual(res, {
      prTarget: "https://github.com/owner/repo/pull/448",
      commentId: "general",
      body: "URL comment",
    });
  });
});

test("github-pr skill - parseUpdateArgs unit tests", async (t) => {
  await t.test("returns empty object when args is empty", () => {
    assert.deepStrictEqual(parseUpdateArgs([]), {});
    assert.deepStrictEqual(parseUpdateArgs(), {});
  });

  await t.test("parses single title argument for current PR", () => {
    const res = parseUpdateArgs(["fix: typo in provider"]);
    assert.deepStrictEqual(res, {
      prTarget: "current",
      title: "fix: typo in provider",
      body: undefined,
    });
  });

  await t.test("parses [title, body] targeting current PR", () => {
    const res = parseUpdateArgs([
      "fix: typo in provider",
      "Detailed description body",
    ]);
    assert.deepStrictEqual(res, {
      prTarget: "current",
      title: "fix: typo in provider",
      body: "Detailed description body",
    });
  });

  await t.test("parses [current, title]", () => {
    const res = parseUpdateArgs(["current", "fix: updated title"]);
    assert.deepStrictEqual(res, {
      prTarget: "current",
      title: "fix: updated title",
      body: undefined,
    });
  });

  await t.test("parses [pr_number, title]", () => {
    const res = parseUpdateArgs(["448", "fix: updated title"]);
    assert.deepStrictEqual(res, {
      prTarget: "448",
      title: "fix: updated title",
      body: undefined,
    });
  });

  await t.test("parses # prefixed [pr_number, title]", () => {
    const res = parseUpdateArgs(["#448", "fix: updated title"]);
    assert.deepStrictEqual(res, {
      prTarget: "#448",
      title: "fix: updated title",
      body: undefined,
    });
  });

  await t.test("parses [pr_number, title, body]", () => {
    const res = parseUpdateArgs(["448", "fix: title", "Line 1", "Line 2"]);
    assert.deepStrictEqual(res, {
      prTarget: "448",
      title: "fix: title",
      body: "Line 1 Line 2",
    });
  });

  await t.test("parses [branch, title, body]", () => {
    const res = parseUpdateArgs([
      "my-branch",
      "fix: title",
      "Description body",
    ]);
    assert.deepStrictEqual(res, {
      prTarget: "my-branch",
      title: "fix: title",
      body: "Description body",
    });
  });

  await t.test("parses --title and --body flags in parseUpdateArgs", () => {
    const res1 = parseUpdateArgs([
      "--title",
      "New title",
      "--body",
      "New description",
    ]);
    assert.deepStrictEqual(res1, {
      prTarget: "current",
      title: "New title",
      body: "New description",
    });

    const res2 = parseUpdateArgs(["448", "-t", "Updated title"]);
    assert.deepStrictEqual(res2, {
      prTarget: "448",
      title: "Updated title",
      body: undefined,
    });

    const res3 = parseUpdateArgs(["-b=Updated body only", "current"]);
    assert.deepStrictEqual(res3, {
      prTarget: "current",
      title: undefined,
      body: "Updated body only",
    });

    const res4 = parseUpdateArgs(["--body-file", "path/to/desc.md", "448"]);
    assert.deepStrictEqual(res4, {
      prTarget: "448",
      title: undefined,
      body: undefined,
      bodyFile: "path/to/desc.md",
    });

    const res5 = parseUpdateArgs(["-F=path/to/desc.md", "current"]);
    assert.deepStrictEqual(res5, {
      prTarget: "current",
      title: undefined,
      body: undefined,
      bodyFile: "path/to/desc.md",
    });
  });

  await t.test(
    "parses --state / -s flags and PR URLs in parseUpdateArgs",
    () => {
      const res1 = parseUpdateArgs(["--state", "closed"]);
      assert.deepStrictEqual(res1, {
        prTarget: "current",
        title: undefined,
        body: undefined,
        state: "closed",
      });

      const res2 = parseUpdateArgs([
        "https://github.com/owner/repo/pull/448",
        "-s=open",
        "-t",
        "Reopened PR",
      ]);
      assert.deepStrictEqual(res2, {
        prTarget: "https://github.com/owner/repo/pull/448",
        title: "Reopened PR",
        body: undefined,
        state: "open",
      });
    },
  );

  await t.test("printHelp documents -F and --body-file options", () => {
    let captured = "";
    const origLog = console.log;
    try {
      console.log = (msg) => {
        captured += msg + "\n";
      };
      printUpdateHelp();
      assert.ok(captured.includes("-F, --body-file <path>"));
      assert.ok(captured.includes("--body-file path"));
    } finally {
      console.log = origLog;
    }
  });

  await t.test(
    "parseUpdateArgs returns error when option requires value but is at end of args",
    () => {
      const res1 = parseUpdateArgs(["99", "-t", "Title", "--body-file"]);
      assert.deepStrictEqual(res1, {
        error: "Option '--body-file' requires a value.",
      });

      const res2 = parseUpdateArgs(["-t"]);
      assert.deepStrictEqual(res2, { error: "Option '-t' requires a value." });

      const res3 = parseUpdateArgs(["-b"]);
      assert.deepStrictEqual(res3, { error: "Option '-b' requires a value." });

      const res4 = parseUpdateArgs(["-s"]);
      assert.deepStrictEqual(res4, { error: "Option '-s' requires a value." });
    },
  );

  await t.test(
    "parseUpdateArgs returns error when option requires value but is empty with =",
    () => {
      const res1 = parseUpdateArgs(["99", "-t", "Title", "--body-file="]);
      assert.deepStrictEqual(res1, {
        error: "Option '--body-file' requires a value.",
      });

      const res2 = parseUpdateArgs(["-F="]);
      assert.deepStrictEqual(res2, { error: "Option '-F' requires a value." });

      const res3 = parseUpdateArgs(["--title="]);
      assert.deepStrictEqual(res3, {
        error: "Option '--title' requires a value.",
      });

      const res4 = parseUpdateArgs(["-b="]);
      assert.deepStrictEqual(res4, { error: "Option '-b' requires a value." });

      const res5 = parseUpdateArgs(["--state="]);
      assert.deepStrictEqual(res5, {
        error: "Option '--state' requires a value.",
      });
    },
  );
});

test("github-pr skill - parseCreateArgs unit tests", async (t) => {
  await t.test("returns empty object when args is empty or undefined", () => {
    assert.deepStrictEqual(parseCreateArgs([]), {});
    assert.deepStrictEqual(parseCreateArgs(null), {});
  });

  await t.test("parses positional title and body arguments", () => {
    const res1 = parseCreateArgs([
      "feat: new feature",
      "Detailed PR description",
    ]);
    assert.deepStrictEqual(res1, {
      title: "feat: new feature",
      body: "Detailed PR description",
      draft: false,
      json: false,
    });

    const res2 = parseCreateArgs(["fix: bug fix"]);
    assert.deepStrictEqual(res2, {
      title: "fix: bug fix",
      draft: false,
      json: false,
    });
  });

  await t.test(
    "parses flags for title, body, head, base, draft, repo, and json",
    () => {
      const res1 = parseCreateArgs([
        "-t",
        "feat: flag title",
        "-b",
        "Flag body",
        "--head",
        "feature-branch",
        "--base",
        "main",
        "-d",
        "-r",
        "rancher/repo",
        "--json",
      ]);
      assert.deepStrictEqual(res1, {
        title: "feat: flag title",
        body: "Flag body",
        head: "feature-branch",
        base: "main",
        repo: "rancher/repo",
        draft: true,
        json: true,
      });

      const res2 = parseCreateArgs([
        "--title=Equals title",
        "--message=Equals message",
        "--head=branch-a",
        "--base=dev",
        "--draft",
        "--repo=owner/repo",
      ]);
      assert.deepStrictEqual(res2, {
        title: "Equals title",
        body: "Equals message",
        head: "branch-a",
        base: "dev",
        repo: "owner/repo",
        draft: true,
        json: false,
      });
    },
  );

  await t.test(
    "returns an error when a value option is missing its value",
    () => {
      assert.deepStrictEqual(parseCreateArgs(["-t"]), {
        error: "Option '-t' requires a value.",
      });
      assert.deepStrictEqual(parseCreateArgs(["--body"]), {
        error: "Option '--body' requires a value.",
      });
      assert.deepStrictEqual(parseCreateArgs(["--head="]), {
        error: "Option '--head' requires a value.",
      });
      assert.deepStrictEqual(parseCreateArgs(["--title="]), {
        error: "Option '--title' requires a value.",
      });
    },
  );

  await t.test(
    "rejects option-like values for title, repo, head, and base",
    () => {
      assert.deepStrictEqual(parseCreateArgs(["--repo", "--draft"]), {
        error: "Option '--repo' requires a value.",
      });
      assert.deepStrictEqual(parseCreateArgs(["-r", "-d"]), {
        error: "Option '-r' requires a value.",
      });
      assert.deepStrictEqual(parseCreateArgs(["--head", "--json"]), {
        error: "Option '--head' requires a value.",
      });
      assert.deepStrictEqual(parseCreateArgs(["--base=-x"]), {
        error: "Option '--base' requires a value.",
      });
      assert.deepStrictEqual(parseCreateArgs(["-t", "--draft"]), {
        error: "Option '-t' requires a value.",
      });
    },
  );

  await t.test("accepts dash-prefixed and explicitly empty body values", () => {
    assert.deepStrictEqual(
      parseCreateArgs(["-t", "docs: list", "-b", "- item one"]),
      {
        title: "docs: list",
        body: "- item one",
        draft: false,
        json: false,
      },
    );
    assert.deepStrictEqual(parseCreateArgs(["-t", "docs: empty", "-b", ""]), {
      title: "docs: empty",
      body: "",
      draft: false,
      json: false,
    });
    assert.deepStrictEqual(parseCreateArgs(["-t", "docs: empty", "--body="]), {
      title: "docs: empty",
      body: "",
      draft: false,
      json: false,
    });
    assert.deepStrictEqual(
      parseCreateArgs(["-t", "docs: rule", "-b", "---\nfooter"]),
      {
        title: "docs: rule",
        body: "---\nfooter",
        draft: false,
        json: false,
      },
    );
  });

  await t.test("rejects option-like body values", () => {
    assert.deepStrictEqual(parseCreateArgs(["-t", "x", "--body", "--draft"]), {
      error: "Option '--body' requires a value.",
    });
    assert.deepStrictEqual(parseCreateArgs(["-t", "x", "--body=--draft"]), {
      error: "Option '--body' requires a value.",
    });
    assert.deepStrictEqual(parseCreateArgs(["-t", "x", "-m", "-d"]), {
      error: "Option '-m' requires a value.",
    });
  });

  await t.test("rejects unknown option-like tokens", () => {
    assert.deepStrictEqual(parseCreateArgs(["-t", "x", "--force"]), {
      error: "Unknown option '--force'.",
    });
    assert.deepStrictEqual(parseCreateArgs(["-t", "x", "-5"]), {
      error: "Unknown option '-5'.",
    });
  });
});

test("github-pr skill - createPR unit tests", async (t) => {
  await t.test("throws when title is empty or missing", async () => {
    await assert.rejects(
      async () => {
        await createPR({
          octokit: {},
          owner: "rancher",
          repo: "terraform-provider-file",
          title: "",
        });
      },
      { message: "PR title is required." },
    );
  });

  await t.test("throws when head branch cannot be resolved", async () => {
    t.mock.method(sys, "execFileAsync", async () => ({ stdout: "" }));
    await assert.rejects(
      async () => {
        await createPR({
          octokit: {},
          owner: "rancher",
          repo: "terraform-provider-file",
          title: "feat: sample title",
          head: "",
        });
      },
      { message: /Unable to determine head branch/ },
    );
  });

  await t.test(
    "creates pull request successfully with base and draft",
    async () => {
      let capturedPayload = null;
      const mockOctokit = {
        rest: {
          pulls: {
            create: async (payload) => {
              capturedPayload = payload;
              return {
                data: {
                  number: 456,
                  title: payload.title,
                  html_url:
                    "https://github.com/rancher/terraform-provider-file/pull/456",
                  draft: payload.draft,
                  base: { ref: payload.base },
                  head: { ref: payload.head },
                },
              };
            },
          },
        },
      };

      const res = await createPR({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        title: "feat: add git push skill",
        body: "Detailed description here",
        head: "add-commit-push-skills",
        headOwner: "rancher",
        base: "main",
        draft: true,
      });

      assert.strictEqual(res.number, 456);
      assert.strictEqual(res.title, "feat: add git push skill");
      assert.deepStrictEqual(capturedPayload, {
        owner: "rancher",
        repo: "terraform-provider-file",
        title: "feat: add git push skill",
        body: "Detailed description here",
        head: "add-commit-push-skills",
        base: "main",
        draft: true,
      });
    },
  );

  await t.test(
    "formats head as headOwner:branch for cross-repository fork PRs",
    async () => {
      let capturedPayload = null;
      const mockOctokit = {
        rest: {
          pulls: {
            create: async (payload) => {
              capturedPayload = payload;
              return { data: { number: 457 } };
            },
          },
        },
      };

      await createPR({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        title: "fix: cross-repo fork pr",
        head: "my-feature",
        headOwner: "matttrach",
      });

      assert.strictEqual(capturedPayload.head, "matttrach:my-feature");
      assert.strictEqual(capturedPayload.base, "main");
      assert.strictEqual(capturedPayload.draft, false);
    },
  );

  await t.test("preserves head when already scoped with a colon", async () => {
    let capturedPayload = null;
    const mockOctokit = {
      rest: {
        pulls: {
          create: async (payload) => {
            capturedPayload = payload;
            return { data: { number: 458 } };
          },
        },
      },
    };

    await createPR({
      octokit: mockOctokit,
      owner: "rancher",
      repo: "terraform-provider-file",
      title: "fix: already scoped head",
      head: "other-fork:my-feature",
      headOwner: "matttrach",
    });

    assert.strictEqual(capturedPayload.head, "other-fork:my-feature");
  });
});

test("github-pr skill - remediate_pr unit tests", async (t) => {
  await t.test(
    "isWindowsComment identifies Windows-specific suggestions and excludes POSIX comments",
    () => {
      assert.strictEqual(
        isWindowsComment("Use PowerShell for execution"),
        true,
      );
      assert.strictEqual(isWindowsComment("Check cmd.exe compatibility"), true);
      assert.strictEqual(
        isWindowsComment("This might fail on Windows systems"),
        true,
      );
      assert.strictEqual(
        isWindowsComment("Support win32 path separators"),
        true,
      );
      assert.strictEqual(isWindowsComment("Run script.bat or setup.cmd"), true);
      assert.strictEqual(
        isWindowsComment("Handle backslash separator in path"),
        true,
      );
      assert.strictEqual(
        isWindowsComment("Check drive letter C:\\project"),
        true,
      );

      assert.strictEqual(
        isWindowsComment("Refactor async handler to return a promise"),
        false,
      );
      assert.strictEqual(
        isWindowsComment("Fix subject line length limit"),
        false,
      );
      assert.strictEqual(isWindowsComment(""), false);
      assert.strictEqual(isWindowsComment(null), false);
    },
  );

  await t.test("normalizeThreads formats raw review threads cleanly", () => {
    const raw = [
      {
        id: "PRRT_123",
        isResolved: false,
        comments: {
          nodes: [
            {
              databaseId: 999,
              path: "tools/validator.js",
              line: 42,
              author: { login: "copilot" },
              body: "Fix logic error",
            },
          ],
        },
      },
    ];

    const normalized = normalizeThreads(raw);
    assert.strictEqual(normalized.length, 1);
    assert.deepStrictEqual(normalized[0], {
      threadId: "PRRT_123",
      isResolved: false,
      path: "tools/validator.js",
      line: 42,
      author: "copilot",
      body: "Fix logic error",
      comments: [
        {
          id: 999,
          author: "copilot",
          body: "Fix logic error",
          path: "tools/validator.js",
          line: 42,
        },
      ],
    });
  });

  await t.test(
    "filterActionable separates resolved and Windows comments from actionable items",
    () => {
      const threads = [
        {
          threadId: "T1",
          isResolved: true,
          body: "Already done",
          comments: [],
        },
        {
          threadId: "T2",
          isResolved: false,
          body: "Add Windows powershell support",
          comments: [],
        },
        {
          threadId: "T3",
          isResolved: false,
          body: "Validate commit subject line length",
          comments: [],
        },
      ];

      const { actionable, ignored } = filterActionable(threads);
      assert.strictEqual(actionable.length, 1);
      assert.strictEqual(actionable[0].threadId, "T3");
      assert.strictEqual(ignored.length, 2);
      assert.strictEqual(ignored[0].threadId, "T1");
      assert.strictEqual(ignored[1].threadId, "T2");
    },
  );

  await t.test("chunkCycles partitions items into 2-item cycles", () => {
    const items = ["A", "B", "C", "D", "E"];
    const cycles = chunkCycles(items, 2);
    assert.deepStrictEqual(cycles, [["A", "B"], ["C", "D"], ["E"]]);
    assert.deepStrictEqual(chunkCycles([], 2), []);
  });

  await t.test("parseRemediateArgs handles defaults and CLI flags", () => {
    assert.deepStrictEqual(parseRemediateArgs([]), { prTarget: "current" });
    assert.deepStrictEqual(parseRemediateArgs(["458", "--json"]), {
      prTarget: "458",
      json: true,
    });
    assert.deepStrictEqual(
      parseRemediateArgs(["--close", "PRRT_123", "-m", "Fixed issue"]),
      {
        prTarget: "current",
        close: "PRRT_123",
        message: "Fixed issue",
      },
    );
  });

  await t.test(
    "parseRemediateArgs returns an error for missing or option-like values",
    () => {
      assert.deepStrictEqual(parseRemediateArgs(["--close"]), {
        error: "Option '--close' requires a thread ID value.",
      });
      assert.deepStrictEqual(parseRemediateArgs(["-c", "--json"]), {
        error: "Option '-c' requires a thread ID value.",
      });
      assert.deepStrictEqual(parseRemediateArgs(["--close="]), {
        error: "Option '--close' requires a thread ID value.",
      });
      assert.deepStrictEqual(parseRemediateArgs(["-c=-m"]), {
        error: "Option '-c' requires a thread ID value.",
      });
      assert.deepStrictEqual(parseRemediateArgs(["--close", "PRRT_1", "-m"]), {
        error: "Option '-m' requires a value.",
      });
      assert.deepStrictEqual(parseRemediateArgs(["--message="]), {
        error: "Option '--message' requires a value.",
      });
    },
  );

  await t.test(
    "parseRemediateArgs accepts dash-prefixed message values",
    () => {
      assert.deepStrictEqual(
        parseRemediateArgs(["-c", "PRRT_1", "-m", "- fixed in abc123"]),
        {
          prTarget: "current",
          close: "PRRT_1",
          message: "- fixed in abc123",
        },
      );
    },
  );

  await t.test("parseRemediateArgs rejects option-like message values", () => {
    assert.deepStrictEqual(
      parseRemediateArgs(["--close", "PRRT_1", "--message", "--json"]),
      {
        error: "Option '--message' requires a value.",
      },
    );
    assert.deepStrictEqual(parseRemediateArgs(["-c", "PRRT_1", "-m=--json"]), {
      error: "Option '-m' requires a value.",
    });
  });

  await t.test("parseRemediateArgs rejects unknown option-like tokens", () => {
    assert.deepStrictEqual(parseRemediateArgs(["-5"]), {
      error: "Unknown option '-5'.",
    });
    assert.deepStrictEqual(parseRemediateArgs(["458", "--force"]), {
      error: "Unknown option '--force'.",
    });
  });

  await t.test(
    "parseRemediateArgs rejects empty or blank separated values",
    () => {
      assert.deepStrictEqual(parseRemediateArgs(["--close", "", "-m", "x"]), {
        error: "Option '--close' requires a thread ID value.",
      });
      assert.deepStrictEqual(
        parseRemediateArgs(["-c", "PRRT_1", "--message", ""]),
        {
          error: "Option '--message' requires a value.",
        },
      );
      assert.deepStrictEqual(
        parseRemediateArgs(["-c", "PRRT_1", "-m", "   "]),
        {
          error: "Option '-m' requires a value.",
        },
      );
      assert.deepStrictEqual(parseRemediateArgs(["-c=  ", "-m", "x"]), {
        error: "Option '-c' requires a thread ID value.",
      });
    },
  );

  await t.test(
    "parseRemediateArgs requires --close and --message together",
    () => {
      assert.deepStrictEqual(parseRemediateArgs(["--close", "PRRT_1"]), {
        error:
          "Option --close requires -m/--message to specify the resolution explanation.",
      });
      assert.deepStrictEqual(parseRemediateArgs(["458", "-m", "Fixed"]), {
        error: "Option -m/--message is only valid together with --close.",
      });
    },
  );

  await t.test("parseRemediateArgs rejects extra positional arguments", () => {
    assert.deepStrictEqual(parseRemediateArgs(["458", "123abc"]), {
      error:
        "Unexpected extra argument '123abc'. Only one PR target is allowed.",
    });
    assert.deepStrictEqual(parseRemediateArgs(["458", "--json", "459"]), {
      error: "Unexpected extra argument '459'. Only one PR target is allowed.",
    });
  });

  await t.test(
    "closeThread throws when threadId or message is missing",
    async () => {
      await assert.rejects(
        async () => closeThread({ threadId: "", message: "test" }),
        /Thread ID is required/,
      );
      await assert.rejects(
        async () => closeThread({ threadId: "T1", message: "   " }),
        /Reply message is required/,
      );
    },
  );
});

test("github-pr skill - hide_copilot_review unit tests", async (t) => {
  await t.test(
    "isCopilotReview correctly identifies Copilot review summaries",
    () => {
      const validCopilotReview = {
        author: { login: "copilot-pull-request-reviewer" },
        body: "<!-- ccr-overview-v2 -->\n### 🟡 Changes recommended\nSummary...",
      };
      assert.strictEqual(isCopilotReview(validCopilotReview), true);

      const humanReview = {
        author: { login: "matttrach" },
        body: "<!-- ccr-overview-v2 --> Changes recommended",
      };
      assert.strictEqual(isCopilotReview(humanReview), false);

      const normalBotComment = {
        author: { login: "copilot-pull-request-reviewer" },
        body: "Regular line comment without review overview markers",
      };
      assert.strictEqual(isCopilotReview(normalBotComment), false);

      assert.strictEqual(isCopilotReview(null), false);
      assert.strictEqual(isCopilotReview({}), false);
    },
  );

  await t.test(
    "parseHideArgs handles defaults, dry-run, json, and target flags",
    () => {
      assert.deepStrictEqual(parseHideArgs([]), {
        prTarget: "current",
        dryRun: false,
        json: false,
      });

      assert.deepStrictEqual(parseHideArgs(["458", "--dry-run", "--json"]), {
        prTarget: "458",
        dryRun: true,
        json: true,
      });

      assert.deepStrictEqual(parseHideArgs(["-n", "-h"]), {
        prTarget: "current",
        dryRun: true,
        json: false,
        help: true,
      });
    },
  );

  await t.test("parseHideArgs rejects unknown option-like tokens", () => {
    assert.deepStrictEqual(parseHideArgs(["-5"]), {
      error: "Unknown option '-5'.",
    });
    assert.deepStrictEqual(parseHideArgs(["458", "--force"]), {
      error: "Unknown option '--force'.",
    });
  });

  await t.test("parseHideArgs rejects extra positional arguments", () => {
    assert.deepStrictEqual(parseHideArgs(["458", "123abc"]), {
      error:
        "Unexpected extra argument '123abc'. Only one PR target is allowed.",
    });
    assert.deepStrictEqual(parseHideArgs(["current", "458"]), {
      error: "Unexpected extra argument '458'. Only one PR target is allowed.",
    });
  });

  await t.test("minimizeComment throws when subjectId is missing", async () => {
    await assert.rejects(
      async () => minimizeComment({ octokit: {}, subjectId: "" }),
      /subjectId is required/,
    );
  });

  await t.test(
    "minimizeComment invokes GraphQL mutation with classifier",
    async () => {
      let capturedQuery = null;
      let capturedVariables = null;
      const mockOctokit = {
        graphql: async (query, vars) => {
          capturedQuery = query;
          capturedVariables = vars;
          return {
            minimizeComment: {
              minimizedComment: {
                isMinimized: true,
                minimizedReason: "resolved",
              },
            },
          };
        },
      };

      const res = await minimizeComment({
        octokit: mockOctokit,
        subjectId: "PRR_123",
        classifier: "RESOLVED",
      });

      assert.strictEqual(res.isMinimized, true);
      assert.strictEqual(res.minimizedReason, "resolved");
      assert.ok(capturedQuery.includes("minimizeComment"));
      assert.deepStrictEqual(capturedVariables, {
        input: {
          subjectId: "PRR_123",
          classifier: "RESOLVED",
        },
      });
    },
  );

  await t.test(
    "hideResolvedCopilotReviews minimizes reviews when associated threads are resolved",
    async () => {
      const minimizedIds = [];
      const mockOctokit = {
        graphql: async (query, vars) => {
          if (query.includes("MinimizeComment")) {
            minimizedIds.push(vars.input.subjectId);
            return {
              minimizeComment: {
                minimizedComment: {
                  isMinimized: true,
                  minimizedReason: "resolved",
                },
              },
            };
          }
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      id: "PRRT_1",
                      isResolved: true,
                      comments: { nodes: [{ databaseId: 101 }] },
                    },
                    {
                      id: "PRRT_2",
                      isResolved: true,
                      comments: { nodes: [{ databaseId: 102 }] },
                    },
                  ],
                },
                reviews: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      id: "PRR_COPILOT_RESOLVED",
                      databaseId: 501,
                      author: { login: "copilot-pull-request-reviewer" },
                      body: "<!-- ccr-overview-v2 -->\n### 🟡 Changes recommended",
                      isMinimized: false,
                      comments: {
                        nodes: [{ databaseId: 101 }, { databaseId: 102 }],
                      },
                    },
                    {
                      id: "PRR_COPILOT_ALREADY_MINIMIZED",
                      databaseId: 502,
                      author: { login: "copilot-pull-request-reviewer" },
                      body: "<!-- ccr-overview-v2 -->\n### 🟡 Changes recommended",
                      isMinimized: true,
                      comments: { nodes: [{ databaseId: 101 }] },
                    },
                  ],
                },
              },
            },
          };
        },
      };

      const res = await hideResolvedCopilotReviews({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        prNumber: 458,
      });

      assert.strictEqual(res.hiddenCount, 1);
      assert.strictEqual(res.hiddenReviews[0].id, "PRR_COPILOT_RESOLVED");
      assert.deepStrictEqual(minimizedIds, ["PRR_COPILOT_RESOLVED"]);
    },
  );

  await t.test(
    "hideResolvedCopilotReviews skips minimization when associated threads are unresolved",
    async () => {
      const minimizedIds = [];
      const mockOctokit = {
        graphql: async (query, vars) => {
          if (query.includes("MinimizeComment")) {
            minimizedIds.push(vars.input.subjectId);
            return {};
          }
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      id: "PRRT_1",
                      isResolved: false,
                      comments: { nodes: [{ databaseId: 101 }] },
                    },
                  ],
                },
                reviews: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      id: "PRR_COPILOT_UNRESOLVED",
                      databaseId: 503,
                      author: { login: "copilot-pull-request-reviewer" },
                      body: "<!-- ccr-overview-v2 -->\n### 🟡 Changes recommended",
                      isMinimized: false,
                      comments: { nodes: [{ databaseId: 101 }] },
                    },
                  ],
                },
              },
            },
          };
        },
      };

      const res = await hideResolvedCopilotReviews({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        prNumber: 458,
      });

      assert.strictEqual(res.hiddenCount, 0);
      assert.strictEqual(res.skippedReviews.length, 1);
      assert.strictEqual(minimizedIds.length, 0);
    },
  );
});

test("github-pr skill - isOptionLike unit tests", () => {
  for (const flag of ["-d", "--draft", "--json", "-m=x", "--body=--draft"]) {
    assert.strictEqual(
      isOptionLike(flag),
      true,
      `expected ${flag} to be option-like`,
    );
  }
  for (const value of [
    "",
    "- item",
    "---",
    "-",
    "-5",
    "text",
    undefined,
    null,
  ]) {
    assert.strictEqual(
      isOptionLike(value),
      false,
      `expected ${String(value)} not to be option-like`,
    );
  }
});

test("github-pr skill - parsePrTarget unit tests", async (t) => {
  await t.test("returns null for the current PR", () => {
    assert.strictEqual(parsePrTarget(undefined), null);
    assert.strictEqual(parsePrTarget(null), null);
    assert.strictEqual(parsePrTarget(""), null);
    assert.strictEqual(parsePrTarget("current"), null);
    assert.strictEqual(parsePrTarget("  current  "), null);
  });

  await t.test("returns the number for valid PR targets", () => {
    assert.strictEqual(parsePrTarget("458"), 458);
    assert.strictEqual(parsePrTarget("#458"), 458);
    assert.strictEqual(parsePrTarget(" 458 "), 458);
    assert.strictEqual(parsePrTarget(458), 458);
  });

  await t.test("throws for malformed PR targets", () => {
    for (const bad of [
      "123abc",
      "abc",
      "0",
      "007",
      "-5",
      "1.5",
      "#",
      "99999999999999999999",
      0,
      -1,
      1.5,
      NaN,
    ]) {
      assert.throws(
        () => parsePrTarget(bad),
        /Invalid PR target/,
        `expected ${String(bad)} to be rejected`,
      );
    }
  });

  await t.test(
    "hideResolvedCopilotReviews rejects malformed or missing PR numbers before calling the API",
    async () => {
      const octokit = {
        graphql: async () => {
          throw new Error("graphql should not be called");
        },
      };
      await assert.rejects(
        () =>
          hideResolvedCopilotReviews({
            octokit,
            owner: "o",
            repo: "r",
            prNumber: "12abc",
          }),
        /Invalid PR target/,
      );
      await assert.rejects(
        () =>
          hideResolvedCopilotReviews({
            octokit,
            owner: "o",
            repo: "r",
            prNumber: "current",
          }),
        /A PR number is required/,
      );
    },
  );
});

test("github-pr skill - audit fixes (strict parsing, URL repo checks, GraphQL fallback)", async (t) => {
  await t.test(
    "parsePrUrl and isPrUrl accept only anchored GitHub PR URLs",
    () => {
      assert.deepStrictEqual(
        parsePrUrl("https://github.com/Owner/Repo/pull/42"),
        {
          owner: "Owner",
          repo: "Repo",
          number: 42,
        },
      );
      assert.deepStrictEqual(
        parsePrUrl("https://github.com/o/r/pull/42/files#diff-1"),
        {
          owner: "o",
          repo: "r",
          number: 42,
        },
      );
      for (const bad of [
        "notes/pull/5",
        "https://example.com/o/r/pull/5",
        "https://github.com/o/r/issues/5",
        42,
        null,
      ]) {
        assert.strictEqual(
          parsePrUrl(bad),
          null,
          `expected ${String(bad)} to be rejected`,
        );
        assert.strictEqual(isPrUrl(bad), false);
      }
    },
  );

  await t.test(
    "assertPrUrlRepo returns the number for the target repo and throws for another repo",
    () => {
      assert.strictEqual(
        assertPrUrlRepo(
          "https://github.com/Rancher/TPF/pull/7",
          "rancher",
          "tpf",
        ),
        7,
      );
      assert.throws(
        () =>
          assertPrUrlRepo(
            "https://github.com/other/x/pull/5",
            "rancher",
            "tpf",
          ),
        /points at other\/x, but the target repository is rancher\/tpf/,
      );
      assert.throws(
        () => assertPrUrlRepo("nope", "rancher", "tpf"),
        /Invalid PR URL/,
      );
    },
  );

  await t.test(
    "findPR rejects a PR URL from another repository without calling the API",
    async () => {
      const octokit = {
        rest: {
          pulls: {
            get: async () => {
              throw new Error("pulls.get should not be called");
            },
          },
        },
      };
      await assert.rejects(
        () =>
          findPR({
            octokit,
            owner: "rancher",
            repo: "tpf",
            target: "https://github.com/other/x/pull/5",
          }),
        /points at other\/x/,
      );
    },
  );

  await t.test(
    "findPR accepts a PR URL for the target repository",
    async () => {
      let requested;
      const octokit = {
        rest: {
          pulls: {
            get: async (params) => {
              requested = params;
              return { data: { number: params.pull_number } };
            },
          },
        },
      };
      const pr = await findPR({
        octokit,
        owner: "rancher",
        repo: "tpf",
        target: "https://github.com/rancher/tpf/pull/9",
      });
      assert.strictEqual(pr.number, 9);
      assert.strictEqual(requested.pull_number, 9);
    },
  );

  await t.test(
    "findPR rejects an option-like target instead of scanning every PR",
    async () => {
      const octokit = {
        paginate: async () => {
          throw new Error("paginate should not be called");
        },
        rest: {
          pulls: {
            list: async () => {
              throw new Error("pulls.list should not be called");
            },
          },
        },
      };
      await assert.rejects(
        () => findPR({ octokit, owner: "o", repo: "r", target: "--json" }),
        /Invalid PR target/,
      );
    },
  );

  await t.test(
    "readComments rejects a string PR URL from another repository",
    async () => {
      const octokit = { rest: {} };
      await assert.rejects(
        () =>
          readComments({
            octokit,
            owner: "o",
            repo: "r",
            prNumber: "https://github.com/other/x/pull/5",
          }),
        /points at other\/x/,
      );
    },
  );

  await t.test(
    "readComments rethrows GraphQL authentication and permission errors",
    async () => {
      const restCalled = [];
      const base = {
        paginate: async (method) => {
          restCalled.push(method.name);
          return [];
        },
        rest: {
          issues: { listComments: { name: "listComments" } },
          pulls: { listReviewComments: { name: "listReviewComments" } },
        },
      };
      const statusErr = Object.assign(new Error("Bad credentials"), {
        status: 401,
      });
      await assert.rejects(
        () =>
          readComments({
            octokit: {
              ...base,
              graphql: async () => {
                throw statusErr;
              },
            },
            owner: "o",
            repo: "r",
            prNumber: 1,
          }),
        /Bad credentials/,
      );
      const forbidden = Object.assign(new Error("Resource not accessible"), {
        errors: [{ type: "FORBIDDEN" }],
      });
      await assert.rejects(
        () =>
          readComments({
            octokit: {
              ...base,
              graphql: async () => {
                throw forbidden;
              },
            },
            owner: "o",
            repo: "r",
            prNumber: 1,
          }),
        /Resource not accessible/,
      );
      assert.ok(
        !restCalled.includes("listReviewComments"),
        "REST fallback must not run on auth errors",
      );
      assert.ok(isGraphqlAuthError({ errors: [{ type: "UNAUTHORIZED" }] }));
      assert.ok(!isGraphqlAuthError(new Error("timeout")));
    },
  );

  await t.test(
    "readComments warns on stderr when it falls back to REST",
    async () => {
      const origError = console.error;
      const messages = [];
      console.error = (msg) => messages.push(String(msg));
      try {
        const res = await readComments({
          octokit: {
            paginate: async () => [],
            graphql: async () => {
              throw new Error("Something went wrong\nwith details");
            },
            rest: {
              issues: { listComments: { name: "listComments" } },
              pulls: { listReviewComments: { name: "listReviewComments" } },
            },
          },
          owner: "o",
          repo: "r",
          prNumber: 1,
        });
        assert.deepStrictEqual(res.reviewThreads, []);
      } finally {
        console.error = origError;
      }
      assert.strictEqual(messages.length, 1);
      assert.match(
        messages[0],
        /GraphQL review thread query failed \(Something went wrong\); falling back to REST/,
      );
      assert.match(messages[0], /resolution status is unknown/);
    },
  );

  await t.test(
    "parseUpdateArgs rejects mistyped flags instead of writing them into the PR",
    () => {
      assert.deepStrictEqual(parseUpdateArgs(["42", "--titel", "X"]), {
        error: "Unknown option: --titel",
      });
      assert.deepStrictEqual(parseUpdateArgs(["42", "--draft"]), {
        error: "Unknown option: --draft",
      });
      assert.deepStrictEqual(parseUpdateArgs(["--title", "T", "--draft"]), {
        error: "Unknown option: --draft",
      });
      assert.deepStrictEqual(parseUpdateArgs(["--titel=X"]), {
        error: "Unknown option: --titel",
      });
    },
  );

  await t.test(
    "parseUpdateArgs rejects option-like flag values, bad state, and extra positionals",
    () => {
      assert.deepStrictEqual(parseUpdateArgs(["--title", "--body", "x"]), {
        error: "Option '--title' requires a value.",
      });
      assert.deepStrictEqual(parseUpdateArgs(["--state", "merged"]), {
        error: "Invalid state 'merged'. Expected 'open' or 'closed'.",
      });
      assert.deepStrictEqual(parseUpdateArgs(["42", "extra", "-t", "T"]), {
        error: "Unexpected argument: extra",
      });
      assert.deepStrictEqual(parseUpdateArgs(["--title=-x: fix", "42"]), {
        prTarget: "42",
        title: "-x: fix",
        body: undefined,
      });
    },
  );

  await t.test("parseUpdateArgs validates the PR target", () => {
    assert.match(
      parseUpdateArgs(["#0", "-t", "T"]).error,
      /Invalid PR target '#0'/,
    );
    assert.match(
      parseUpdateArgs(["https://example.com/x", "-t", "T"]).error,
      /Invalid PR target/,
    );
    assert.match(
      parseUpdateArgs(["007", "Title", "Body"]).error,
      /Invalid PR target '007'/,
    );
    assert.deepStrictEqual(parseUpdateArgs(["my-branch", "-t", "T"]), {
      prTarget: "my-branch",
      title: "T",
      body: undefined,
    });
  });

  await t.test(
    "runCli does not call the API when an unknown flag is given",
    async () => {
      const errors = [];
      const res = await runUpdateCli(["42", "--titel", "X"], {
        error: (m) => errors.push(m),
        getRepoDetails: async () => {
          throw new Error("should not resolve repo");
        },
      });
      assert.strictEqual(res.exitCode, 1);
      assert.match(errors[0], /Unknown option: --titel/);
    },
  );
});
