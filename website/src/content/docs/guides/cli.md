---
title: CLI
description: The madr-lint command-line interface — arguments, flags, reporters and exit codes.
---

```bash
madr-lint [OPTIONS] [PATHS...]
madr-lint init [OPTIONS]
```

## Arguments

### `PATHS`

One or more files or directories to lint. Directories are searched recursively
for `.md` files.

When omitted, `madr-lint` lints the configured `adrDir` (default: `docs/adr`).
If that `adrDir` does not exist, or names a file that is not a `.md` file,
`madr-lint` prints a warning on stderr and exits `0`. An existing empty
directory gets no warning.

```bash
# lint the configured adrDir
madr-lint

# lint explicit paths
madr-lint docs/adr docs/decisions/0007-use-x.md
```

## Options

| Flag | Default | Description |
|---|---|---|
| `--format <format>` | `text` | Reporter: `text`, `json`, `sarif`, or `github`. |
| `--quiet` | off | Report errors only; suppress warnings from output. |
| `--max-warnings <n>` | (none) | Exit 1 when warning count exceeds `n`. `0` means any warning fails CI. Negative = no limit. |
| `--config <path>` | (auto) | Load exactly this config file (TS or JSON), bypassing discovery. |
| `--cache` / `--no-cache` | `--cache` | Use the per-file content-hash cache. |
| `--cache-dir <dir>` | `.madr-lint/cache` | Cache directory. |
| `--baseline` / `--no-baseline` | `--baseline` | Subtract `.madr-lint/baseline.json` when present. |
| `--update-baseline` | | Rewrite `.madr-lint/baseline.json` from a full lint, then exit `0`. |
| `--fix` | off | Apply autofixes in place, then report the problems that remain. |
| `--fix-dry-run` | off | Print a unified diff of the fixes `--fix` would apply; write nothing. |
| `--help` | | Show help. |
| `--version` | | Print the version. |

CLI flags win over the config file — e.g. `--no-cache` overrides `cache: true`.

### `--quiet` × `--max-warnings` interplay

`--quiet` filters warnings from **output** but the original warning count is still
used for the `--max-warnings` threshold — mirroring ESLint's documented semantics.
This lets you run `--quiet --max-warnings 0` to keep CI logs free of warning noise
while still failing the build when warnings exist.

When the threshold is exceeded, the reason is printed to **stderr** for every
`--format`, so stdout payloads stay clean for machine consumers:

```text
madr-lint: 3 warning(s) found, exceeds --max-warnings 0
```

```bash
# CI: fail on any warning, but keep output clean
madr-lint --quiet --max-warnings 0
```

Warnings absorbed by the [baseline](/guides/adopting-existing-repo/) do **not**
count toward `--max-warnings` — the baseline is subtracted before the threshold
is checked, so inherited debt never fails CI. Only fresh warnings count.
`--update-baseline` exits 0 once the file is written, regardless of `--quiet` or
`--max-warnings`.

## `madr-lint init`

Scaffold a config file. Non-interactive by design — every decision is a
filesystem heuristic or a flag — so it is safe in CI and behind pipes:

```bash
npx madr-lint init
```

`init` detects three things and writes a config extending
`madr-lint:recommended`:

- **ADR directory** — the first of `docs/adr`, `docs/decisions`, `doc/adr`,
  `adr`, `docs/architecture/decisions` whose top level contains at least one
  `NNNN-*.md` file. When none qualifies it falls back to `docs/adr` (the
  linter's default) and says so.
- **MADR version** — reads every Markdown file under the ADR directory,
  including subdirectories (the same files the linter checks), and lets the
  majority win: YAML frontmatter with `decision-makers` counts as v4, other
  frontmatter with MADR fields as v3, a v2 metadata list as v2 (frontmatter
  with only site-generator keys such as `title` does not count). An empty directory, a tie, no
  recognizable metadata, or a mix of frontmatter and v2-list metadata yields
  `auto` (the default, so it is omitted from the written config). The mix
  may be across files or within one file that carries both. A fixed version
  reads one metadata format only, so mixed metadata keeps `auto`.
- **Config format** — `madr-lint.config.ts` when the project looks
  TypeScript-ish (a `tsconfig.json`, or `typescript` among `package.json`
  dependencies), `.madrlintrc.json` otherwise.

`init` refuses to overwrite an existing config file (exit `2`); pass
`--force` to replace it. After writing, it runs a cheap in-process lint of
the detected directory — when that finds violations, the next-steps output
suggests [`--update-baseline`](/guides/adopting-existing-repo/) so legacy
debt does not block adoption.

### Flags

| Flag | Default | Description |
|---|---|---|
| `--force` | off | Overwrite an existing config file instead of exiting `2`. |
| `--dir <path>` | (detected) | ADR directory to write into the config, overriding detection. |
| `--json` | off | Emit a machine-readable JSON summary (what was detected and written) instead of text — for agents and scripts. |

```bash
# monorepo: point the config at a specific package's ADRs
npx madr-lint init --dir services/api/docs/adr

# machine-readable summary
npx madr-lint init --json
```

The `--json` payload reports `written`, `configPath`, `configFormat`,
`adrDir`, `adrDirSource` (`detected` / `fallback` / `override`),
`madrVersion`, `filesChecked`, `errors`, `warnings`,
`suggestUpdateBaseline`, and `docsUrl` (the getting-started guide).

## Autofix

Some diagnostics are **mechanically fixable**. `madr-lint` marks them with a dim
`🔧 fixable` tag in `text` output and a `"fixable": true` field in `json`.

```bash
# apply fixes in place, then report anything left over
madr-lint --fix

# preview the exact changes without touching any file
madr-lint --fix-dry-run
```

`--fix` rewrites files (only those that actually change), then re-lints the fixed
content and reports the **remaining** problems — the exit code reflects what is
left, so `--fix` in CI still fails on anything a fix could not resolve.
`--fix-dry-run` applies the same fixes in memory and shows a per-file unified
diff, writing nothing; its exit code is what `--fix` would have produced if every
file can be written. If both flags are given, `--fix-dry-run` wins (nothing is
written).

If `--fix` cannot write a file, for example because it is read-only, it still
writes the others. It prints one line on stderr for each file it could not write
and exits `2`. Stdout stays empty in every format, because the remaining problems
were computed as if every fix had been written.

If the line ends with the reason, the file was not changed. Correct the cause and
run `--fix` again:

```text
Cannot write file "docs/adr/0002-b.md": permission denied (EACCES).
```

If the write failed after the file was opened, for example because the disk is
full, the file may be empty or cut short. The line then says so. Restore the file
before you run `--fix` again:

```text
Cannot write file "docs/adr/0002-b.md": no space left on device (ENOSPC). The file may be incomplete; restore it from version control.
```

Where the dry-run diff goes depends on `--format`, so machine-readable stdout is
never polluted: `text` prints it to stdout (below); `json` embeds it in the
payload as a top-level `diffs` array (see [`json`](#json)); `sarif` / `github`
send it to stderr so their stdout stays parseable.

```text
--- a/docs/adr/0003-use-postgres.md
+++ b/docs/adr/0003-use-postgres.md
@@ -1,3 +1,3 @@
 # ADR-0003

-- Status: Accepted
+- Status: accepted
✓ All clear.
1 problem fixable (dry run; no files written)
```

Fixing composes with the other flags:

- `--fix` + `--quiet` / `--max-warnings` operate on the **remaining** diagnostics.
- **Suppressed** ([`madr-lint-disable`](/guides/suppressing-rules/)) and
  **baselined** ([`.madr-lint/baseline.json`](/guides/adopting-existing-repo/))
  problems are never rewritten — a fix you chose to keep stays put.
- `--update-baseline` cannot be combined with `--fix` / `--fix-dry-run` (ambiguous
  intent — rewrite files vs snapshot violations); the combination exits `2`.
- The cache is bypassed while fixing; a fixed file re-enters the normal pipeline
  on the next run with a fresh content hash.

Rules that currently offer fixes:

- [`madr/status-enum`](/rules/status-enum/) — normalizes a v2 body-list status
  onto the configured enum (case, curated misspellings, prefix case/typo).
- [`madr/date-iso8601`](/rules/date-iso8601/) — normalizes an unambiguous v2
  body-list date (year-first numeric, English named-month) to `YYYY-MM-DD`.
- [`madr/supersedes-bidirectional`](/rules/supersedes-bidirectional/) — inserts a
  missing back-reference into the target ADR's existing frontmatter (the one
  cross-file fix).

Each rule fixes only the unambiguous cases and leaves the rest reported — the
rule's page spells out exactly what it will and will not touch. In particular,
values in YAML **frontmatter** are never rewritten today.

## Reporters

### `text` (default)

Human-readable, grouped by file. Where a rule offers a concrete fix, an indented
`→` line shows it; a `🔧 fixable` tag flags a diagnostic that `--fix` can repair;
the rule's documentation URL is printed once per rule per file group (never per
diagnostic, so output stays compact):

```text
docs/adr/0003-use-postgres.md
  error  madr/date-iso8601       Date "2026-13-01" is not a valid ISO 8601 calendar date (YYYY-MM-DD)
                                 → use the YYYY-MM-DD calendar-date format, e.g. 2025-03-14
  error  madr/required-sections  Missing required section: "Considered Options"
                                 → add a "## Considered Options" heading to the document body
  madr/date-iso8601       https://knktkc.github.io/madr-lint/rules/date-iso8601/
  madr/required-sections  https://knktkc.github.io/madr-lint/rules/required-sections/

2 errors
```

### `json`

Structured output for tooling. Each result carries `suggestion` — a
machine-actionable fix, or `null` when the rule defines none for that message —
`docsUrl`, the rule's documentation URL, and `fixable`, whether `--fix` can
repair it. When a fix pass ran, `summary` also carries `fixed` (the number of
fixes applied). Under `--fix-dry-run`, the payload additionally carries a
top-level `diffs` array — one `{ "path", "diff" }` entry per changed file, with
`diff` holding the unified diff text — so stdout stays pure JSON:

```bash
madr-lint --format json
```

```json
{
  "version": 1,
  "summary": { "total": 1, "errors": 1, "warnings": 0, "baselineHidden": 0 },
  "results": [
    {
      "path": "docs/adr/0003-use-postgres.md",
      "ruleName": "madr/required-sections",
      "messageId": "missingSection",
      "severity": "error",
      "message": "Missing required section: \"Considered Options\"",
      "suggestion": "add a \"## Considered Options\" heading to the document body",
      "docsUrl": "https://knktkc.github.io/madr-lint/rules/required-sections/",
      "fixable": false,
      "data": { "section": "Considered Options", "found": ["Context and Problem Statement", "Decision Outcome"] }
    }
  ]
}
```

### `sarif`

[SARIF](https://sariftools.github.io/sarif-spec/) for code-scanning integrations
(e.g. GitHub code scanning):

```bash
madr-lint --format sarif > madr-lint.sarif
```

## Symbolic links

madr-lint does not follow a symbolic link out of the working directory:

- The directory walk skips linked directories and linked files.
- A path you pass, or `adrDir`, can be a link only if its real path is inside the
  working directory. Otherwise madr-lint exits with code 2. Run from a directory
  that contains the target, or pass the real path.
- An explicit `.md` link counts only if its target is also named `.md`.
- Cache, baseline, and `init` writes replace a link instead of writing to its target.

A path outside the working directory that contains no link, such as
`../real/docs/adr`, stays allowed.

## Exit codes

| Exit code | Meaning |
|---|---|
| `0` | No errors; warning count within `--max-warnings` limit (if set) |
| `1` | One or more `error`-severity diagnostics, or warning count exceeds `--max-warnings`. With `--fix` / `--fix-dry-run`, this reflects the problems that **remain** after fixing |
| `2` | Usage or configuration error (invalid `--max-warnings` value, missing `--config` file, a config file that cannot be loaded (invalid JSON, or a module that has a syntax error or throws), invalid rule options, an unknown top-level key, rule name, `extends` entry, or `madrVersion` in the config, an invalid `adrDir`, `ignorePatterns`, `cache`, `cacheLocation`, or rule severity in the config, a config that is not an object, a configured `core/` rule ID, unknown `--format`, `--update-baseline` combined with `--fix`, existing config on `madr-lint init` without `--force`, a path that a symbolic link takes outside the working directory, an ADR directory, subdirectory, or file that cannot be read (for example, permission denied), a path below a directory without search permission, a baseline that cannot be read for lack of permission, a file that `--fix` cannot write, a baseline that `--update-baseline` cannot write, `--update-baseline` with a linked `.madr-lint`) |

## Caching

The cache stores per-file diagnostics keyed by content hash and is invalidated
when the package version or resolved config changes. Cross-file rules always
re-run.

```bash
# force a clean run
madr-lint --no-cache

# use a custom cache directory
madr-lint --cache-dir .cache/madr-lint
```

If the cache cannot be read for lack of permission, `madr-lint` prints one warning
on stderr and lints without it. The cache is not updated in that run. The results
and the exit code are the same as with `--no-cache`:

```text
Warning: the cache was not used: Cannot read file ".madr-lint/cache/manifest.json": permission denied (EACCES).
```

If the cache cannot be saved, for example because `.madr-lint/cache` is a
file, the warning starts with `Warning: the cache was not saved:` instead.

## Baseline

Adopting `madr-lint` on a repo that already has violations? Snapshot them into
`.madr-lint/baseline.json` so only *new* violations fail the build:

```bash
# snapshot today's violations and commit the file
madr-lint --update-baseline

# subsequent runs subtract the baseline automatically
madr-lint

# audit everything, ignoring the baseline
madr-lint --no-baseline
```

Subtraction runs after the cache and after inline suppression, and never touches
the cache — so editing or deleting the baseline takes effect immediately.

If the baseline to subtract cannot be read for lack of permission, `madr-lint` prints one line
on stderr and exits `2` without linting, because the result would be different
without it. Restore the permission, or pass `--no-baseline`:

```text
Cannot read file ".madr-lint/baseline.json": permission denied (EACCES).
```

A `.madr-lint` directory without search permission also exits `2` when it holds no
baseline, because `madr-lint` cannot tell. If `--update-baseline` cannot write the
baseline, it prints one line and exits `2`. A cache warning can come before that
line when both are in the same directory.

See the
[Adopting on an existing repo](/guides/adopting-existing-repo/) guide for the full
workflow.
