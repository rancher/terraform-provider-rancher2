import { simpleGit } from "simple-git";

async function run() {
  const git = simpleGit();
  try {
    console.log(
      "Resetting local main-rewrite to match rancher/main-rewrite...",
    );
    await git.reset(["--hard", "rancher/main-rewrite"]);
    console.log("✅ Successfully reset local branch.");
  } catch (err) {
    console.error("❌ Failed to reset:", err.message);
  }
}

run();
