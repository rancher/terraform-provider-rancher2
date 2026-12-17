import fs from "node:fs";
import path from "node:path";
import { insideRoot } from "./paths.js";

/**
 * Test annotations link tests to the product map. A comment of the form
 *
 *   // product-map: <subject> <permutation>... [known-defect]
 *
 * (or `# product-map: ...` in HCL and shell) declares that the code that follows exercises the
 * listed permutations of a subject. Subjects use terraform addresses: `file_local`,
 * `data.file_local`, plus `workflow.<id>` for curated workflows and `feature.<id>` for the test that
 * runs a Gherkin feature (features/**), which take no permutations.
 * `known-defect` records that the test currently documents a defect rather than passing.
 */

const ANNOTATION = /(?:\/\/|#)\s*product-map:(.*)$/;
const KNOWN_DEFECT = "known-defect";
const BUILD_CONSTRAINT = /^\/\/go:build\s+(.+)$/m;
const TIER_MARKER = /(?:\/\/|#)\s*product-map-tier:\s*(small|medium|large)\b/;

/**
 * @typedef {object} Annotation
 * @property {string} file - Path relative to the scan root
 * @property {number} line - 1-based line
 * @property {string} subject
 * @property {string[]} permutations
 * @property {boolean} knownDefect
 * @property {string} tier - `small`, `medium` or `large` (from the file's Go build constraint)
 * @property {string} [error] - Set when the annotation is malformed
 */

/**
 * Parses the text after `product-map:`.
 * @param {string} text
 * @returns {{ subject: string, permutations: string[], knownDefect: boolean, error?: string }}
 */
export function parseAnnotation(text) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const knownDefect = words.includes(KNOWN_DEFECT);
  const [subject = "", ...permutations] = words.filter(
    (word) => word !== KNOWN_DEFECT,
  );
  const parsed = { subject, permutations, knownDefect };
  if (!subject) {
    parsed.error = "names no subject";
  } else if (
    subject.startsWith("workflow.") ||
    subject.startsWith("feature.")
  ) {
    if (permutations.length > 0) {
      parsed.error = `a ${subject.slice(0, subject.indexOf("."))} annotation takes no permutations`;
    }
  } else if (permutations.length === 0) {
    parsed.error = "names no permutation";
  }
  return parsed;
}

/**
 * Derives a test file's size tier. A Go file takes it from its build constraint: `large` or
 * `medium` when that tag appears un-negated, otherwise `small`. Other files (JavaScript step
 * definitions, shell specs) declare it with a `product-map-tier: <tier>` comment, and default to
 * `small`.
 * @param {string} file
 * @param {string} contents
 * @returns {string}
 */
export function tierOf(file, contents) {
  if (!file.endsWith(".go")) {
    return TIER_MARKER.exec(contents)?.[1] ?? "small";
  }
  const constraint = BUILD_CONSTRAINT.exec(contents)?.[1] ?? "";
  for (const tier of ["large", "medium"]) {
    if (new RegExp(`(^|[^!\\w])${tier}\\b`).test(constraint)) {
      return tier;
    }
  }
  return "small";
}

/**
 * Lists the files matching the include globs and none of the exclude globs, sorted. The globs come
 * from the product map, which is repository data, so a match outside the root (a `../` pattern, or
 * a symbolic link out of the tree) is an error rather than a file to read.
 * @param {string} root
 * @param {{ include: string[], exclude?: string[] }} globs
 * @returns {string[]} Paths relative to `root`, with forward slashes
 */
export function listTestFiles(root, globs) {
  const exclude = ["**/node_modules/**", ...(globs.exclude ?? [])];
  const files = fs.globSync(globs.include, { cwd: root, exclude });
  for (const file of files) {
    insideRoot(root, root, file, "test glob match");
  }
  return files.map((file) => file.split(path.sep).join("/")).sort();
}

/**
 * Collects every annotation in the given files.
 * @param {string} root
 * @param {string[]} files - Paths relative to `root`
 * @returns {Annotation[]}
 */
export function scanAnnotations(root, files) {
  const annotations = [];
  for (const file of files) {
    const contents = fs.readFileSync(path.join(root, file), "utf8");
    const tier = tierOf(file, contents);
    contents.split("\n").forEach((text, index) => {
      const match = ANNOTATION.exec(text);
      if (match) {
        annotations.push({
          file,
          line: index + 1,
          tier,
          ...parseAnnotation(match[1]),
        });
      }
    });
  }
  return annotations;
}
