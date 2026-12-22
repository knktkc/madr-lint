---
"madr-lint": patch
---

Missing permissions on the baseline, the cache, or a file that `--fix` rewrites no longer end the run with a stack trace ([#266](https://github.com/knktkc/madr-lint/issues/266)). Each case now prints one line on stderr that names the path relative to the working directory and the reason:

```text
Cannot read file ".madr-lint/baseline.json": permission denied (EACCES).
Warning: the cache was not used: Cannot read file ".madr-lint/cache/manifest.json": permission denied (EACCES).
Cannot write file "docs/adr/0002-b.md": permission denied (EACCES).
```

- **Baseline: exit code 2.** A baseline that cannot be read stops the run before anything is linted or written, because the result would be different without it. Before, an unreadable `.madr-lint` directory ended with a stack trace and exit code 1, and an unreadable `baseline.json` was reported as malformed and ignored, so the exit code came from a lint without the baseline. Pass `--no-baseline` to lint without it. An absent baseline is still silent, and a malformed one still gives the same warning. When `--update-baseline` cannot write the file, the exit code changes from 1 to 2. The exported `loadBaseline` now throws for a `baseline.json` it has no permission to read, where it returned `null`.
- **Cache: a warning, and the exit code comes from the lint result.** The run continues without the cache and does not update it. Before, an unreadable cache directory ended with a stack trace and exit code 1, and an unreadable `manifest.json` was ignored silently.
- **`--fix`: exit code 2 instead of 1.** Every file that can be written is written, and each file that cannot gets its own line. Before, the first failure stopped the run and left the later files unfixed. Nothing is printed on stdout in this case, in any format, because the report would describe fixes that were not written.

A `.madr-lint` that is a file instead of a directory no longer causes a stack trace either. The run continues without a baseline and warns that the cache was not saved, and `--update-baseline` prints one line and exits 2.
