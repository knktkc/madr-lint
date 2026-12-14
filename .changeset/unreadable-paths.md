---
"madr-lint": patch
---

An ADR directory or subdirectory that madr-lint cannot read, or an ADR file it cannot read, now stops the run with one line on stderr and exit code 2 ([#257](https://github.com/knktkc/madr-lint/issues/257)). Before, both cases ended with a stack trace and exit code 1, the same exit code as lint errors, so CI could not tell them apart. A path below a directory madr-lint cannot search (for example `docs/adr` after `chmod 000 docs`) looked absent instead: the run linted nothing and exited 0. It now stops the same way. The line names the path relative to the working directory and the reason:

```text
Cannot read directory "docs/adr/locked": permission denied (EACCES).
Cannot read file "docs/adr/0002-b.md": permission denied (EACCES).
Cannot read "docs/adr": permission denied (EACCES).
```

This applies to every mode, including `--format json`, `--fix`, `--fix-dry-run`, and `--update-baseline`. No file is linted, and nothing is written: no cache, no baseline, and no fixed file. A file that is removed or replaced between the directory walk and the read gets the same line with its own reason. `madr-lint init` still writes the config and exits 0 when its initial lint cannot read a path, and prints a note in place of the lint result. Before, `init` stopped with a stack trace and exit code 1 when it could not look up a directory it checks for ADRs, such as `docs/adr` when `docs` has no search permission or is a file. It now skips that directory and checks the next one. The `adrDir does not exist` warning from 0.6.1 now also shows on older Node 22 releases (such as 22.11.0) when a parent of `adrDir` is a file; before, it stayed silent there.
