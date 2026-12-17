// Behavior specs for the .gemini platform (ADR 0009): `npm run test:features` from .gemini/.
// Scenarios tagged @known-issue or @known-issue:<id> document a defect. features/support/world.js
// skips them by default; the `known` profile runs only them.
const common = {
  paths: ["features/**/*.feature"],
  import: ["features/support/**/*.js", "features/steps/**/*.js"],
  format: ["progress"],
  strict: true,
};

export default { ...common, worldParameters: { knownIssues: "skip" } };

export const known = { ...common, worldParameters: { knownIssues: "only" } };
