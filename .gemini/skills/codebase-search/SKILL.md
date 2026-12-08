---
name: codebase-search
description: Search for files and search within files across code, text, documents (PDF, DOCX, EPUB), archives (ZIP, TAR, GZ), and databases (SQLite) using ripgrep-all (rga) and preprocessor tools. Use when finding files by name/glob/extension or searching code and content across the repository instead of find, grep, or rg.
---

# Codebase Search and Content Inspection Harness

## Overview

The `codebase-search` skill provides standardized, asynchronous Node.js utilities for searching files and searching within file contents across the repository. Powered by `rga` (`ripgrep-all`), it seamlessly searches not only source code and plain text, but also rich document formats (PDFs, Markdown, E-Books, Office documents), compressed archives (ZIP, TAR, GZ), and databases (SQLite).

**Rule:** You should always prefer using the scripts in this skill over running raw shell commands (`find`, `grep`, `egrep`, `fgrep`, `rg`, `rga`, `ag`, `ack`, `locate`) directly to search the codebase.

## Universal Options & Script Discovery

- **Help Option (`-h`, `--help`)**: Every script in this skill supports `-h` and `--help`. Run any script with `--help` to inspect arguments, options, and examples without opening the file:
  ```bash
  node .gemini/skills/codebase-search/scripts/<script_name>.js --help
  ```

## Core Tasks

### 1. Search for Files and Directories (`find-files.js`)

Search for files by name, glob, extension, or relative path across the repository respecting `.gitignore` rules:

```bash
# Find files matching a name pattern or glob
node .gemini/skills/codebase-search/scripts/find-files.js "provider"

# Find files by extension (e.g. all Go files or Markdown files)
node .gemini/skills/codebase-search/scripts/find-files.js -e go
node .gemini/skills/codebase-search/scripts/find-files.js -e md

# Search inside a specific sub-directory
node .gemini/skills/codebase-search/scripts/find-files.js -p "*.tf" internal/

# Include hidden files or search ignored files
node .gemini/skills/codebase-search/scripts/find-files.js --hidden
node .gemini/skills/codebase-search/scripts/find-files.js --no-ignore

# Limit directory recursion depth
node .gemini/skills/codebase-search/scripts/find-files.js --max-depth 2

# Output results in JSON format
node .gemini/skills/codebase-search/scripts/find-files.js "test" --json
```

### 2. Search Within File Contents Across Formats (`grep.js`)

Search within files across all formats (source code, text, PDFs, DOCX, ZIP, SQLite, etc.) using `rga`:

```bash
# Basic regex or substring search across the workspace
node .gemini/skills/codebase-search/scripts/grep.js "Schema"

# Case-insensitive search
node .gemini/skills/codebase-search/scripts/grep.js -i "terraform"

# Literal string search (no regex escaping required)
node .gemini/skills/codebase-search/scripts/grep.js -F "func (d *LocalDirectory)"

# Whole word search
node .gemini/skills/codebase-search/scripts/grep.js -w "Resource"

# Scoped to a specific directory or file
node .gemini/skills/codebase-search/scripts/grep.js "Client" internal/provider/

# Filter by file glob or type
node .gemini/skills/codebase-search/scripts/grep.js "Test" -g "*_test.go"
node .gemini/skills/codebase-search/scripts/grep.js "license" -t md

# Include surrounding context lines (before and after)
node .gemini/skills/codebase-search/scripts/grep.js "ValidateConfig" -C 3 internal/

# List only files with matches
node .gemini/skills/codebase-search/scripts/grep.js -l "LocalDirectory"

# Count matching lines per file
node .gemini/skills/codebase-search/scripts/grep.js -c "FIXME"

# Output results as structured JSON
node .gemini/skills/codebase-search/scripts/grep.js "NewClient" --json
```

### 3. Extract Text from Rich/Compressed Documents (`extract-text.js`)

Extract plain text from supported document formats (PDF, DOCX, EPUB, SQLite, ZIP, etc.) using `rga-preproc`:

```bash
# Extract full text
node .gemini/skills/codebase-search/scripts/extract-text.js path/to/document.pdf

# Extract specific line range (e.g. lines 10 to 50)
node .gemini/skills/codebase-search/scripts/extract-text.js path/to/archive.zip -s 10 -e 50
```

### 4. Interactive Fuzzy Search (`interactive.js`)

In interactive human terminal sessions with a TTY, launch interactive fuzzy search powered by `rga-fzf` / `rga-fzf-open`:

```bash
node .gemini/skills/codebase-search/scripts/interactive.js [initial_query]
```

## Exit Codes

All scripts in this skill adhere to standardized exit codes for reliable programmatic integration:

- **0:** Success. The operation completed normally and valid output was generated (including when zero matches or files were found).
- **1:** Error / Failure. An error occurred during argument parsing, file reading, pattern compilation, or underlying CLI tool execution.
