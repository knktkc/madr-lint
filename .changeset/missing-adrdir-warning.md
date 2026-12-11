---
"madr-lint": patch
---

Warn when the configured `adrDir` does not exist (#234). With no paths on the command line, an `adrDir` that does not exist (such as the typo `docs/adrr`), holds only whitespace, or is not a directory linted nothing and exited 0. The only output was `No .md files to lint in docs/adrr` on stdout, which reads like an empty ADR directory, so CI passed. The CLI now also prints one line on stderr:

```text
Warning: adrDir "docs/adrr" does not exist, so no files were linted. Check adrDir in the config (default "docs/adr"), or pass paths to lint.
```

The exit code stays 0 and stdout is unchanged, so `--format json` and the other formats are not affected. A run with no config in a repository that has no `docs/adr` now shows this warning too. An existing empty directory, such as a repository with no ADRs yet, gets no warning. Paths given on the command line are not checked. The warning escapes control characters in `adrDir` and shortens it to 80 characters, so it stays on one line.
