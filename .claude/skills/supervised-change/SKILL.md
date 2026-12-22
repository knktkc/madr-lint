---
name: supervised-change
description: Use when taking a madr-lint issue or bug from a decided specification to an open pull request — a change under `src/` or `tests/` is needed, an implementer agent will write it, and the result must be verified and independently reviewed before the owner is asked to merge.
---

# supervised-change — from a decided issue to a reviewed pull request

One supervisor, one implementer, independent reviewers. The supervisor does not
edit `src/` or `tests/`; it writes the assignment, verifies evidence, pushes, and
opens the pull request. The flow ends at "ready to merge": merging is the
owner's decision.

## Stop and ask the owner

| When | Ask |
|---|---|
| The issue leaves a behavior choice open (exit code, error vs warning, default) | Offer the options with a recommendation, before any code |
| MADR semantics are involved | Fetch the MADR templates first (CLAUDE.md, "MADR version awareness"); the templates win over existing docs |
| A review finds a defect outside the issue's scope | Same pull request, or a new issue? |
| The pull request is verified and its checks are green | Squash-merge? |
| Anything touches a release, a tag, repository settings, or an unfixed security weakness | Always |

Once the owner has decided, write the decisions on the issue as a comment
before starting: the implementer and the reviewers read the issue, and it is the
only place they can find what was chosen.

## 1. Assignment

Start the implementer in its own git worktree. The assignment is its only
context, so it contains:

- the goal and the decided behavior, with exact messages and exit codes
- what is out of scope
- files to read, and `CLAUDE.md`
- setup: `git fetch origin && git switch -c <type>/<issue>-<slug> origin/main && pnpm install --frozen-lockfile`
- the commit order: `test:` (tests and fixtures only, failing) → `fix:`/`feat:`
  (everything under `src/`, plus `benchmarks/`) → `docs:` (website docs EN and
  JA, and a `.changeset/*.md` when behavior changes; pre-1.0 bump rules are in
  `release-cut`)
- the gates: `pnpm lint && pnpm typecheck && pnpm test`, plus `pnpm redos` when a
  regex or schema changed
- **no push, no rebase**, and a report with commit SHAs, the failing output of
  the tests-only commit, and final counts

Follow-ups go to the same implementer, so it keeps its worktree and context.

**A new rule.** Give the implementer `add-rule` as the reference: it lists the
files a rule needs (spec, schema, fixtures, registry entry, preset severity,
benchmark, docs) and produces a logic-free stub against which the tests fail by
assertion (its Step 10). Its hand-off to a person (Step 11) is replaced by this
flow, and its templates are a starting point: adapt the asserted severity and
the fixtures to the decided behavior. The commits are:

1. `chore: scaffold madr/<rule>` — what `add-rule` generates outside `tests/`:
   the stub that reports nothing, `schema.json`, `spec.md`, the registry and
   preset entries, the benchmark and docs stubs
2. `test:` — the test file and fixtures; every test of a violation fails on its
   assertion, and tests of valid input pass (say which in the report)
3. `feat:` — the implementation
4. `docs:` — fills the docs stubs (EN and JA) and adds the changeset (`minor`
   pre-1.0)

A rule whose result depends on something other than the file's content (today's
date, the environment) must say how it interacts with the content-hash cache
before any code is written.

## 2. Verify

Read the report for anything skipped or refused, then run `red-first-check` in
the implementer's worktree. A report is a claim until the check has been run.

## 3. Independent review

Start a reviewer that has not seen the implementer's reasoning. Give it the
repository path, the base and head commits, and the issue — **not** your
conclusions. Ask for:

- defects ranked by severity, each with file:line and a reproduction (exact
  input, command, observed vs expected), or "by reading only"
- a comparison of the built CLI at base and head over the states and flags the
  change touches: every difference in stdout, stderr, exit code or files must be
  an intended one
- for each fix, whether removing it makes a test fail
- docs and changeset checked against the code
- what was not checked
- read-only: no commits, no pushes; temporary worktrees removed afterwards

Reproduce each finding before relaying it; reviewers run in sandboxes and can
be wrong.

## 4. Fix loop

Send confirmed findings to the implementer (tests first again), re-run
`red-first-check` on the new commits, and review the new range. Stop when a
review round returns nothing above low severity and the low findings are fixed
or explicitly declined. Say in the report which commits were checked only by
the supervisor.

## 5. Pull request

```bash
git push -u origin <branch>
gh pr create --title "<conventional commit title>" --body-file <file>
```

The body states the behavior before and after, the messages, what is unchanged,
`Closes #<issue>`, and a Verification section with the tests-first counts and
what the reviews compared. Update the body when follow-up commits change the
behavior. Wait for checks; classify anything red with `ci-stall-triage`.

## 6. Merge and clean up, once the owner has said yes

`gh pr merge <N> --squash` only when `mergeStateStatus` is `CLEAN`. Then update
main, confirm the worktree's branch tip equals the merged head
(`gh pr view <N> --json headRefOid`), and only then remove the worktree and its
branches. Leave worktrees you did not create alone.
