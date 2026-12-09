import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  getOctokit,
  getRepoDetails,
  isGraphqlAuthError,
  parseAuthArgs,
  parseIssueRef,
  parseRepoSpec,
  sys,
} from "../scripts/auth.js";
import {
  buildSearchQuery,
  formatDate,
  formatIssueList,
  listIssues,
  parseListArgs,
  summarizeIssue,
} from "../scripts/list_issues.js";
import {
  cleanBody,
  fetchRelated,
  formatIssue,
  parseReadArgs,
  readIssue,
} from "../scripts/read_issue.js";

function withEnv(vars, fn) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = vars[key];
    }
  }
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

function rawIssue(overrides = {}) {
  return {
    number: 1,
    title: "Example issue",
    state: "open",
    state_reason: null,
    user: { login: "reporter" },
    author_association: "MEMBER",
    labels: [{ name: "bug" }],
    assignees: [{ login: "maintainer" }],
    milestone: { title: "v1.0" },
    comments: 0,
    created_at: "2026-01-02T03:04:05Z",
    updated_at: "2026-01-03T03:04:05Z",
    closed_at: null,
    html_url: "https://github.com/o/r/issues/1",
    body: "Body text",
    ...overrides,
  };
}

test("github-issues skill - auth helpers", async (t) => {
  await t.test(
    "parseRepoSpec parses owner/repo and rejects invalid input",
    () => {
      assert.deepStrictEqual(parseRepoSpec("rancher/terraform-provider-file"), {
        owner: "rancher",
        repo: "terraform-provider-file",
      });
      assert.deepStrictEqual(parseRepoSpec("o/r.git"), {
        owner: "o",
        repo: "r",
      });
      assert.strictEqual(parseRepoSpec("invalid"), null);
      assert.strictEqual(parseRepoSpec("a/b/c"), null);
      assert.strictEqual(parseRepoSpec(undefined), null);
    },
  );

  await t.test(
    "getRepoDetails prefers explicit override over environment",
    async () => {
      await withEnv({ GH_REPO: "env-org/env-repo" }, async () => {
        assert.deepStrictEqual(await getRepoDetails("cli-org/cli-repo"), {
          owner: "cli-org",
          repo: "cli-repo",
        });
        assert.deepStrictEqual(await getRepoDetails(), {
          owner: "env-org",
          repo: "env-repo",
        });
      });
    },
  );

  await t.test("getRepoDetails throws on malformed override", async () => {
    await assert.rejects(
      () => getRepoDetails("not-a-repo"),
      /Invalid repository/,
    );
  });

  await t.test(
    "getRepoDetails prefers upstream remote when env is unset",
    async (tt) => {
      tt.mock.method(sys, "execFileAsync", async (cmd, args) => {
        if (cmd === "git" && args[0] === "remote" && args[2] === "upstream") {
          return { stdout: "git@github.com:upstream-org/upstream-repo.git\n" };
        }
        if (cmd === "git" && args[0] === "remote" && args[2] === "origin") {
          return { stdout: "https://github.com/fork-user/upstream-repo.git\n" };
        }
        throw new Error("unexpected");
      });
      await withEnv(
        { GH_REPO: undefined, GITHUB_REPOSITORY: undefined },
        async () => {
          assert.deepStrictEqual(await getRepoDetails(), {
            owner: "upstream-org",
            repo: "upstream-repo",
          });
        },
      );
    },
  );

  await t.test(
    "parseIssueRef handles numbers, cross-repo refs, and URLs",
    () => {
      assert.deepStrictEqual(parseIssueRef("42"), { number: 42 });
      assert.deepStrictEqual(parseIssueRef("#42"), { number: 42 });
      assert.deepStrictEqual(parseIssueRef(42), { number: 42 });
      assert.deepStrictEqual(parseIssueRef("acme/repo#7"), {
        owner: "acme",
        repo: "repo",
        number: 7,
      });
      assert.deepStrictEqual(
        parseIssueRef("https://github.com/acme/repo/issues/9"),
        {
          owner: "acme",
          repo: "repo",
          number: 9,
        },
      );
      assert.deepStrictEqual(
        parseIssueRef("https://github.com/acme/repo/pull/10#issuecomment-1"),
        {
          owner: "acme",
          repo: "repo",
          number: 10,
        },
      );
      assert.throws(() => parseIssueRef(""), /required/);
      assert.throws(() => parseIssueRef("abc"), /Invalid issue reference/);
    },
  );

  await t.test(
    "parseIssueRef rejects issue number zero and zero-padded numbers",
    () => {
      for (const bad of [
        "0",
        "#0",
        0,
        "007",
        "acme/repo#0",
        "https://github.com/acme/repo/issues/0",
      ]) {
        assert.throws(
          () => parseIssueRef(bad),
          /Invalid issue reference/,
          `expected ${String(bad)} to be rejected`,
        );
      }
    },
  );

  await t.test(
    "getOctokit falls back to the gh token for GraphQL HTTP and payload auth errors",
    async () => {
      for (const mode of ["http401", "payload"]) {
        const seen = [];
        const originalFetch = globalThis.fetch;
        const originalExec = sys.execFileAsync;
        sys.execFileAsync = async () => ({ stdout: "good-gh-token\n" });
        globalThis.fetch = async (url, init) => {
          const auth = new globalThis.Headers(init.headers).get(
            "authorization",
          );
          seen.push(auth);
          let status = 200;
          let body = { data: { viewer: { login: "me" } } };
          if (auth !== "token good-gh-token") {
            if (mode === "http401") {
              status = 401;
              body = { message: "Bad credentials" };
            } else {
              body = {
                data: null,
                errors: [
                  {
                    type: "FORBIDDEN",
                    message: "Resource protected by SAML enforcement.",
                  },
                ],
              };
            }
          }
          return new globalThis.Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          });
        };
        try {
          await withEnv(
            { GITHUB_TOKEN: "bad-env-token", GH_TOKEN: undefined },
            async () => {
              const octokit = await getOctokit();
              assert.deepStrictEqual(
                await octokit.graphql("query { viewer { login } }"),
                { viewer: { login: "me" } },
              );
            },
          );
          assert.deepStrictEqual(
            seen,
            ["token bad-env-token", "token good-gh-token"],
            mode,
          );
        } finally {
          globalThis.fetch = originalFetch;
          sys.execFileAsync = originalExec;
        }
      }
    },
  );

  await t.test(
    "isGraphqlAuthError only matches authorization payload errors",
    () => {
      assert.strictEqual(
        isGraphqlAuthError({
          name: "GraphqlResponseError",
          errors: [{ type: "FORBIDDEN" }],
        }),
        true,
      );
      assert.strictEqual(
        isGraphqlAuthError({
          name: "GraphqlResponseError",
          errors: [{ type: "NOT_FOUND" }],
        }),
        false,
      );
      assert.strictEqual(isGraphqlAuthError(new Error("boom")), false);
    },
  );

  await t.test("parseAuthArgs accepts -R, --repo, and --repo=", () => {
    assert.deepStrictEqual(parseAuthArgs(["-R", "acme/repo"]), {
      repo: "acme/repo",
      help: false,
    });
    assert.deepStrictEqual(parseAuthArgs(["--repo", "acme/repo"]), {
      repo: "acme/repo",
      help: false,
    });
    assert.deepStrictEqual(parseAuthArgs(["--repo=acme/repo"]), {
      repo: "acme/repo",
      help: false,
    });
    assert.deepStrictEqual(parseAuthArgs(["-h"]), {
      repo: undefined,
      help: true,
    });
    assert.throws(() => parseAuthArgs(["--bogus"]), /Unknown option/);
  });

  await t.test(
    "parseIssueRef rejects URLs on other hosts or with trailing garbage",
    () => {
      assert.deepStrictEqual(
        parseIssueRef("https://www.github.com/acme/repo/issues/9?x=1"),
        {
          owner: "acme",
          repo: "repo",
          number: 9,
        },
      );
      assert.throws(
        () =>
          parseIssueRef("https://not.example/github.com/acme/repo/issues/9"),
        /Invalid issue reference/,
      );
      assert.throws(
        () => parseIssueRef("https://evilgithub.com/acme/repo/issues/9"),
        /Invalid issue reference/,
      );
      assert.throws(
        () => parseIssueRef("see github.com/acme/repo/issues/9"),
        /Invalid issue reference/,
      );
      assert.throws(
        () => parseIssueRef("https://github.com/acme/repo/issues/9abc"),
        /Invalid issue reference/,
      );
    },
  );
});

test("github-issues skill - list_issues", async (t) => {
  await t.test("parseListArgs applies defaults", () => {
    const opts = parseListArgs([]);
    assert.strictEqual(opts.state, "open");
    assert.strictEqual(opts.sort, "created");
    assert.strictEqual(opts.direction, "desc");
    assert.strictEqual(opts.limit, 30);
    assert.deepStrictEqual(opts.labels, []);
    assert.strictEqual(opts.search, undefined);
    assert.strictEqual(opts.includePrs, false);
    assert.strictEqual(opts.json, false);
  });

  await t.test(
    "parseListArgs merges repeated and comma-separated labels and positional search terms",
    () => {
      const opts = parseListArgs([
        "-l",
        "bug,help wanted",
        "--label",
        "p1",
        "crash",
        "on",
        "apply",
        "-n",
        "5",
      ]);
      assert.deepStrictEqual(opts.labels, ["bug", "help wanted", "p1"]);
      assert.strictEqual(opts.search, "crash on apply");
      assert.strictEqual(opts.limit, 5);
    },
  );

  await t.test("parseListArgs validates enumerations and limits", () => {
    assert.throws(
      () => parseListArgs(["--state", "merged"]),
      /Invalid --state/,
    );
    assert.throws(() => parseListArgs(["--sort", "votes"]), /Invalid --sort/);
    assert.throws(
      () => parseListArgs(["--direction", "up"]),
      /Invalid --direction/,
    );
    assert.throws(() => parseListArgs(["--limit", "0"]), /Invalid --limit/);
    assert.throws(() => parseListArgs(["--limit", "5x"]), /Invalid --limit/);
    assert.throws(() => parseListArgs(["--unknown"]), /Unknown option/);
  });

  await t.test("buildSearchQuery composes qualifiers", () => {
    const q = buildSearchQuery({
      owner: "o",
      repo: "r",
      options: {
        state: "closed",
        labels: ["bug", "help wanted"],
        assignee: "none",
        author: "reporter",
        mentioned: "maintainer",
        milestone: "v1.0",
        search: "timeout",
      },
    });
    assert.strictEqual(
      q,
      'repo:o/r is:issue is:closed label:"bug" label:"help wanted" no:assignee author:reporter mentions:maintainer milestone:"v1.0" timeout',
    );
  });

  await t.test(
    "buildSearchQuery handles include-prs, any assignee, and state all",
    () => {
      const q = buildSearchQuery({
        owner: "o",
        repo: "r",
        options: {
          state: "all",
          includePrs: true,
          assignee: "*",
          milestone: "*",
          search: "x",
        },
      });
      assert.strictEqual(
        q,
        "repo:o/r (is:issue OR is:pr) -no:assignee -no:milestone x",
      );
    },
  );

  await t.test(
    "listIssues filters pull requests, maps filters, and paginates to the limit",
    async () => {
      const calls = [];
      const page1 = Array.from({ length: 100 }, (_, i) =>
        rawIssue({
          number: i + 1,
          pull_request: i % 2 === 0 ? { url: "x" } : undefined,
        }),
      );
      const page2 = [rawIssue({ number: 200 }), rawIssue({ number: 201 })];
      const octokit = {
        rest: {
          issues: {
            listForRepo: async (params) => {
              calls.push(params);
              return { data: params.page === 1 ? page1 : page2 };
            },
          },
        },
      };
      const options = parseListArgs([
        "-n",
        "52",
        "-l",
        "bug",
        "--author",
        "reporter",
        "-a",
        "maintainer",
        "-m",
        "3",
      ]);
      const result = await listIssues({
        octokit,
        owner: "o",
        repo: "r",
        options,
      });

      assert.strictEqual(result.mode, "list");
      assert.strictEqual(result.issues.length, 52);
      assert.ok(result.issues.every((i) => !i.pull_request));
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(calls[0].per_page, 100);
      assert.strictEqual(calls[0].labels, "bug");
      assert.strictEqual(calls[0].creator, "reporter");
      assert.strictEqual(calls[0].assignee, "maintainer");
      assert.strictEqual(calls[0].milestone, "3");
      assert.strictEqual(calls[0].state, "open");
    },
  );

  await t.test("listIssues resolves milestone titles to numbers", async () => {
    let captured;
    const octokit = {
      rest: {
        issues: {
          listMilestones: async () => ({
            data: [{ title: "v1.2.0", number: 12 }],
          }),
          listForRepo: async (params) => {
            captured = params;
            return { data: [] };
          },
        },
      },
    };
    await listIssues({
      octokit,
      owner: "o",
      repo: "r",
      options: parseListArgs(["-m", "V1.2.0"]),
    });
    assert.strictEqual(captured.milestone, 12);

    await assert.rejects(
      () =>
        listIssues({
          octokit,
          owner: "o",
          repo: "r",
          options: parseListArgs(["-m", "missing"]),
        }),
      /Milestone 'missing' not found/,
    );
  });

  await t.test(
    "listIssues paginates milestones to resolve titles beyond the first page",
    async () => {
      const pages = [];
      let captured;
      const firstPage = Array.from({ length: 100 }, (_, i) => ({
        title: `m${i}`,
        number: i + 1,
      }));
      const octokit = {
        rest: {
          issues: {
            listMilestones: async (params) => {
              pages.push(params.page);
              return {
                data:
                  params.page === 1
                    ? firstPage
                    : [{ title: "Late", number: 250 }],
              };
            },
            listForRepo: async (params) => {
              captured = params;
              return { data: [] };
            },
          },
        },
      };
      await listIssues({
        octokit,
        owner: "o",
        repo: "r",
        options: parseListArgs(["-m", "late"]),
      });
      assert.strictEqual(captured.milestone, 250);
      assert.deepStrictEqual(pages, [1, 2]);
    },
  );

  await t.test(
    "listIssues uses the search API with advanced search when a query is provided",
    async () => {
      let captured;
      const octokit = {
        rest: {
          search: {
            issuesAndPullRequests: async (params) => {
              captured = params;
              return {
                data: { total_count: 99, items: [rawIssue({ number: 5 })] },
              };
            },
          },
        },
      };
      const result = await listIssues({
        octokit,
        owner: "o",
        repo: "r",
        options: parseListArgs([
          "flaky",
          "test",
          "--sort",
          "updated",
          "-n",
          "10",
        ]),
      });
      assert.strictEqual(result.mode, "search");
      assert.strictEqual(result.totalCount, 99);
      assert.strictEqual(result.issues.length, 1);
      assert.strictEqual(captured.q, "repo:o/r is:issue is:open flaky test");
      assert.strictEqual(captured.sort, "updated");
      assert.strictEqual(captured.per_page, 10);
      assert.strictEqual(captured.advanced_search, "true");
    },
  );

  await t.test(
    "summarizeIssue and formatIssueList render compact output",
    () => {
      const summary = summarizeIssue(rawIssue({ comments: 4 }));
      assert.deepStrictEqual(summary.labels, ["bug"]);
      assert.deepStrictEqual(summary.assignees, ["maintainer"]);
      assert.strictEqual(summary.milestone, "v1.0");
      assert.strictEqual(summary.is_pull_request, false);

      const pr = summarizeIssue(
        rawIssue({
          number: 2,
          state: "closed",
          pull_request: { merged_at: "2026-01-01" },
        }),
      );
      const text = formatIssueList([summary, pr]);
      assert.match(text, /#1 {2}\[OPEN\] {2}Example issue/);
      assert.match(
        text,
        /labels: bug \| author: @reporter \| assignees: @maintainer \| milestone: v1.0 \| comments: 4/,
      );
      assert.match(text, /#2 {2}\[MERGED PR\]/);
    },
  );

  await t.test(
    "formatDate formats ISO timestamps and tolerates empty values",
    () => {
      assert.strictEqual(
        formatDate("2026-01-02T03:04:05Z"),
        "2026-01-02 03:04 UTC",
      );
      assert.strictEqual(formatDate(null), "");
    },
  );
});

test("github-issues skill - read_issue", async (t) => {
  await t.test("parseReadArgs parses options and validates input", () => {
    const opts = parseReadArgs([
      "#12",
      "--related",
      "--last",
      "3",
      "--no-comments",
      "--json",
      "-R",
      "o/r",
    ]);
    assert.strictEqual(opts.target, "#12");
    assert.strictEqual(opts.related, true);
    assert.strictEqual(opts.last, 3);
    assert.strictEqual(opts.includeComments, false);
    assert.strictEqual(opts.json, true);
    assert.strictEqual(opts.repo, "o/r");
    assert.throws(
      () => parseReadArgs(["1", "--last", "-1"]),
      /Invalid --last|argument/,
    );
    assert.throws(() => parseReadArgs(["1", "2"]), /single issue reference/);
  });

  await t.test("cleanBody strips HTML comments unless raw", () => {
    const body =
      "Intro\r\n<!-- template hint\r\nmultiline -->\r\n\r\n\r\nDetails  \r\n";
    assert.strictEqual(cleanBody(body), "Intro\n\nDetails");
    assert.strictEqual(
      cleanBody(body, true),
      "Intro\n<!-- template hint\nmultiline -->\n\n\nDetails  \n",
    );
    assert.strictEqual(cleanBody(null), "");
  });

  await t.test(
    "readIssue fetches only the trailing comment page for --last",
    async () => {
      const all = Array.from({ length: 150 }, (_, i) => ({
        id: i + 1,
        user: { login: `user${i}` },
        author_association: "NONE",
        created_at: "2026-01-01T00:00:00Z",
        body: `comment ${i + 1}`,
      }));
      const pages = [];
      const octokit = {
        rest: {
          issues: {
            get: async () => ({
              data: rawIssue({
                comments: 150,
                reactions: { "+1": 3, heart: 1, laugh: 0 },
              }),
            }),
            listComments: async ({ page, per_page: perPage }) => {
              pages.push(page);
              return { data: all.slice((page - 1) * perPage, page * perPage) };
            },
          },
        },
      };
      const result = await readIssue({
        octokit,
        owner: "o",
        repo: "r",
        number: 1,
        last: 2,
      });
      assert.deepStrictEqual(pages, [2]);
      assert.strictEqual(result.totalComments, 150);
      assert.deepStrictEqual(
        result.comments.map((c) => c.body),
        ["comment 149", "comment 150"],
      );
      assert.deepStrictEqual(result.reactions, { "👍": 3, "❤️": 1 });
      assert.strictEqual(result.issue.repository, "o/r");
      assert.strictEqual(result.related, null);

      const text = formatIssue(result);
      assert.match(text, /=== Issue #1: Example issue ===/);
      assert.match(text, /--- Comments \(showing last 2 of 150\) ---/);
      assert.match(
        text,
        /\[Comment #150\] @user149 on 2026-01-01 00:00 UTC:\ncomment 150/,
      );
      assert.match(text, /Reactions: {2}👍 3 {2}❤️ 1/);
    },
  );

  await t.test(
    "readIssue --last handles page boundaries, stale counts, and deletions",
    async () => {
      const makeComments = (n) =>
        Array.from({ length: n }, (_, i) => ({
          id: i + 1,
          user: { login: "u" },
          body: `comment ${i + 1}`,
        }));
      const run = async ({ reported, actual, last }) => {
        const all = makeComments(actual);
        const pages = [];
        const octokit = {
          rest: {
            issues: {
              get: async () => ({ data: rawIssue({ comments: reported }) }),
              listComments: async ({ page, per_page: perPage }) => {
                pages.push(page);
                return {
                  data: all.slice((page - 1) * perPage, page * perPage),
                };
              },
            },
          },
        };
        const result = await readIssue({
          octokit,
          owner: "o",
          repo: "r",
          number: 1,
          last,
        });
        return { pages, result, bodies: result.comments.map((c) => c.body) };
      };

      const spanning = await run({ reported: 250, actual: 250, last: 60 });
      assert.deepStrictEqual(spanning.pages, [2, 3]);
      assert.strictEqual(spanning.bodies.length, 60);
      assert.strictEqual(spanning.bodies[0], "comment 191");
      assert.strictEqual(spanning.result.totalComments, 250);

      const stale = await run({ reported: 150, actual: 210, last: 2 });
      assert.deepStrictEqual(stale.pages, [2, 3]);
      assert.deepStrictEqual(stale.bodies, ["comment 209", "comment 210"]);
      assert.strictEqual(stale.result.totalComments, 210);

      const deleted = await run({ reported: 150, actual: 100, last: 2 });
      assert.deepStrictEqual(deleted.pages, [2, 1, 2]);
      assert.deepStrictEqual(deleted.bodies, ["comment 99", "comment 100"]);
      assert.strictEqual(deleted.result.totalComments, 100);

      const full = await run({ reported: 150, actual: 150, last: undefined });
      assert.deepStrictEqual(full.pages, [1, 2]);
      assert.strictEqual(full.bodies.length, 150);
    },
  );

  await t.test(
    "readIssue skips comment requests when disabled or empty",
    async () => {
      let listed = false;
      const octokit = {
        rest: {
          issues: {
            get: async () => ({ data: rawIssue({ comments: 4 }) }),
            listComments: async () => {
              listed = true;
              return { data: [] };
            },
          },
        },
      };
      const result = await readIssue({
        octokit,
        owner: "o",
        repo: "r",
        number: 1,
        includeComments: false,
      });
      assert.strictEqual(listed, false);
      assert.strictEqual(result.totalComments, 4);
      assert.match(
        formatIssue(result),
        /Comments omitted; rerun without --no-comments/,
      );
    },
  );

  await t.test(
    "readIssue and fetchRelated report REST page-limit truncation",
    async () => {
      const fullPage = (page) =>
        Array.from({ length: 100 }, (_, i) => ({
          id: (page - 1) * 100 + i + 1,
          user: { login: "u" },
          body: "c",
        }));
      const octokit = {
        graphql: async () => ({ repository: { issue: {} } }),
        rest: {
          issues: {
            get: async () => ({ data: rawIssue({ comments: 9999 }) }),
            listComments: async ({ page }) => ({ data: fullPage(page) }),
            listEventsForTimeline: async () => ({
              data: Array.from({ length: 100 }, () => ({ event: "labeled" })),
            }),
          },
        },
      };

      const result = await readIssue({
        octokit,
        owner: "o",
        repo: "r",
        number: 1,
        related: true,
      });
      assert.strictEqual(result.comments.length, 5000);
      assert.deepStrictEqual(result.warnings, [
        "Stopped after 5000 comments (page limit reached); the list may be incomplete.",
      ]);
      assert.strictEqual(result.related.errors.length, 1);
      assert.match(
        result.related.errors[0],
        /Stopped after 5000 timeline events .*Cross-references and commits/,
      );
      assert.match(
        formatIssue(result),
        /--- Comments \(5000\) ---\n⚠️ {2}Stopped after 5000 comments/,
      );

      const tail = await readIssue({
        octokit,
        owner: "o",
        repo: "r",
        number: 1,
        last: 3,
      });
      assert.strictEqual(tail.warnings.length, 1);
      assert.match(tail.warnings[0], /page limit reached/);

      const complete = await readIssue({
        octokit: {
          rest: {
            issues: {
              get: octokit.rest.issues.get,
              listComments: async () => ({ data: [] }),
            },
          },
        },
        owner: "o",
        repo: "r",
        number: 1,
      });
      assert.deepStrictEqual(complete.warnings, []);
    },
  );

  await t.test(
    "formatIssue warns for pull requests and shows closed state reason",
    () => {
      const text = formatIssue({
        issue: {
          repository: "o/r",
          ...summarizeIssue(
            rawIssue({
              state: "closed",
              state_reason: "completed",
              pull_request: {},
            }),
          ),
        },
        body: "",
        reactions: {},
        closedBy: "maintainer",
        comments: [],
        totalComments: 0,
        related: null,
      });
      assert.match(text, /is a pull request\. Use the github-pr skill/);
      assert.match(text, /State: {6}CLOSED \(completed\) by @maintainer/);
      assert.match(text, /\(No description provided\)/);
      assert.match(text, /No comments\./);
    },
  );

  await t.test(
    "fetchRelated combines GraphQL relationships and timeline events",
    async () => {
      const octokit = {
        graphql: async () => ({
          repository: {
            issue: {
              parent: {
                number: 1,
                title: "Epic",
                state: "OPEN",
                url: "u1",
                repository: { nameWithOwner: "o/r" },
              },
              subIssues: {
                nodes: [
                  {
                    number: 3,
                    title: "Child",
                    state: "CLOSED",
                    url: "u3",
                    repository: { nameWithOwner: "o/r" },
                  },
                ],
              },
              closedByPullRequestsReferences: {
                nodes: [
                  {
                    number: 4,
                    title: "Fix",
                    state: "MERGED",
                    url: "u4",
                    repository: { nameWithOwner: "o/r" },
                  },
                ],
              },
            },
          },
        }),
        rest: {
          issues: {
            listEventsForTimeline: async () => ({
              data: [
                {
                  event: "cross-referenced",
                  actor: { login: "a" },
                  source: {
                    issue: {
                      number: 8,
                      title: "Other",
                      state: "closed",
                      html_url: "u8",
                      pull_request: { merged_at: "2026-01-01" },
                      repository: { full_name: "x/y" },
                    },
                  },
                },
                {
                  event: "cross-referenced",
                  source: {
                    issue: {
                      number: 8,
                      title: "Other",
                      repository: { full_name: "x/y" },
                    },
                  },
                },
                {
                  event: "referenced",
                  commit_id: "abc123",
                  actor: { login: "b" },
                },
                { event: "closed", commit_id: "def456" },
                { event: "labeled" },
              ],
            }),
          },
        },
      };
      const related = await fetchRelated({
        octokit,
        owner: "o",
        repo: "r",
        number: 2,
      });
      assert.strictEqual(related.parent.number, 1);
      assert.strictEqual(related.subIssues[0].state, "closed");
      assert.strictEqual(related.linkedPullRequests[0].state, "merged");
      assert.strictEqual(related.crossReferences.length, 1);
      assert.deepStrictEqual(
        {
          repository: related.crossReferences[0].repository,
          state: related.crossReferences[0].state,
          is_pull_request: related.crossReferences[0].is_pull_request,
        },
        { repository: "x/y", state: "merged", is_pull_request: true },
      );
      assert.strictEqual(related.referencingCommits[0].sha, "abc123");
      assert.strictEqual(related.closedByCommit.sha, "def456");
      assert.deepStrictEqual(related.errors, []);

      const text = formatIssue({
        issue: {
          repository: "o/r",
          ...summarizeIssue(rawIssue({ number: 2 })),
        },
        body: "b",
        reactions: {},
        closedBy: null,
        comments: [],
        totalComments: 0,
        related,
      });
      assert.match(text, /Parent issue:\n {2}- #1 \[OPEN\] Epic/);
      assert.match(
        text,
        /Linked pull requests \(1\):\n {2}- PR #4 \[MERGED\] Fix/,
      );
      assert.match(
        text,
        /Referenced from \(1\):\n {2}- PR x\/y#8 \[MERGED\] Other/,
      );
      assert.match(text, /Closed by commit: def456/);
    },
  );

  await t.test(
    "fetchRelated follows GraphQL cursors for sub-issues and linked PRs",
    async () => {
      const ref = (n) => ({
        number: n,
        title: `T${n}`,
        state: "OPEN",
        url: `u${n}`,
        repository: { nameWithOwner: "o/r" },
      });
      const calls = [];
      const octokit = {
        graphql: async (query, vars) => {
          calls.push(vars);
          if (vars.subIssuesAfter === "S1") {
            return {
              repository: {
                issue: {
                  subIssues: {
                    pageInfo: { hasNextPage: false },
                    nodes: [ref(101)],
                  },
                },
              },
            };
          }
          if (vars.linkedPrsAfter === "P1") {
            return {
              repository: {
                issue: {
                  closedByPullRequestsReferences: {
                    pageInfo: { hasNextPage: true, endCursor: "P2" },
                    nodes: [ref(201)],
                  },
                },
              },
            };
          }
          if (vars.linkedPrsAfter === "P2") {
            return {
              repository: {
                issue: {
                  closedByPullRequestsReferences: {
                    pageInfo: { hasNextPage: false },
                    nodes: [ref(202)],
                  },
                },
              },
            };
          }
          return {
            repository: {
              issue: {
                parent: null,
                subIssues: {
                  pageInfo: { hasNextPage: true, endCursor: "S1" },
                  nodes: [ref(100)],
                },
                closedByPullRequestsReferences: {
                  pageInfo: { hasNextPage: true, endCursor: "P1" },
                  nodes: [ref(200)],
                },
              },
            },
          };
        },
        rest: { issues: { listEventsForTimeline: async () => ({ data: [] }) } },
      };
      const related = await fetchRelated({
        octokit,
        owner: "o",
        repo: "r",
        number: 2,
      });
      assert.deepStrictEqual(
        related.subIssues.map((s) => s.number),
        [100, 101],
      );
      assert.deepStrictEqual(
        related.linkedPullRequests.map((p) => p.number),
        [200, 201, 202],
      );
      assert.deepStrictEqual(related.errors, []);
      assert.strictEqual(calls.length, 4);
      assert.ok(
        calls.every((v) => v.owner === "o" && v.repo === "r" && v.number === 2),
      );
    },
  );

  await t.test(
    "fetchRelated surfaces truncation when the page limit is reached",
    async () => {
      let page = 0;
      const octokit = {
        graphql: async () => {
          page++;
          const conn = {
            pageInfo: { hasNextPage: true, endCursor: `c${page}` },
            nodes: [
              {
                number: page,
                title: "t",
                state: "OPEN",
                url: "u",
                repository: { nameWithOwner: "o/r" },
              },
            ],
          };
          return {
            repository: {
              issue: {
                subIssues: conn,
                closedByPullRequestsReferences: { nodes: [] },
              },
            },
          };
        },
        rest: { issues: { listEventsForTimeline: async () => ({ data: [] }) } },
      };
      const related = await fetchRelated({
        octokit,
        owner: "o",
        repo: "r",
        number: 2,
      });
      assert.strictEqual(related.subIssues.length, 50);
      assert.strictEqual(related.errors.length, 1);
      assert.match(
        related.errors[0],
        /Only the first 50 sub-issues were retrieved/,
      );
    },
  );

  await t.test(
    "fetchRelated reports partial failures without throwing",
    async () => {
      const octokit = {
        graphql: async () => {
          throw new Error("field not available");
        },
        rest: {
          issues: {
            listEventsForTimeline: async () => {
              throw new Error("rate limited");
            },
          },
        },
      };
      const related = await fetchRelated({
        octokit,
        owner: "o",
        repo: "r",
        number: 2,
      });
      assert.strictEqual(related.errors.length, 2);
      assert.match(related.errors[0], /field not available/);
      assert.match(related.errors[1], /rate limited/);
    },
  );
});

test("github-issues skill - every script prints usage for --help", async (t) => {
  const scriptsDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "scripts",
  );
  const skillDir = path.dirname(scriptsDir);
  const repoRoot = path.resolve(skillDir, "..", "..", "..");
  const symlinkScriptsDir = path.join(
    repoRoot,
    ".agents",
    "skills",
    "github-issues",
    "scripts",
  );
  const scripts = fs.readdirSync(scriptsDir).filter((f) => f.endsWith(".js"));

  for (const script of scripts) {
    const invocations = [
      {
        label: "absolute path",
        cwd: repoRoot,
        file: path.join(scriptsDir, script),
      },
      {
        label: "relative from skill dir",
        cwd: skillDir,
        file: `./scripts/${script}`,
      },
      {
        label: "path without .js",
        cwd: repoRoot,
        file: path.join(scriptsDir, script.replace(/\.js$/, "")),
      },
    ];
    if (fs.existsSync(symlinkScriptsDir)) {
      invocations.push({
        label: ".agents symlink",
        cwd: repoRoot,
        file: path.join(symlinkScriptsDir, script),
      });
    }
    for (const flag of ["--help", "-h"]) {
      for (const inv of invocations) {
        await t.test(`${script} ${flag} via ${inv.label}`, () => {
          const out = execFileSync(process.execPath, [inv.file, flag], {
            cwd: inv.cwd,
            encoding: "utf8",
          });
          assert.match(out, new RegExp(`Usage: ${script.replace(".", "\\.")}`));
        });
      }
    }
  }
});
