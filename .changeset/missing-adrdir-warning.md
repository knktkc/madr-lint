---
"madr-lint": patch
---

Warn when the configured `adrDir` does not exist (#234). With no paths on the command line, an `adrDir` that does not exist (such as the typo `docs/adrr`), holds only whitespace, or names a file that is not a `.md` file linted nothing and exited 0. The only output was `No .md files to lint in docs/adrr` on stdout, which reads like an empty ADR directory, so CI passed. The CLI now also prints one line on stderr:

```text
Warning: adrDir "docs/adrr" does not exist, so no files were linted. Check adrDir in the config (default "docs/adr"), or pass paths to lint.
```

The exit code stays 0 and the warning goes to stderr, so `--format json` and the other formats are not affected. A run with no config in a repository that has no `docs/adr` now shows this warning too. An existing empty directory, such as a repository with no ADRs yet, gets no warning. Paths given on the command line are not checked. The warning cuts `adrDir` to its first 80 characters and then prints it as a JSON string, so quotes, backslashes, and control characters are escaped (`docs\adrr` shows as `"docs\\adrr"`) and the warning stays on one line. The `No .md files to lint in …` line, the `cacheLocation` warning, and the error for a link that leaves the working directory now escape control characters in the paths they print; a path without control characters prints as before.
