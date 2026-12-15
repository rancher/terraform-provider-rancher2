#!/usr/bin/env node
import("./.gemini/orchestrator/gemini-dir-update.js")
  .then((m) => m.main())
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
