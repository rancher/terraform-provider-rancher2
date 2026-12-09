import assert from "node:assert";
import { Buffer } from "node:buffer";
import path from "node:path";
import { URL } from "node:url";
import test from "node:test";
import {
  getCurrentBranch,
  getGhCliToken,
  getRepoDetails,
  getRepoFromDirectory,
  parseRepoSpec,
  sys,
} from "../scripts/auth.js";
import {
  downloadLogs,
  parseDownloadArgs,
  safeJobFileName,
} from "../scripts/download_logs.js";
import { findFailedRuns, parseRunArgs } from "../scripts/find_failed_runs.js";
import { getFailedLog, parseFailedLogArgs } from "../scripts/get_failed_log.js";
import { listRuns } from "../scripts/list_runs.js";
import { parseSearchArgs, searchLogs } from "../scripts/search_logs.js";
import { isFailedJob, parsePositiveInt, parseRunId } from "../scripts/utils.js";

test("github-ci skill - getRepoDetails unit tests", async (t) => {
  await t.test(
    "resolves owner and repo from GH_REPO env variable",
    async () => {
      const originalGhRepo = process.env.GH_REPO;
      try {
        process.env.GH_REPO = "ci-org/ci-repo";
        const details = await getRepoDetails();
        assert.deepStrictEqual(details, { owner: "ci-org", repo: "ci-repo" });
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
        process.env.GITHUB_REPOSITORY = "ci-upstream/ci-repo";
        const details = await getRepoDetails();
        assert.deepStrictEqual(details, {
          owner: "ci-upstream",
          repo: "ci-repo",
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

  await t.test("resolves owner and repo from git remote fallback", async () => {
    const originalGhRepo = process.env.GH_REPO;
    const originalGithubRepo = process.env.GITHUB_REPOSITORY;
    try {
      delete process.env.GH_REPO;
      delete process.env.GITHUB_REPOSITORY;

      t.mock.method(sys, "execFileAsync", async (cmd, args) => {
        if (cmd === "git" && args.includes("upstream")) {
          return { stdout: "git@github.com:remote-owner/remote-repo.git\n" };
        }
        throw new Error("Not found");
      });

      const details = await getRepoDetails();
      assert.deepStrictEqual(details, {
        owner: "remote-owner",
        repo: "remote-repo",
      });
    } finally {
      if (originalGhRepo !== undefined) {
        process.env.GH_REPO = originalGhRepo;
      }
      if (originalGithubRepo !== undefined) {
        process.env.GITHUB_REPOSITORY = originalGithubRepo;
      }
    }
  });

  /**
   * Runs fn with GH_REPO and GITHUB_REPOSITORY unset and git mocked by the given remote/toplevel map.
   * @param {import('node:test').TestContext} tc
   * @param {{remotes?: Record<string, string>, toplevel?: string}} git
   * @param {() => Promise<void>} fn
   */
  async function withGitMock(
    tc,
    { remotes = {}, toplevel = "/tmp/not-a-go-path" },
    fn,
  ) {
    const saved = {
      GH_REPO: process.env.GH_REPO,
      GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
    };
    delete process.env.GH_REPO;
    delete process.env.GITHUB_REPOSITORY;
    tc.mock.method(sys, "execFileAsync", async (cmd, args) => {
      if (
        cmd === "git" &&
        args[0] === "remote" &&
        args[1] === "get-url" &&
        remotes[args[2]]
      ) {
        return { stdout: `${remotes[args[2]]}\n` };
      }
      if (
        cmd === "git" &&
        args[0] === "rev-parse" &&
        args[1] === "--show-toplevel"
      ) {
        return { stdout: `${toplevel}\n` };
      }
      throw new Error("Not found");
    });
    try {
      await fn();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  }

  await t.test(
    "prefers the Go directory path over origin when upstream is missing",
    async (tc) => {
      // rancher2 layout: origin is the personal fork and there is no upstream remote.
      await withGitMock(
        tc,
        {
          remotes: {
            origin: "git@github.com:fork-owner/terraform-provider-rancher2.git",
          },
          toplevel:
            "/home/u/go/src/github.com/rancher/terraform-provider-rancher2",
        },
        async () => {
          assert.deepStrictEqual(await getRepoDetails(), {
            owner: "rancher",
            repo: "terraform-provider-rancher2",
          });
        },
      );
    },
  );

  await t.test("prefers upstream over the Go directory path", async (tc) => {
    await withGitMock(
      tc,
      {
        remotes: { upstream: "https://github.com/up-owner/up-repo.git" },
        toplevel: "/home/u/go/src/github.com/dir-owner/dir-repo",
      },
      async () => {
        assert.deepStrictEqual(await getRepoDetails(), {
          owner: "up-owner",
          repo: "up-repo",
        });
      },
    );
  });

  await t.test(
    "falls back to origin when upstream and the Go directory path fail",
    async (tc) => {
      await withGitMock(
        tc,
        { remotes: { origin: "git@github.com:fork-owner/fork-repo.git" } },
        async () => {
          assert.deepStrictEqual(await getRepoDetails(), {
            owner: "fork-owner",
            repo: "fork-repo",
          });
        },
      );
    },
  );

  await t.test("does not consult a remote named rancher", async (tc) => {
    await withGitMock(
      tc,
      {
        remotes: {
          rancher: "git@github.com:rancher/x.git",
          origin: "git@github.com:fork/x.git",
        },
      },
      async () => {
        assert.deepStrictEqual(await getRepoDetails(), {
          owner: "fork",
          repo: "x",
        });
      },
    );
  });

  await t.test(
    "keeps dotted repository names from remotes and GH_REPO",
    async (tc) => {
      await withGitMock(
        tc,
        { remotes: { upstream: "git@github.com:owner/foo.js.git" } },
        async () => {
          assert.deepStrictEqual(await getRepoDetails(), {
            owner: "owner",
            repo: "foo.js",
          });
        },
      );
      await withGitMock(
        tc,
        { remotes: { upstream: "https://github.com/owner/foo.js" } },
        async () => {
          assert.deepStrictEqual(await getRepoDetails(), {
            owner: "owner",
            repo: "foo.js",
          });
        },
      );
      assert.deepStrictEqual(parseRepoSpec("owner/foo.js.git"), {
        owner: "owner",
        repo: "foo.js",
      });
      assert.strictEqual(parseRepoSpec("owner"), null);
      assert.strictEqual(parseRepoSpec("a/b/c"), null);
    },
  );

  await t.test(
    "getRepoFromDirectory parses the Go path and returns null otherwise",
    async (tc) => {
      await withGitMock(
        tc,
        { toplevel: "/x/go/src/github.com/o/r.git" },
        async () => {
          assert.deepStrictEqual(await getRepoFromDirectory(), {
            owner: "o",
            repo: "r",
          });
        },
      );
      await withGitMock(tc, { toplevel: "/x/src/gitlab.com/o/r" }, async () => {
        assert.strictEqual(await getRepoFromDirectory(), null);
      });
    },
  );
});

test("github-ci skill - getCurrentBranch and getGhCliToken unit tests", async (t) => {
  await t.test(
    "getCurrentBranch resolves current branch from git",
    async () => {
      t.mock.method(sys, "execFileAsync", async (cmd, args) => {
        if (cmd === "git" && args.includes("--show-current")) {
          return { stdout: "feature/ci-fix\n" };
        }
        return { stdout: "" };
      });

      const branch = await getCurrentBranch();
      assert.strictEqual(branch, "feature/ci-fix");
    },
  );

  await t.test(
    "getCurrentBranch returns empty string on git failure",
    async () => {
      t.mock.method(sys, "execFileAsync", async () => {
        throw new Error("git error");
      });

      const branch = await getCurrentBranch();
      assert.strictEqual(branch, "");
    },
  );

  await t.test("getGhCliToken extracts token from gh auth token", async () => {
    t.mock.method(sys, "execFileAsync", async (cmd, args) => {
      if (cmd === "gh" && args.includes("token")) {
        return { stdout: "gho_secret123\n" };
      }
      return { stdout: "" };
    });

    const token = await getGhCliToken();
    assert.strictEqual(token, "gho_secret123");
  });

  await t.test("getGhCliToken returns empty string on failure", async () => {
    t.mock.method(sys, "execFileAsync", async () => {
      throw new Error("gh not installed");
    });

    const token = await getGhCliToken();
    assert.strictEqual(token, "");
  });
});

test("github-ci skill - listRuns unit tests", async (t) => {
  await t.test(
    "calls octokit.rest.actions.listWorkflowRunsForRepo with options",
    async () => {
      let captured = null;
      const mockOctokit = {
        rest: {
          actions: {
            listWorkflowRunsForRepo: async (params) => {
              captured = params;
              return {
                data: {
                  workflow_runs: [
                    {
                      id: 101,
                      name: "CI",
                      status: "completed",
                      conclusion: "success",
                      head_branch: "main",
                    },
                  ],
                },
              };
            },
          },
        },
      };

      const runs = await listRuns({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        branch: "feature/test",
        limit: 5,
        status: "failure",
      });

      assert.strictEqual(runs.length, 1);
      assert.strictEqual(runs[0].id, 101);
      assert.deepStrictEqual(captured, {
        owner: "rancher",
        repo: "terraform-provider-file",
        branch: "feature/test",
        per_page: 5,
        status: "failure",
      });
    },
  );

  await t.test(
    "matches startup_failure client-side instead of sending it to the API",
    async () => {
      const calls = [];
      const page1 = Array.from({ length: 100 }, (_, i) => ({
        id: i,
        conclusion: i % 50 === 0 ? "startup_failure" : "success",
      }));
      const page2 = [
        { id: 200, conclusion: "startup_failure" },
        { id: 201, conclusion: "failure" },
      ];
      const mockOctokit = {
        rest: {
          actions: {
            listWorkflowRunsForRepo: async (params) => {
              calls.push(params);
              return {
                data: { workflow_runs: params.page === 1 ? page1 : page2 },
              };
            },
          },
        },
      };

      const runs = await listRuns({
        octokit: mockOctokit,
        owner: "o",
        repo: "r",
        branch: "main",
        limit: 3,
        status: "startup_failure",
      });
      assert.deepStrictEqual(
        runs.map((r) => r.id),
        [0, 50, 200],
      );
      assert.deepStrictEqual(calls, [
        {
          owner: "o",
          repo: "r",
          status: "completed",
          per_page: 100,
          page: 1,
          branch: "main",
        },
        {
          owner: "o",
          repo: "r",
          status: "completed",
          per_page: 100,
          page: 2,
          branch: "main",
        },
      ]);
    },
  );
});

test("github-ci skill - getFailedLog unit tests", async (t) => {
  await t.test("isolates failed jobs and extracts failure lines", async () => {
    const mockOctokit = {
      rest: {
        actions: {
          getWorkflowRun: async () => ({
            data: {
              id: 200,
              name: "Integration",
              status: "completed",
              conclusion: "failure",
            },
          }),
          listJobsForWorkflowRun: async () => ({
            data: {
              jobs: [
                { id: 301, name: "Lint", conclusion: "success" },
                { id: 302, name: "Test", conclusion: "failure" },
              ],
            },
          }),
          downloadJobLogsForWorkflowRun: async ({ job_id }) => {
            if (job_id === 302) {
              return {
                data: "Setting up Go\nRunning tests\nError: TestLocalDirectory failed with exit status 1\nDone",
              };
            }
            return { data: "All good" };
          },
        },
      },
    };

    const { run, failedJobs } = await getFailedLog({
      octokit: mockOctokit,
      owner: "rancher",
      repo: "terraform-provider-file",
      runId: 200,
    });

    assert.strictEqual(run.id, 200);
    assert.strictEqual(failedJobs.length, 1);
    assert.strictEqual(failedJobs[0].job.name, "Test");
    assert.strictEqual(failedJobs[0].errorLines.length, 1);
    assert.match(
      failedJobs[0].errorLines[0],
      /Error: TestLocalDirectory failed with exit status 1/,
    );
  });

  await t.test(
    "uses octokit.paginate to retrieve all jobs across pages",
    async () => {
      let paginateCalled = false;
      const mockOctokit = {
        paginate: async (method, params) => {
          paginateCalled = true;
          assert.strictEqual(params.run_id, 201);
          assert.strictEqual(params.per_page, 100);
          return [
            { id: 401, name: "Job 1", conclusion: "success" },
            { id: 402, name: "Job 2", conclusion: "failure" },
          ];
        },
        rest: {
          actions: {
            getWorkflowRun: async () => ({
              data: {
                id: 201,
                name: "Paginated Run",
                status: "completed",
                conclusion: "failure",
              },
            }),
            downloadJobLogsForWorkflowRun: async () => ({
              data: "Error: Job failed",
            }),
          },
        },
      };

      const { failedJobs } = await getFailedLog({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        runId: 201,
      });

      assert.strictEqual(paginateCalled, true);
      assert.strictEqual(failedJobs.length, 1);
      assert.strictEqual(failedJobs[0].job.id, 402);
    },
  );

  await t.test(
    "preserves job.steps containing failed steps in failedJobs output",
    async () => {
      const mockOctokit = {
        rest: {
          actions: {
            getWorkflowRun: async () => ({
              data: {
                id: 202,
                name: "Step Run",
                status: "completed",
                conclusion: "failure",
              },
            }),
            listJobsForWorkflowRun: async () => ({
              data: {
                jobs: [
                  {
                    id: 403,
                    name: "Build and Test",
                    conclusion: "failure",
                    steps: [
                      {
                        number: 1,
                        name: "Setup",
                        status: "completed",
                        conclusion: "success",
                      },
                      {
                        number: 2,
                        name: "Run test suite",
                        status: "completed",
                        conclusion: "failure",
                      },
                    ],
                  },
                ],
              },
            }),
            downloadJobLogsForWorkflowRun: async () => ({
              data: "Error: test suite failed with status 1",
            }),
          },
        },
      };

      const { failedJobs } = await getFailedLog({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        runId: 202,
      });

      assert.strictEqual(failedJobs.length, 1);
      assert.strictEqual(failedJobs[0].job.steps.length, 2);
      const failedStep = failedJobs[0].job.steps.find(
        (s) => s.conclusion === "failure",
      );
      assert.strictEqual(failedStep.name, "Run test suite");
      assert.strictEqual(failedStep.number, 2);
    },
  );

  await t.test(
    "preserves multiple failed steps across failure, timed_out, and startup_failure",
    async () => {
      const mockOctokit = {
        rest: {
          actions: {
            getWorkflowRun: async () => ({
              data: {
                id: 203,
                name: "Multi Step Run",
                status: "completed",
                conclusion: "failure",
              },
            }),
            listJobsForWorkflowRun: async () => ({
              data: {
                jobs: [
                  {
                    id: 404,
                    name: "Multi-fail Job",
                    conclusion: "failure",
                    steps: [
                      {
                        number: 1,
                        name: "Setup",
                        status: "completed",
                        conclusion: "success",
                      },
                      {
                        number: 2,
                        name: "Lint",
                        status: "completed",
                        conclusion: "failure",
                      },
                      {
                        number: 3,
                        name: "Test",
                        status: "completed",
                        conclusion: "timed_out",
                      },
                    ],
                  },
                ],
              },
            }),
            downloadJobLogsForWorkflowRun: async () => ({
              data: "Error: lint failed\nError: test timed out",
            }),
          },
        },
      };

      const { failedJobs } = await getFailedLog({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        runId: 203,
      });

      assert.strictEqual(failedJobs.length, 1);
      const failedSteps = failedJobs[0].job.steps.filter(
        (s) =>
          s.conclusion === "failure" ||
          s.conclusion === "timed_out" ||
          s.conclusion === "startup_failure",
      );
      assert.strictEqual(failedSteps.length, 2);
      assert.strictEqual(failedSteps[0].name, "Lint");
      assert.strictEqual(failedSteps[1].name, "Test");
    },
  );

  await t.test(
    "captures compilation and runner failures matching expanded regex",
    async () => {
      const mockOctokit = {
        rest: {
          actions: {
            getWorkflowRun: async () => ({
              data: {
                id: 204,
                name: "Compile Run",
                status: "completed",
                conclusion: "failure",
              },
            }),
            listJobsForWorkflowRun: async () => ({
              data: {
                jobs: [{ id: 405, name: "Build", conclusion: "failure" }],
              },
            }),
            downloadJobLogsForWorkflowRun: async () => ({
              data: "Compiling module\n./main.go:15:2: undefined: nonExistentFunc\n./main.go:20:5: cannot find package\n##[error]Process completed with exit code 2\n",
            }),
          },
        },
      };

      const { failedJobs } = await getFailedLog({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        runId: 204,
      });

      assert.strictEqual(failedJobs.length, 1);
      assert.strictEqual(failedJobs[0].errorLines.length, 3);
      assert.match(failedJobs[0].errorLines[0], /undefined: nonExistentFunc/);
      assert.match(failedJobs[0].errorLines[1], /cannot find package/);
      assert.match(failedJobs[0].errorLines[2], /##\[error\]Process completed/);
    },
  );

  await t.test(
    "captures tailLines fallback when no explicit regex lines match",
    async () => {
      const mockOctokit = {
        rest: {
          actions: {
            getWorkflowRun: async () => ({
              data: {
                id: 205,
                name: "Implicit Failure Run",
                status: "completed",
                conclusion: "failure",
              },
            }),
            listJobsForWorkflowRun: async () => ({
              data: {
                jobs: [{ id: 406, name: "Custom Tool", conclusion: "failure" }],
              },
            }),
            downloadJobLogsForWorkflowRun: async () => ({
              data: "Step A completed\nStep B starting\nAbnormal termination\n",
            }),
          },
        },
      };

      const { failedJobs } = await getFailedLog({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        runId: 205,
      });

      assert.strictEqual(failedJobs.length, 1);
      assert.strictEqual(failedJobs[0].errorLines.length, 0);
      assert.ok(failedJobs[0].tailLines.length >= 2);
      assert.strictEqual(
        failedJobs[0].tailLines[failedJobs[0].tailLines.length - 1],
        "Abnormal termination",
      );
    },
  );

  await t.test(
    "strips ANSI escape sequences and captures colorized error lines",
    async () => {
      const mockOctokit = {
        rest: {
          actions: {
            getWorkflowRun: async () => ({
              data: {
                id: 206,
                name: "Ansi Color Run",
                status: "completed",
                conclusion: "failure",
              },
            }),
            listJobsForWorkflowRun: async () => ({
              data: {
                jobs: [{ id: 407, name: "Compile", conclusion: "failure" }],
              },
            }),
            downloadJobLogsForWorkflowRun: async () => ({
              data: "\x1b[31;1merror: unhandled exception\x1b[0m\n\x1b[0;31m./pkg/mod.go:42:1: fatal: failed to parse\x1b[0m\n",
            }),
          },
        },
      };

      const { failedJobs } = await getFailedLog({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        runId: 206,
      });

      assert.strictEqual(failedJobs.length, 1);
      assert.strictEqual(failedJobs[0].errorLines.length, 2);
      assert.strictEqual(
        failedJobs[0].errorLines[0],
        "error: unhandled exception",
      );
      assert.strictEqual(
        failedJobs[0].errorLines[1],
        "./pkg/mod.go:42:1: fatal: failed to parse",
      );
    },
  );

  await t.test("parseFailedLogArgs parses run IDs, branches, and flags", () => {
    assert.deepStrictEqual(parseFailedLogArgs([]), {
      runId: null,
      targetBranch: undefined,
    });
    assert.deepStrictEqual(parseFailedLogArgs(["12345"]), {
      runId: 12345,
      targetBranch: undefined,
    });
    assert.deepStrictEqual(parseFailedLogArgs(["#67890"]), {
      runId: 67890,
      targetBranch: undefined,
    });
    assert.deepStrictEqual(parseFailedLogArgs(["-r", "9999"]), {
      runId: 9999,
      targetBranch: undefined,
    });
    assert.deepStrictEqual(parseFailedLogArgs(["--run=8888"]), {
      runId: 8888,
      targetBranch: undefined,
    });
    assert.deepStrictEqual(parseFailedLogArgs(["-b", "feature/test"]), {
      runId: null,
      targetBranch: "feature/test",
    });
    assert.deepStrictEqual(parseFailedLogArgs(["--branch=main"]), {
      runId: null,
      targetBranch: "main",
    });
    assert.deepStrictEqual(parseFailedLogArgs(["main"]), {
      runId: null,
      targetBranch: "main",
    });
    assert.deepStrictEqual(parseFailedLogArgs(["current", "12345"]), {
      runId: 12345,
      targetBranch: undefined,
    });
  });
});

test("github-ci skill - downloadLogs unit tests", async (t) => {
  await t.test(
    "uses octokit.paginate and downloads logs for all jobs",
    async () => {
      let paginateCalled = false;
      const mockOctokit = {
        paginate: async () => {
          paginateCalled = true;
          return [
            { id: 501, name: "Job A" },
            { id: 502, name: "Job B" },
          ];
        },
        rest: {
          actions: {
            downloadJobLogsForWorkflowRun: async () => ({
              data: "Sample log content",
            }),
          },
        },
      };

      const tempDir = path.join("/tmp", `test-ci-logs-${Date.now()}`);
      try {
        const result = await downloadLogs({
          octokit: mockOctokit,
          owner: "rancher",
          repo: "terraform-provider-file",
          runId: 999,
          outputDir: tempDir,
        });

        assert.strictEqual(paginateCalled, true);
        assert.strictEqual(result.jobsCount, 2);
      } finally {
        await (
          await import("node:fs/promises")
        ).rm(tempDir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "filters to failed jobs only when failedOnly is true",
    async () => {
      const mockOctokit = {
        paginate: async () => [
          { id: 501, name: "Job A - Success", conclusion: "success" },
          { id: 502, name: "Job B - Failure", conclusion: "failure" },
          { id: 503, name: "Job C - Timeout", conclusion: "timed_out" },
        ],
        rest: {
          actions: {
            downloadJobLogsForWorkflowRun: async () => ({
              data: "Failure log content",
            }),
          },
        },
      };

      const tempDir = path.join("/tmp", `test-ci-logs-failed-${Date.now()}`);
      try {
        const result = await downloadLogs({
          octokit: mockOctokit,
          owner: "rancher",
          repo: "terraform-provider-file",
          runId: 1000,
          outputDir: tempDir,
          failedOnly: true,
        });

        assert.strictEqual(result.jobsCount, 2);
      } finally {
        await (
          await import("node:fs/promises")
        ).rm(tempDir, { recursive: true, force: true });
      }
    },
  );
});

test("github-ci skill - searchLogs unit tests", async (t) => {
  await t.test("searches directory and matches patterns", async () => {
    // Search the .gemini directory for 'name:'
    const results = await searchLogs({
      logsDir: ".gemini/skills/github-ci",
      pattern: /name:\s*github-ci/,
    });

    assert.ok(results.length >= 1);
    assert.match(results[0].text, /name:\s*github-ci/);
  });

  await t.test(
    "handles invalid/unescaped regex string without throwing SyntaxError",
    async () => {
      const brokenPattern = ["invalid", "_", "syntax", "("].join("");
      const results = await searchLogs({
        logsDir: ".gemini/skills/github-ci",
        pattern: brokenPattern,
      });
      assert.deepStrictEqual(results, []);
    },
  );

  await t.test(
    "matches lines with ANSI escape sequences and cleans output text",
    async () => {
      const tempDir = path.join("/tmp", `test-search-ansi-${Date.now()}`);
      const fsMod = await import("node:fs/promises");
      await fsMod.mkdir(tempDir, { recursive: true });
      try {
        await fsMod.writeFile(
          path.join(tempDir, "sample.log"),
          "\x1b[31merror: something went wrong\x1b[0m\n",
          "utf8",
        );
        const results = await searchLogs({
          logsDir: tempDir,
          pattern: "error: something went wrong",
        });
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].text, "error: something went wrong");
      } finally {
        await fsMod.rm(tempDir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "stops searching and limits results when limit is specified",
    async () => {
      const tempDir = path.join("/tmp", `test-search-limit-${Date.now()}`);
      const fsMod = await import("node:fs/promises");
      await fsMod.mkdir(tempDir, { recursive: true });
      try {
        await fsMod.writeFile(
          path.join(tempDir, "many.log"),
          "error: 1\nerror: 2\nerror: 3\nerror: 4\nerror: 5\n",
          "utf8",
        );
        const results = await searchLogs({
          logsDir: tempDir,
          pattern: "error",
          limit: 2,
        });
        assert.strictEqual(results.length, 2);
      } finally {
        await fsMod.rm(tempDir, { recursive: true, force: true });
      }
    },
  );
});

test("github-ci skill - findFailedRuns unit tests", async (t) => {
  await t.test(
    "queries completed runs and filters by failure, timed_out, and startup_failure conclusions",
    async () => {
      let captured = null;
      const mockOctokit = {
        rest: {
          actions: {
            listWorkflowRunsForRepo: async (params) => {
              captured = params;
              return {
                data: {
                  workflow_runs: [
                    {
                      id: 1,
                      name: "Run 1",
                      status: "completed",
                      conclusion: "success",
                    },
                    {
                      id: 2,
                      name: "Run 2",
                      status: "completed",
                      conclusion: "failure",
                    },
                    {
                      id: 3,
                      name: "Run 3",
                      status: "completed",
                      conclusion: "timed_out",
                    },
                    {
                      id: 4,
                      name: "Run 4",
                      status: "completed",
                      conclusion: "startup_failure",
                    },
                    {
                      id: 5,
                      name: "Run 5",
                      status: "completed",
                      conclusion: "cancelled",
                    },
                  ],
                },
              };
            },
          },
        },
      };

      const failed = await findFailedRuns({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        branch: "main",
        limit: 10,
      });

      assert.strictEqual(failed.length, 3);
      assert.strictEqual(failed[0].id, 2);
      assert.strictEqual(failed[1].id, 3);
      assert.strictEqual(failed[2].id, 4);
      assert.strictEqual(captured.status, "completed");
      assert.strictEqual(captured.branch, "main");
    },
  );

  await t.test("supports custom status filter in findFailedRuns", async () => {
    let captured = null;
    const mockOctokit = {
      rest: {
        actions: {
          listWorkflowRunsForRepo: async (params) => {
            captured = params;
            return {
              data: {
                workflow_runs: [
                  {
                    id: 1,
                    name: "Run 1",
                    status: "completed",
                    conclusion: "success",
                  },
                  {
                    id: 5,
                    name: "Run 5",
                    status: "completed",
                    conclusion: "cancelled",
                  },
                ],
              },
            };
          },
        },
      },
    };

    const cancelled = await findFailedRuns({
      octokit: mockOctokit,
      owner: "testowner",
      repo: "testrepo",
      status: "cancelled",
    });

    assert.strictEqual(cancelled.length, 1);
    assert.strictEqual(cancelled[0].id, 5);
    assert.strictEqual(captured.status, "completed");

    await findFailedRuns({
      octokit: mockOctokit,
      owner: "testowner",
      repo: "testrepo",
      status: "in_progress",
    });
    assert.strictEqual(captured.status, "in_progress");
  });

  await t.test(
    "stops paginating at maximum 15 pages to protect rate limits",
    async () => {
      let pagesQueried = 0;
      const mockOctokit = {
        rest: {
          actions: {
            listWorkflowRunsForRepo: async (params) => {
              pagesQueried++;
              return {
                data: {
                  workflow_runs: new Array(params.per_page)
                    .fill(null)
                    .map((_, i) => ({
                      id: pagesQueried * 100 + i,
                      name: "Run",
                      status: "completed",
                      conclusion: "success",
                    })),
                },
              };
            },
          },
        },
      };

      const failed = await findFailedRuns({
        octokit: mockOctokit,
        owner: "testowner",
        repo: "testrepo",
        limit: 10,
      });

      assert.strictEqual(failed.length, 0);
      assert.strictEqual(pagesQueried, 15);
    },
  );
});

test("github-ci skill - timed_out jobs and stateless searchLogs", async (t) => {
  await t.test(
    "getFailedLog captures timed_out jobs and decodes Buffer data",
    async () => {
      const mockOctokit = {
        rest: {
          actions: {
            getWorkflowRun: async () => ({
              data: {
                id: 700,
                name: "Timeout Run",
                status: "completed",
                conclusion: "failure",
              },
            }),
            listJobsForWorkflowRun: async () => ({
              data: {
                jobs: [
                  { id: 801, name: "Build", conclusion: "timed_out" },
                  { id: 802, name: "Lint", conclusion: "startup_failure" },
                ],
              },
            }),
            downloadJobLogsForWorkflowRun: async ({ job_id }) => {
              if (job_id === 801) {
                return {
                  data: Buffer.from(
                    "Job execution timed out after 360m\nError: timed out",
                  ),
                };
              }
              return { data: "Fatal: container failed to initialize" };
            },
          },
        },
      };

      const { failedJobs } = await getFailedLog({
        octokit: mockOctokit,
        owner: "rancher",
        repo: "terraform-provider-file",
        runId: 700,
      });

      assert.strictEqual(failedJobs.length, 2);
      assert.strictEqual(failedJobs[0].job.name, "Build");
      assert.ok(failedJobs[0].errorLines.some((l) => l.includes("timed out")));
      assert.strictEqual(failedJobs[1].job.name, "Lint");
      assert.ok(
        failedJobs[1].errorLines.some((l) =>
          l.includes("Fatal: container failed"),
        ),
      );
    },
  );

  await t.test("searchLogs parses string /pattern/flags format", async () => {
    const results = await searchLogs({
      logsDir: ".gemini/skills/github-ci",
      pattern: "/name:\\s*github-ci/i",
    });

    assert.ok(results.length >= 1);
    assert.match(results[0].text, /name:\s*github-ci/i);
  });
});

test("github-ci skill - parseRunArgs and parseDownloadArgs CLI parsing unit tests", async (t) => {
  await t.test("parseRunArgs handles defaults and various flag formats", () => {
    assert.deepStrictEqual(parseRunArgs([]), {
      branchTarget: "current",
      limit: 10,
      status: undefined,
    });
    assert.deepStrictEqual(parseRunArgs(["20"]), {
      branchTarget: "current",
      limit: 20,
      status: undefined,
    });
    assert.deepStrictEqual(parseRunArgs(["-n", "25"]), {
      branchTarget: "current",
      limit: 25,
      status: undefined,
    });
    assert.deepStrictEqual(parseRunArgs(["--limit", "15"]), {
      branchTarget: "current",
      limit: 15,
      status: undefined,
    });
    assert.deepStrictEqual(parseRunArgs(["-n=30"]), {
      branchTarget: "current",
      limit: 30,
      status: undefined,
    });
    assert.deepStrictEqual(parseRunArgs(["--limit=50"]), {
      branchTarget: "current",
      limit: 50,
      status: undefined,
    });
    assert.deepStrictEqual(parseRunArgs(["main"]), {
      branchTarget: "main",
      limit: 10,
      status: undefined,
    });
    assert.deepStrictEqual(parseRunArgs(["main", "5"]), {
      branchTarget: "main",
      limit: 5,
      status: undefined,
    });
    assert.deepStrictEqual(parseRunArgs(["main", "-n", "5"]), {
      branchTarget: "main",
      limit: 5,
      status: undefined,
    });
    assert.deepStrictEqual(parseRunArgs(["all", "-n", "100"]), {
      branchTarget: "all",
      limit: 100,
      status: undefined,
    });
    assert.deepStrictEqual(parseRunArgs(["current", "50"]), {
      branchTarget: "current",
      limit: 50,
      status: undefined,
    });
    assert.deepStrictEqual(
      parseRunArgs(["-b", "feature-ci", "-s", "in_progress"]),
      {
        branchTarget: "feature-ci",
        limit: 10,
        status: "in_progress",
      },
    );
    assert.deepStrictEqual(
      parseRunArgs(["--branch=main", "--status=completed"]),
      {
        branchTarget: "main",
        limit: 10,
        status: "completed",
      },
    );
  });

  await t.test(
    "parseDownloadArgs handles run IDs, directories, and flags",
    () => {
      assert.deepStrictEqual(parseDownloadArgs([]), {
        runId: null,
        outputDir: null,
        failedOnly: false,
      });
      assert.deepStrictEqual(parseDownloadArgs(["12345"]), {
        runId: 12345,
        outputDir: "/tmp/ci-logs-12345",
        failedOnly: false,
      });
      assert.deepStrictEqual(parseDownloadArgs(["#12345"]), {
        runId: 12345,
        outputDir: "/tmp/ci-logs-12345",
        failedOnly: false,
      });
      assert.deepStrictEqual(parseDownloadArgs(["12345", "/custom/path"]), {
        runId: 12345,
        outputDir: "/custom/path",
        failedOnly: false,
      });
      assert.deepStrictEqual(parseDownloadArgs(["12345", "logs"]), {
        runId: 12345,
        outputDir: "logs",
        failedOnly: false,
      });
      assert.deepStrictEqual(parseDownloadArgs(["current", "/custom/path"]), {
        runId: null,
        outputDir: "/custom/path",
        failedOnly: false,
      });
      assert.deepStrictEqual(parseDownloadArgs(["/custom/path"]), {
        runId: null,
        outputDir: "/custom/path",
        failedOnly: false,
      });
      assert.deepStrictEqual(
        parseDownloadArgs(["-o", "/custom/path", "12345"]),
        {
          runId: 12345,
          outputDir: "/custom/path",
          failedOnly: false,
        },
      );
      assert.deepStrictEqual(parseDownloadArgs(["--output=/custom/path"]), {
        runId: null,
        outputDir: "/custom/path",
        failedOnly: false,
      });
      assert.deepStrictEqual(parseDownloadArgs(["12345", "--failed-only"]), {
        runId: 12345,
        outputDir: "/tmp/ci-logs-12345",
        failedOnly: true,
      });
      assert.deepStrictEqual(parseDownloadArgs(["12345", "-f"]), {
        runId: 12345,
        outputDir: "/tmp/ci-logs-12345",
        failedOnly: true,
      });
    },
  );

  await t.test("parseSearchArgs extracts logsDir, pattern, and limit", () => {
    assert.deepStrictEqual(parseSearchArgs([]), {
      logsDir: undefined,
      pattern: undefined,
      limit: 100,
    });
    assert.deepStrictEqual(parseSearchArgs(["/tmp/logs"]), {
      logsDir: "/tmp/logs",
      pattern: undefined,
      limit: 100,
    });
    assert.deepStrictEqual(parseSearchArgs(["/tmp/logs", "fatal"]), {
      logsDir: "/tmp/logs",
      pattern: "fatal",
      limit: 100,
    });
    assert.deepStrictEqual(
      parseSearchArgs(["-n", "25", "/tmp/logs", "fatal"]),
      {
        logsDir: "/tmp/logs",
        pattern: "fatal",
        limit: 25,
      },
    );
    assert.deepStrictEqual(parseSearchArgs(["--limit=50", "/tmp/logs"]), {
      logsDir: "/tmp/logs",
      pattern: undefined,
      limit: 50,
    });
  });
});

test("github-ci skill - restored failure-handling regressions", async (t) => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const authError = (status) =>
    Object.assign(new Error(`HTTP ${status}`), { status });

  await t.test(
    "isFailedJob covers failure, timed_out, startup_failure, cancelled, and in_progress",
    () => {
      for (const conclusion of [
        "failure",
        "timed_out",
        "startup_failure",
        "cancelled",
      ]) {
        assert.strictEqual(
          isFailedJob({ conclusion, status: "completed" }),
          true,
          conclusion,
        );
      }
      assert.strictEqual(
        isFailedJob({ conclusion: null, status: "in_progress" }),
        true,
      );
      assert.strictEqual(
        isFailedJob({ conclusion: "success", status: "completed" }),
        false,
      );
      assert.strictEqual(
        isFailedJob({ conclusion: "skipped", status: "completed" }),
        false,
      );
      assert.strictEqual(
        isFailedJob({ conclusion: null, status: "queued" }),
        false,
      );
    },
  );

  await t.test(
    "downloadLogs --failed-only saves cancelled and in-progress jobs",
    async () => {
      const mockOctokit = {
        paginate: async () => [
          { id: 1, name: "ok", conclusion: "success", status: "completed" },
          { id: 2, name: "fail", conclusion: "failure", status: "completed" },
          {
            id: 3,
            name: "cancel",
            conclusion: "cancelled",
            status: "completed",
          },
          { id: 4, name: "running", conclusion: null, status: "in_progress" },
          {
            id: 5,
            name: "timeout",
            conclusion: "timed_out",
            status: "completed",
          },
          {
            id: 6,
            name: "startup",
            conclusion: "startup_failure",
            status: "completed",
          },
        ],
        rest: {
          actions: {
            downloadJobLogsForWorkflowRun: async () => ({ data: "log" }),
          },
        },
      };
      const tempDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), "ci-failed-only-"),
      );
      try {
        const result = await downloadLogs({
          octokit: mockOctokit,
          owner: "o",
          repo: "r",
          runId: 1,
          outputDir: tempDir,
          failedOnly: true,
        });
        assert.strictEqual(result.jobsCount, 5);
        const files = (await fsp.readdir(tempDir)).sort();
        assert.ok(files.some((f) => f.startsWith("job-3-")));
        assert.ok(files.some((f) => f.startsWith("job-4-")));
        assert.ok(!files.some((f) => f.startsWith("job-1-")));
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "downloadLogs falls back to job_<id> when job.name is null, missing, or empty",
    async () => {
      const mockOctokit = {
        paginate: async () => [
          { id: 11, name: null },
          { id: 12 },
          { id: 13, name: "  " },
        ],
        rest: {
          actions: {
            downloadJobLogsForWorkflowRun: async () => ({ data: "log" }),
          },
        },
      };
      const tempDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), "ci-null-name-"),
      );
      try {
        const result = await downloadLogs({
          octokit: mockOctokit,
          owner: "o",
          repo: "r",
          runId: 1,
          outputDir: tempDir,
        });
        assert.strictEqual(result.jobsCount, 3);
        const files = (await fsp.readdir(tempDir)).sort();
        assert.deepStrictEqual(files, [
          "job-11-job_11.log",
          "job-12-job_12.log",
          "job-13-job_13.log",
        ]);
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
      assert.strictEqual(
        safeJobFileName({ id: 7, name: "Build / test (1.22)" }),
        "Build___test__1.22_",
      );
    },
  );

  for (const status of [401, 403]) {
    await t.test(
      `downloadLogs rethrows ${status} auth errors instead of reporting success`,
      async () => {
        const mockOctokit = {
          paginate: async () => [
            { id: 21, name: "job", conclusion: "failure" },
          ],
          rest: {
            actions: {
              downloadJobLogsForWorkflowRun: async () => {
                throw authError(status);
              },
            },
          },
        };
        const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ci-auth-"));
        try {
          await assert.rejects(
            downloadLogs({
              octokit: mockOctokit,
              owner: "o",
              repo: "r",
              runId: 1,
              outputDir: tempDir,
            }),
            (err) => err.status === status && /job 21/.test(err.message),
          );
        } finally {
          await fsp.rm(tempDir, { recursive: true, force: true });
        }
      },
    );

    await t.test(`getFailedLog rethrows ${status} auth errors`, async () => {
      const mockOctokit = {
        rest: {
          actions: {
            getWorkflowRun: async () => ({ data: { id: 1 } }),
            listJobsForWorkflowRun: async () => ({
              data: { jobs: [{ id: 31, name: "j", conclusion: "failure" }] },
            }),
            downloadJobLogsForWorkflowRun: async () => {
              throw authError(status);
            },
          },
        },
      };
      await assert.rejects(
        getFailedLog({ octokit: mockOctokit, owner: "o", repo: "r", runId: 1 }),
        (err) => err.status === status,
      );
    });
  }

  await t.test(
    "downloadLogs and getFailedLog skip logs that are not yet available (404/410)",
    async () => {
      let call = 0;
      const mockOctokit = {
        paginate: async () => [
          { id: 41, name: "gone", conclusion: "cancelled" },
          { id: 42, name: "pending", conclusion: null, status: "in_progress" },
          { id: 43, name: "ok", conclusion: "failure" },
        ],
        rest: {
          actions: {
            getWorkflowRun: async () => ({ data: { id: 1 } }),
            downloadJobLogsForWorkflowRun: async ({ job_id }) => {
              call++;
              if (job_id === 41) {
                throw authError(410);
              }
              if (job_id === 42) {
                throw authError(404);
              }
              return { data: "Error: boom" };
            },
          },
        },
      };
      const tempDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), "ci-unavailable-"),
      );
      try {
        const result = await downloadLogs({
          octokit: mockOctokit,
          owner: "o",
          repo: "r",
          runId: 1,
          outputDir: tempDir,
        });
        assert.strictEqual(result.jobsCount, 1);
        assert.deepStrictEqual(result.skippedJobIds, [41, 42]);
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
      const { failedJobs } = await getFailedLog({
        octokit: mockOctokit,
        owner: "o",
        repo: "r",
        runId: 1,
      });
      assert.deepStrictEqual(
        failedJobs.map((f) => f.job.id),
        [41, 42, 43],
      );
      assert.strictEqual(failedJobs[2].errorLines.length, 1);
      assert.ok(call >= 6);
    },
  );

  await t.test("getFailedLog includes cancelled jobs", async () => {
    const mockOctokit = {
      rest: {
        actions: {
          getWorkflowRun: async () => ({ data: { id: 1 } }),
          listJobsForWorkflowRun: async () => ({
            data: {
              jobs: [
                {
                  id: 51,
                  name: "matrix-b",
                  conclusion: "cancelled",
                  status: "completed",
                },
              ],
            },
          }),
          downloadJobLogsForWorkflowRun: async () => ({
            data: "Error: The operation was canceled.",
          }),
        },
      },
    };
    const { failedJobs } = await getFailedLog({
      octokit: mockOctokit,
      owner: "o",
      repo: "r",
      runId: 1,
    });
    assert.strictEqual(failedJobs.length, 1);
    assert.strictEqual(failedJobs[0].job.id, 51);
  });

  await t.test("parseFailedLogArgs rejects partially numeric run IDs", () => {
    assert.throws(
      () => parseFailedLogArgs(["--run", "123abc"]),
      /Invalid value for --run: '123abc'/,
    );
    assert.throws(
      () => parseFailedLogArgs(["-r=12.5"]),
      /Invalid value for -r/,
    );
    assert.throws(() => parseFailedLogArgs(["--run-id", "0"]), /Invalid value/);
    assert.deepStrictEqual(parseFailedLogArgs(["--run", "#456"]), {
      runId: 456,
      targetBranch: undefined,
    });
    assert.deepStrictEqual(parseFailedLogArgs(["--run-id=789"]), {
      runId: 789,
      targetBranch: undefined,
    });
    // A non-numeric positional is a branch name, not a truncated run ID.
    assert.deepStrictEqual(parseFailedLogArgs(["123abc"]), {
      runId: null,
      targetBranch: "123abc",
    });
  });

  await t.test("parsePositiveInt validates the whole string", () => {
    assert.strictEqual(parsePositiveInt("123"), 123);
    assert.strictEqual(parsePositiveInt("123abc"), null);
    assert.strictEqual(parsePositiveInt("1e3"), null);
    assert.strictEqual(parsePositiveInt("#5"), null);
    assert.strictEqual(parsePositiveInt("#5", { allowHash: true }), 5);
    assert.strictEqual(parseRunId("#42"), 42);
  });

  await t.test(
    "searchLogs streams large files line by line with correct line numbers",
    async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ci-stream-"));
      try {
        const lines = [];
        for (let i = 1; i <= 50000; i++) {
          lines.push(i === 49999 ? "FATAL: disk full" : `info line ${i}`);
        }
        await fsp.writeFile(path.join(tempDir, "big.log"), lines.join("\r\n"));
        const matches = await searchLogs({
          logsDir: tempDir,
          pattern: "fatal",
          limit: 10,
        });
        assert.deepStrictEqual(matches, [
          { file: "big.log", line: 49999, text: "FATAL: disk full" },
        ]);
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "searchLogs reads files through streams, not readFile",
    async () => {
      const source = await fsp.readFile(
        new URL("../scripts/search_logs.js", import.meta.url),
        "utf8",
      );
      assert.match(source, /createReadStream/);
      assert.doesNotMatch(source, /fs\.readFile\(/);
    },
  );
});

test("github-ci skill - every script prints --help, including through the .agents symlink", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const fsp = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const scriptsDir = fileURLToPath(new URL("../scripts/", import.meta.url));
  const repoRoot = path.resolve(scriptsDir, "..", "..", "..", "..");
  const agentsScriptsDir = path.join(
    repoRoot,
    ".agents",
    "skills",
    "github-ci",
    "scripts",
  );
  let hasAgents = false;
  try {
    await fsp.access(agentsScriptsDir);
    hasAgents = true;
  } catch {
    hasAgents = false;
  }
  const scripts = (await fsp.readdir(scriptsDir)).filter((f) =>
    f.endsWith(".js"),
  );
  for (const script of scripts) {
    for (const flag of ["--help", "-h"]) {
      await t.test(`${script} ${flag}`, () => {
        const out = execFileSync(
          process.execPath,
          [path.join(scriptsDir, script), flag],
          { encoding: "utf8" },
        );
        assert.match(out, /Usage:/);
        if (hasAgents) {
          const viaLink = execFileSync(
            process.execPath,
            [path.join(agentsScriptsDir, script), flag],
            {
              encoding: "utf8",
            },
          );
          assert.match(viaLink, /Usage:/);
        }
      });
    }
  }
});

test("github-ci skill - audit fixes (failure pattern, download flags, strict parsing)", async (t) => {
  const fsp = await import("node:fs/promises");
  const os = await import("node:os");
  const { DEFAULT_FAILURE_PATTERN, requireRunStatus } =
    await import("../scripts/utils.js");
  const { MAX_JOB_FILE_NAME_LENGTH } =
    await import("../scripts/download_logs.js");

  await t.test(
    "DEFAULT_FAILURE_PATTERN matches multi-digit exit codes, failed, and timed out",
    () => {
      for (const line of [
        "Process completed with exit code 127.",
        "exit code 10",
        "exit status 2",
        "build failed",
        "FAILED tests",
        "The job timed out",
        'cannot find package "x"',
        "panic: runtime error",
        "##[error]Something broke",
        "Unhandled exception",
      ]) {
        assert.ok(DEFAULT_FAILURE_PATTERN.test(line), line);
      }
      for (const line of [
        "exit code 0",
        "all tests passed",
        "Downloading action",
      ]) {
        assert.ok(!DEFAULT_FAILURE_PATTERN.test(line), line);
      }
    },
  );

  await t.test(
    "getFailedLog and searchLogs use the shared failure pattern",
    async () => {
      const mockOctokit = {
        paginate: async () => [{ id: 1, name: "job", conclusion: "failure" }],
        rest: {
          actions: {
            getWorkflowRun: async () => ({ data: { id: 9 } }),
            downloadJobLogsForWorkflowRun: async () => ({
              data: "step ok\nProcess completed with exit code 127.\nbuild failed\n",
            }),
          },
        },
      };
      const { failedJobs } = await getFailedLog({
        octokit: mockOctokit,
        owner: "o",
        repo: "r",
        runId: 9,
      });
      assert.deepStrictEqual(failedJobs[0].errorLines, [
        "Process completed with exit code 127.",
        "build failed",
      ]);

      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "ci-pattern-"));
      try {
        await fsp.writeFile(
          path.join(dir, "a.log"),
          "ok\nThe operation timed out\nFAILED tests\n",
        );
        const matches = await searchLogs({ logsDir: dir });
        assert.deepStrictEqual(
          matches.map((m) => m.line),
          [2, 3],
        );
      } finally {
        await fsp.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "getFailedLog marks jobs whose logs are unavailable",
    async () => {
      const mockOctokit = {
        paginate: async () => [{ id: 1, name: "job", conclusion: "failure" }],
        rest: {
          actions: {
            getWorkflowRun: async () => ({ data: { id: 9 } }),
            downloadJobLogsForWorkflowRun: async () => {
              const err = new Error("gone");
              err.status = 410;
              throw err;
            },
          },
        },
      };
      const { failedJobs } = await getFailedLog({
        octokit: mockOctokit,
        owner: "o",
        repo: "r",
        runId: 9,
      });
      assert.strictEqual(failedJobs[0].logsUnavailable, true);
      assert.deepStrictEqual(failedJobs[0].errorLines, []);
    },
  );

  await t.test(
    "getFailedLog and downloadLogs throw a descriptive error for an invalid runId",
    async () => {
      const octokit = { rest: { actions: {} } };
      for (const runId of [undefined, "abc", "12abc", 0, -1]) {
        await assert.rejects(
          getFailedLog({ octokit, owner: "o", repo: "r", runId }),
          /Invalid workflow run ID/,
        );
        await assert.rejects(
          downloadLogs({
            octokit,
            owner: "o",
            repo: "r",
            runId,
            outputDir: "/nonexistent",
          }),
          /Invalid workflow run ID/,
        );
      }
    },
  );

  await t.test(
    "downloadLogs defaults outputDir to /tmp/ci-logs-<run_id>",
    async (tc) => {
      const mkdirCalls = [];
      tc.mock.method(fsp.default, "mkdir", async (dir) => {
        mkdirCalls.push(dir);
      });
      const octokit = {
        paginate: async () => [],
        rest: { actions: { listJobsForWorkflowRun: () => {} } },
      };
      const result = await downloadLogs({
        octokit,
        owner: "o",
        repo: "r",
        runId: "#77",
      });
      assert.strictEqual(result.outputDir, "/tmp/ci-logs-77");
      assert.deepStrictEqual(mkdirCalls, ["/tmp/ci-logs-77"]);
    },
  );

  await t.test(
    "safeJobFileName truncates to 100 characters to prevent ENAMETOOLONG errors",
    () => {
      const name = safeJobFileName({ id: 1, name: "x".repeat(400) });
      assert.strictEqual(name.length, MAX_JOB_FILE_NAME_LENGTH);
      assert.strictEqual(MAX_JOB_FILE_NAME_LENGTH, 100);
    },
  );

  await t.test(
    "parseDownloadArgs accepts -r/--run/--run-id and rejects bad input",
    () => {
      const expected = {
        runId: 123,
        outputDir: "/tmp/ci-logs-123",
        failedOnly: false,
      };
      for (const args of [
        ["-r", "123"],
        ["--run", "123"],
        ["--run-id", "#123"],
        ["--run=123"],
        ["--run-id=123"],
      ]) {
        assert.deepStrictEqual(
          parseDownloadArgs(args),
          expected,
          args.join(" "),
        );
      }
      assert.deepStrictEqual(parseDownloadArgs(["-r", "5", "out"]), {
        runId: 5,
        outputDir: "out",
        failedOnly: false,
      });
      assert.deepStrictEqual(parseDownloadArgs(["./2024-logs"]), {
        runId: null,
        outputDir: "./2024-logs",
        failedOnly: false,
      });
      assert.throws(
        () => parseDownloadArgs(["123abc"]),
        /Invalid value for run_id/,
      );
      assert.throws(
        () => parseDownloadArgs(["--run=abc"]),
        /Invalid value for --run/,
      );
      assert.throws(() => parseDownloadArgs(["-r"]), /Missing value for -r/);
      assert.throws(
        () => parseDownloadArgs(["1", "--output="]),
        /Missing value for --output/,
      );
      assert.throws(
        () => parseDownloadArgs(["1", "-o="]),
        /Missing value for -o/,
      );
      assert.throws(
        () => parseDownloadArgs(["-o", "-f"]),
        /Missing value for -o/,
      );
      assert.throws(
        () => parseDownloadArgs(["--failed"]),
        /Unknown option: --failed/,
      );
      assert.throws(
        () => parseDownloadArgs(["1", "out", "extra"]),
        /Unexpected argument: extra/,
      );
      assert.throws(
        () => parseDownloadArgs(["1", "-r", "2"]),
        /Conflicting run IDs/,
      );
    },
  );

  await t.test(
    "parseRunArgs rejects non-numeric limits, missing values, unknown flags and statuses",
    () => {
      assert.throws(
        () => parseRunArgs(["-n", "10abc"]),
        /Invalid value for -n/,
      );
      assert.throws(() => parseRunArgs(["-n", "abc"]), /Invalid value for -n/);
      assert.throws(
        () => parseRunArgs(["--limit=0"]),
        /Invalid value for --limit/,
      );
      assert.throws(() => parseRunArgs(["-n"]), /Missing value for -n/);
      assert.throws(
        () => parseRunArgs(["--branch="]),
        /Missing value for --branch/,
      );
      assert.throws(() => parseRunArgs(["-b="]), /Missing value for -b/);
      assert.throws(
        () => parseRunArgs(["-b", "-n", "5"]),
        /Missing value for -b/,
      );
      assert.throws(
        () => parseRunArgs(["--brnach", "main"]),
        /Unknown option: --brnach/,
      );
      assert.throws(
        () => parseRunArgs(["-s", "failed"]),
        /Invalid status 'failed'/,
      );
      assert.throws(
        () => parseRunArgs(["main", "dev"]),
        /Unexpected argument: dev/,
      );
      assert.deepStrictEqual(parseRunArgs(["-s", "startup_failure"]), {
        branchTarget: "current",
        limit: 10,
        status: "startup_failure",
      });
      assert.strictEqual(requireRunStatus("timed_out"), "timed_out");
    },
  );

  await t.test(
    "findFailedRuns rejects an unknown status before calling the API",
    async () => {
      let called = false;
      const octokit = {
        rest: {
          actions: {
            listWorkflowRunsForRepo: async () => {
              called = true;
              return { data: { workflow_runs: [] } };
            },
          },
        },
      };
      await assert.rejects(
        findFailedRuns({ octokit, owner: "o", repo: "r", status: "failed" }),
        /Invalid status/,
      );
      assert.strictEqual(called, false);
    },
  );

  await t.test(
    "parseFailedLogArgs rejects unknown flags, missing values and extra positionals",
    () => {
      assert.throws(
        () => parseFailedLogArgs(["--brnach", "main"]),
        /Unknown option: --brnach/,
      );
      assert.throws(() => parseFailedLogArgs(["-b"]), /Missing value for -b/);
      assert.throws(
        () => parseFailedLogArgs(["--branch="]),
        /Missing value for --branch/,
      );
      assert.throws(
        () => parseFailedLogArgs(["-r", "--branch", "main"]),
        /Missing value for -r/,
      );
      assert.throws(
        () => parseFailedLogArgs(["main", "dev"]),
        /Unexpected argument: dev/,
      );
      assert.deepStrictEqual(parseFailedLogArgs(["current"]), {
        runId: null,
        targetBranch: undefined,
      });
    },
  );

  await t.test(
    "parseSearchArgs supports -- before a dash pattern and is strict",
    () => {
      assert.deepStrictEqual(parseSearchArgs(["--", "/tmp/logs", "--- FAIL"]), {
        logsDir: "/tmp/logs",
        pattern: "--- FAIL",
        limit: 100,
      });
      assert.deepStrictEqual(
        parseSearchArgs(["-n", "5", "/tmp/logs", "--", "-x"]),
        {
          logsDir: "/tmp/logs",
          pattern: "-x",
          limit: 5,
        },
      );
      assert.throws(
        () => parseSearchArgs(["/tmp/logs", "--- FAIL"]),
        /Unknown option: --- FAIL/,
      );
      assert.throws(
        () => parseSearchArgs(["-n", "10abc", "/tmp/logs"]),
        /Invalid value for -n/,
      );
      assert.throws(() => parseSearchArgs(["-n"]), /Missing value for -n/);
      assert.throws(
        () => parseSearchArgs(["/tmp/logs", "a", "b"]),
        /Unexpected argument: b/,
      );
    },
  );
});
