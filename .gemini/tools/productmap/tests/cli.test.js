import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import { USAGE, isMainModule, main } from "../cli.js";
import { serializeSurface } from "../lib/surface.js";
import { runCommand } from "../lib/terraform.js";
import {
  SCHEMA,
  SOURCE,
  SURFACE,
  fullAnnotations,
  fullMap,
} from "./fixtures.js";

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));
const tempDirs = [];

function tempDir(files = {}) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "productmap-cli-")),
  );
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function run(args, cwd = process.cwd(), deps = undefined) {
  let stdout = "";
  let stderr = "";
  const code = await main(
    args,
    {
      cwd,
      stdout: { write: (s) => (stdout += s) },
      stderr: { write: (s) => (stderr += s) },
    },
    deps,
  );
  return { code, stdout, stderr };
}

const GO_TEST = `//go:build medium

package demo

${fullAnnotations()}
func TestDemo() {}
`;

/** A repository with a product map, its surface and (optionally) tests that cover it. */
function repo({
  map = fullMap(),
  surface = SURFACE,
  tests = true,
  extra = {},
} = {}) {
  const files = { "product-map/map.json": JSON.stringify(map), ...extra };
  if (surface) {
    files["product-map/surface.json"] = serializeSurface(surface);
  }
  if (tests) {
    files["test/demo_test.go"] = GO_TEST;
  }
  return tempDir(files);
}

function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), "utf8");
}

describe("cli usage", () => {
  test("prints help", async () => {
    assert.deepEqual(await run(["--help"]), {
      code: 0,
      stdout: USAGE,
      stderr: "",
    });
  });

  test("exits 2 on usage errors", async () => {
    const cases = [
      [["--nope"], /Unknown option/],
      [[], /expected one command/],
      [["check", "matrix"], /expected one command/],
      [["nope"], /expected one command/],
    ];
    for (const [args, pattern] of cases) {
      const result = await run(args);
      assert.equal(result.code, 2, args.join(" "));
      assert.match(result.stderr, pattern);
      assert.equal(result.stdout, "");
    }
  });

  test("exits 2 when the map cannot be loaded", async () => {
    const dir = tempDir({ "bad.json": "{", "array.json": "[]" });
    const cases = [
      [["check", "--root", dir], /cannot read the product map/],
      [
        ["check", "--root", dir, "--map", "bad.json"],
        /product map .* is not valid JSON/,
      ],
      [
        ["check", "--root", dir, "--map", "array.json"],
        /must be a JSON object/,
      ],
    ];
    for (const [args, pattern] of cases) {
      const result = await run(args);
      assert.equal(result.code, 2, args.join(" "));
      assert.match(result.stderr, pattern);
    }
  });
});

describe("cli surface", () => {
  test("writes the surface from a schema file, resolving paths against the working directory", async () => {
    const dir = repo({
      surface: null,
      extra: { "schema.json": JSON.stringify(SCHEMA) },
    });
    const result = await run(["surface", "--schema", "schema.json"], dir);
    assert.deepEqual(result, {
      code: 0,
      stdout: "productmap: wrote product-map/surface.json\n",
      stderr: "",
    });
    assert.equal(
      read(dir, "product-map/surface.json"),
      serializeSurface(SURFACE),
    );
  });

  test("checks the committed surface", async () => {
    const dir = repo({ extra: { "schema.json": JSON.stringify(SCHEMA) } });
    const schema = path.join(dir, "schema.json");
    assert.deepEqual(
      await run(["surface", "--check", "--root", dir, "--schema", schema]),
      {
        code: 0,
        stdout: "productmap: product-map/surface.json is current\n",
        stderr: "",
      },
    );

    const resources = { ...SURFACE.resources };
    delete resources.demo_empty;
    fs.writeFileSync(
      path.join(dir, "product-map/surface.json"),
      serializeSurface({ ...SURFACE, resources }),
    );
    const stale = await run([
      "surface",
      "--check",
      "--root",
      dir,
      "--schema",
      schema,
    ]);
    assert.equal(stale.code, 1);
    assert.match(
      stale.stdout,
      /^productmap: product-map\/surface\.json is stale; run `make productmap`:\n {2}\S/,
    );
    assert.match(stale.stdout, /demo_empty/);

    fs.rmSync(path.join(dir, "product-map/surface.json"));
    const missing = await run([
      "surface",
      "--check",
      "--root",
      dir,
      "--schema",
      schema,
    ]);
    assert.equal(missing.code, 1);
    assert.match(missing.stdout, /is stale/);
    assert.equal(
      fs.existsSync(path.join(dir, "product-map/surface.json")),
      false,
    );
  });

  test("exits 2 on configuration errors", async () => {
    const noProvider = fullMap();
    delete noProvider.provider;
    const dir = repo({ map: noProvider, extra: { "bad.json": "{" } });
    const missingSource = await run([
      "surface",
      "--root",
      dir,
      "--schema",
      "bad.json",
    ]);
    assert.equal(missingSource.code, 2);
    assert.match(
      missingSource.stderr,
      /must name the provider in provider\.source/,
    );

    const other = repo({ extra: { "bad.json": "{" } });
    const badSchema = await run(["surface", "--schema", "bad.json"], other);
    assert.equal(badSchema.code, 2);
    assert.match(badSchema.stderr, /the schema .* is not valid JSON/);
  });

  test("reads the schema from the locally built provider by default", async () => {
    const calls = [];
    const readProviderSchema = async (options) => {
      calls.push(options);
      return SCHEMA;
    };
    const dir = repo({ surface: null });
    assert.equal(
      (await run(["surface", "--root", dir], undefined, { readProviderSchema }))
        .code,
      0,
    );
    assert.equal(
      read(dir, "product-map/surface.json"),
      serializeSurface(SURFACE),
    );

    const custom = fullMap();
    custom.provider.directory = "dist";
    const other = repo({ map: custom, surface: null });
    assert.equal(
      (
        await run(
          ["surface", "--root", other, "--terraform", "/opt/tf"],
          undefined,
          { readProviderSchema },
        )
      ).code,
      0,
    );
    assert.deepEqual(calls, [
      {
        source: SOURCE,
        providerDir: path.join(dir, "bin"),
        terraform: undefined,
      },
      {
        source: SOURCE,
        providerDir: path.join(other, "dist"),
        terraform: "/opt/tf",
      },
    ]);
  });
});

describe("cli matrix and check", () => {
  test("writes the matrix, then passes the check", async () => {
    const dir = repo();
    assert.deepEqual(await run(["matrix"], dir), {
      code: 0,
      stdout: "productmap: wrote product-map/MATRIX.md\n",
      stderr: "",
    });
    const readme = path.relative(
      path.join(dir, "product-map"),
      fileURLToPath(new URL("../README.md", import.meta.url)),
    );
    assert.ok(
      read(dir, "product-map/MATRIX.md").includes(
        `(${readme.split(path.sep).join("/")})`,
      ),
    );

    const result = await run([
      "check",
      "--root",
      dir,
      "--map",
      "product-map/map.json",
    ]);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /stale/);
    assert.match(result.stdout, /RESULT: PASS\n$/);
  });

  test("honours a custom matrix file", async () => {
    const map = { ...fullMap(), matrix: "COVERAGE.md" };
    const dir = repo({ map });
    assert.equal(
      (await run(["matrix", "--root", dir])).stdout,
      "productmap: wrote product-map/COVERAGE.md\n",
    );
    assert.equal((await run(["check", "--root", dir])).code, 0);
  });

  test("fails on findings and on a stale or missing matrix", async () => {
    const uncovered = repo({ tests: false });
    await run(["matrix", "--root", uncovered]);
    const findings = await run(["check", "--root", uncovered]);
    assert.equal(findings.code, 1);
    assert.match(findings.stdout, /uncovered/);
    assert.doesNotMatch(findings.stdout, /stale/);
    assert.match(findings.stdout, /RESULT: FAIL\n$/);

    const missing = repo();
    const noMatrix = await run(["check", "--root", missing]);
    assert.equal(noMatrix.code, 1);
    assert.match(
      noMatrix.stdout,
      /product-map\/MATRIX\.md is stale; run `make productmap`/,
    );

    await run(["matrix", "--root", missing]);
    fs.appendFileSync(path.join(missing, "product-map/MATRIX.md"), "edited\n");
    const stale = await run(["check", "--root", missing]);
    assert.equal(stale.code, 1);
    assert.match(stale.stdout, /is stale/);
  });

  test("evaluates the feature files the map includes", async () => {
    const map = {
      ...fullMap(),
      features: { include: ["features/**/*.feature"] },
    };
    const feature = [
      "@audience:users @feature:demo",
      "Feature: Demo",
      "  @usecase:use-all @tier:medium @uses:demo_thing,demo_empty,data.demo_thing,function.noop,function.parse",
      "  Rule: I use everything",
      "    Scenario: Everything is used",
      "      Given everything",
      "",
    ].join("\n");
    const runner =
      "//go:build medium\n\npackage bdd\n\n// product-map: feature.demo\nfunc TestDemoFeatures() {}\n";
    const dir = repo({
      map,
      extra: { "features/demo.feature": feature, "test/bdd_test.go": runner },
    });
    await run(["matrix", "--root", dir]);
    assert.match(
      read(dir, "product-map/MATRIX.md"),
      /## Features[\s\S]*`use-all`: I use everything/,
    );
    const result = await run(["check", "--root", dir]);
    assert.equal(result.code, 0, result.stdout);

    fs.writeFileSync(path.join(dir, "test/bdd_test.go"), "package bdd\n");
    await run(["matrix", "--root", dir]);
    const uncovered = await run(["check", "--root", dir]);
    assert.equal(uncovered.code, 1);
    assert.match(
      uncovered.stdout,
      /^uncovered-usecase {2}usecase\.use-all: has no annotated test$/m,
    );
  });

  test("exits 2 when the surface cannot be read", async () => {
    const dir = repo({ surface: null });
    for (const command of ["matrix", "check"]) {
      const result = await run([command, "--root", dir]);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /cannot read the surface/);
    }
  });
});

describe("cli keeps map paths inside the root", () => {
  test("rejects a surface or matrix path that leaves the root before reading or writing", async () => {
    const outside = tempDir({ "surface.json": serializeSurface(SURFACE) });
    const cases = [
      [
        { surface: "../../outside.json" },
        "check",
        /surface file \.\.\/\.\.\/outside\.json is outside the repository root/,
      ],
      [
        { surface: path.join(outside, "surface.json") },
        "check",
        /surface file .* is outside the repository root/,
      ],
      [
        { matrix: "../../MATRIX.md" },
        "matrix",
        /matrix file \.\.\/\.\.\/MATRIX\.md is outside the repository root/,
      ],
      [
        { matrix: path.join(outside, "MATRIX.md") },
        "matrix",
        /matrix file .* is outside the repository root/,
      ],
      [
        { matrix: "../../MATRIX.md" },
        "surface",
        /matrix file .* is outside the repository root/,
      ],
    ];
    for (const [paths, command, pattern] of cases) {
      const dir = repo({ map: { ...fullMap(), ...paths } });
      const result = await run([
        command,
        "--root",
        dir,
        "--schema",
        path.join(dir, "nope.json"),
      ]);
      assert.equal(result.code, 2, `${command} ${JSON.stringify(paths)}`);
      assert.match(result.stderr, pattern);
      assert.equal(result.stdout, "");
      assert.equal(fs.existsSync(path.join(dir, "..", "MATRIX.md")), false);
    }
    assert.deepEqual(fs.readdirSync(outside), ["surface.json"]);
  });

  test("rejects a map outside the root, or a map that links out of it, before reading it", async () => {
    const outside = tempDir({ "map.json": JSON.stringify(fullMap()) });
    const dir = repo({ map: fullMap() });
    const cases = [
      [
        path.relative(dir, path.join(outside, "map.json")),
        /the product map's path \.\..*map\.json is outside/,
      ],
      [
        path.join(outside, "map.json"),
        /the product map's path .*map\.json is outside the repository root/,
      ],
      [
        "product-map/link.json",
        /the product map's path product-map\/link\.json is outside the repository root/,
      ],
    ];
    fs.symlinkSync(
      path.join(outside, "map.json"),
      path.join(dir, "product-map/link.json"),
    );
    for (const [map, pattern] of cases) {
      const result = await run(["check", "--root", dir, "--map", map]);
      assert.equal(result.code, 2, map);
      assert.match(result.stderr, pattern);
      assert.equal(result.stdout, "");
    }
  });

  test("follows symbolic links out of the root", async () => {
    const outside = tempDir({ "surface.json": serializeSurface(SURFACE) });
    const dir = repo({
      map: {
        ...fullMap(),
        surface: "link/surface.json",
        matrix: "link/new/MATRIX.md",
      },
    });
    fs.symlinkSync(outside, path.join(dir, "product-map/link"));
    const result = await run(["matrix", "--root", dir]);
    assert.equal(result.code, 2);
    assert.match(
      result.stderr,
      /surface file link\/surface\.json is outside the repository root/,
    );
    assert.deepEqual(fs.readdirSync(outside), ["surface.json"]);
  });

  test("never writes the matrix through a dangling link out of the root", async () => {
    const outside = tempDir();
    const dir = repo({ map: fullMap() });
    fs.symlinkSync(
      path.join(outside, "MATRIX.md"),
      path.join(dir, "product-map/MATRIX.md"),
    );
    const result = await run(["matrix", "--root", dir]);
    assert.equal(result.code, 2);
    assert.match(
      result.stderr,
      /matrix file MATRIX\.md is outside the repository root/,
    );
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test("rejects a test glob that matches files outside the root", async () => {
    const map = fullMap();
    map.tests = { include: ["../*.go"] };
    // The repository sits in its own temp directory, so the escaping glob never touches os.tmpdir().
    const outer = tempDir({
      "escape_test.go": "// product-map: file_local create\n",
      "repo/product-map/map.json": JSON.stringify(map),
      "repo/product-map/surface.json": serializeSurface(SURFACE),
      "repo/test/demo_test.go": GO_TEST,
    });
    const dir = path.join(outer, "repo");
    const result = await run(["check", "--root", dir]);
    assert.equal(result.code, 2);
    assert.match(
      result.stderr,
      /test glob match \.\.\/escape_test\.go is outside the repository root/,
    );
  });

  test("accepts a missing matrix in a missing directory inside the root", async () => {
    const dir = repo({
      map: { ...fullMap(), matrix: "generated/coverage/MATRIX.md" },
    });
    const result = await run(["check", "--root", dir]);
    assert.equal(result.code, 1);
    assert.match(
      result.stdout,
      /product-map\/generated\/coverage\/MATRIX\.md is stale/,
    );
  });

  test("rejects a provider directory outside the root before running terraform", async () => {
    const calls = [];
    const readProviderSchema = async (options) => {
      calls.push(options);
      return SCHEMA;
    };
    const map = fullMap();
    map.provider.directory = "../bin";
    const dir = repo({ map, surface: null });
    const result = await run(["surface", "--root", dir], undefined, {
      readProviderSchema,
    });
    assert.equal(result.code, 2);
    assert.match(
      result.stderr,
      /provider directory \.\.\/bin is outside the repository root/,
    );
    assert.deepEqual(calls, []);
    assert.equal(
      fs.existsSync(path.join(dir, "product-map/surface.json")),
      false,
    );
  });
});

describe("cli with a features-only map", () => {
  const FEATURE = [
    "@audience:contributors @feature:tooling",
    "Feature: Tooling",
    "  @usecase:run-tool @tier:medium",
    "  Rule: I run the tool",
    "    Scenario: The tool runs",
    "      Given the tool",
    "",
  ].join("\n");
  const MAP = {
    name: "demo tooling",
    regenerate: "npm run productmap",
    tests: { include: ["features/steps/**/*.js"] },
    features: { include: ["features/**/*.feature"] },
  };

  function toolingRepo(steps) {
    return tempDir({
      "product-map/map.json": JSON.stringify(MAP),
      "features/tooling.feature": FEATURE,
      "features/steps/tooling.js": steps,
    });
  }

  test("writes the matrix and passes when a runner of the tier runs every feature", async () => {
    const dir = toolingRepo(
      "// product-map-tier: medium\n// product-map: feature.tooling\n",
    );
    assert.equal((await run(["matrix", "--root", dir])).code, 0);
    const matrix = read(dir, "product-map/MATRIX.md");
    assert.match(matrix, /Do not edit by hand: run `npm run productmap`\./);
    assert.match(
      matrix,
      /^Every use case of `demo tooling`, from its Gherkin feature files/m,
    );
    assert.match(matrix, /`run-tool`: I run the tool \| medium/);
    const result = await run(["check", "--root", dir]);
    assert.equal(result.code, 0, result.stdout);
    assert.match(result.stdout, /RESULT: PASS\n$/);
  });

  test("reports a runner of the wrong tier and a stale matrix with the map regenerate command", async () => {
    const dir = toolingRepo("// product-map: feature.tooling\n");
    const result = await run(["check", "--root", dir]);
    assert.equal(result.code, 1);
    assert.match(
      result.stdout,
      /^usecase-tier {2}usecase\.run-tool: is declared medium/m,
    );
    assert.match(
      result.stdout,
      /MATRIX\.md is stale; run `npm run productmap`/,
    );
  });

  test("names the product generically when the map gives no name", async () => {
    const dir = toolingRepo(
      "// product-map-tier: medium\n// product-map: feature.tooling\n",
    );
    fs.writeFileSync(
      path.join(dir, "product-map/map.json"),
      JSON.stringify({ ...MAP, name: undefined }),
    );
    await run(["matrix", "--root", dir]);
    assert.match(
      read(dir, "product-map/MATRIX.md"),
      /^Every use case of the product,/m,
    );
  });

  test("has no surface to generate", async () => {
    const dir = toolingRepo("");
    for (const args of [["surface"], ["surface", "--check"]]) {
      const result = await run([...args, "--root", dir]);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /names no surface file/);
    }
  });
});

describe("isMainModule", () => {
  test("compares the resolved entry point with the module", () => {
    const url = pathToFileURL(CLI).href;
    assert.equal(isMainModule(url, undefined), false);
    assert.equal(
      isMainModule(url, path.join(os.tmpdir(), "productmap-does-not-exist.js")),
      false,
    );
    assert.equal(isMainModule(url, CLI), true);
    assert.equal(isMainModule(url, fileURLToPath(import.meta.url)), false);
  });

  test("runs as a script", async () => {
    const result = await runCommand(process.execPath, [CLI, "--help"]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, USAGE);
  });
});
