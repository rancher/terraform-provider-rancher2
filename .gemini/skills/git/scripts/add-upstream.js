import { simpleGit } from "simple-git";

async function run() {
  const git = simpleGit();
  try {
    const remotes = await git.getRemotes();
    if (!remotes.some((r) => r.name === "upstream")) {
      console.log("Adding upstream remote...");
      await git.addRemote(
        "upstream",
        "https://github.com/rancher/terraform-provider-rancher2.git",
      );
      await git.fetch("upstream");
      console.log("✅ Successfully added upstream remote.");
    } else {
      console.log("Upstream remote already exists.");
    }
  } catch (err) {
    console.error("❌ Failed to add upstream remote:", err.message);
  }
}

run();
