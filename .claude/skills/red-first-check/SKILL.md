---
name: red-first-check
description: Use when a madr-lint branch claims test-first work (a `test:` commit followed by `fix:` or `feat:`) and you must confirm the claim before pushing, opening a pull request, or accepting a report that says "RED: N failed".
---

# red-first-check — confirm that the tests failed before the fix

ADR-0003 requires Red-Green-Refactor. A report that says "RED: 5 failed" is a
claim. This check turns it into an observation. It is written as a rule so that
a CI job can apply the same text later.

## Commit shape

A branch is a sequence of groups. Each group is:

1. one or more `test:` commits — the tests-only commits
2. one or more `fix:` / `feat:` / `refactor:` / `perf:` commits
3. optional `docs:` / `chore:` commits (docs, changeset)

A branch that changes no behavior (docs, CI, dependency bumps, skills) has no
`test:` commit and this check does not apply.

## The rule, for each tests-only commit `T`

| # | Condition | How to observe |
|---|---|---|
| 1 | `T` changes nothing under `src/` | `git diff --name-only T^ T` lists only `tests/`, `benchmarks/` or fixtures |
| 2 | The suite fails at `T` | `pnpm vitest run` exits non-zero |
| 3 | Every failing file is one that `T` added or changed | compare the failing files with the list from 1 |
| 4 | The failures are about the missing behavior | read them: an assertion on the new behavior, or `Cannot find module` for a module that the next `fix:`/`feat:` commit creates |
| 5 | The suite passes at the last commit of the group | `pnpm vitest run` exits zero |
| 6 | Later commits did not weaken `T`'s tests | `git diff T HEAD -- tests/` shows additions or corrections, not removed or loosened assertions |

Not RED, even though the suite fails: a syntax error in the test file, an import
of an existing module by the wrong path, a failure in a file `T` did not touch,
or a test that fails for a reason the fix does not address.

A test that must pass before and after (a regression pin for behavior that
already works) is allowed in `T`; it does not count toward RED and the report
should say which tests those are.

## Procedure

Run it where the branch is checked out (the implementer's worktree), with a
clean working tree.

```bash
git status --porcelain                         # must be empty
git fetch origin && git log --oneline origin/main..HEAD
git diff --name-only <T>^ <T>                  # condition 1
git checkout -q <T>
pnpm install --frozen-lockfile                 # only if the lockfile differs from the branch tip
pnpm vitest run 2>&1 | grep -E "Test Files|Tests |FAIL|×"      # conditions 2–4
git checkout -q <branch>
pnpm lint && pnpm typecheck && pnpm test       # condition 5, on the branch tip
git diff <T> HEAD -- tests/                    # condition 6
```

Record the counts (`Tests 5 failed | 983 passed`) for the pull request body.

## When a condition fails

Do not push. Send the implementer the condition number and the observed output,
and ask for the tests-only commit to be redone; do not rewrite the history
yourself. If the implementer wrote the fix first and the tests afterwards, the
tests have never been seen failing — ask for a tests-only commit that fails on
the parent of the fix.
