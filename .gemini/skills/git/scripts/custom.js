import { simpleGit } from "simple-git";

async function run() {
  const git = simpleGit();
  try {
    await git.checkout([
      "-B",
      "feat/sync-tooling-from-file",
      "rancher/main-rewrite",
    ]);
    console.log("Checked out feature branch");
  } catch (err) {
    console.error(err);
  }
}

run();
