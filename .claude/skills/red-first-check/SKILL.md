---
name: red-first-check
description: Use when a madr-lint branch claims test-first work (a `test:` commit followed by `fix:` or `feat:`) and you must confirm the claim before pushing, opening a pull request, or accepting a report that says "RED: N failed".
---

# red-first-check — confirm that the tests failed before the fix

ADR-0003 requires Red-Green-Refactor. A report that says "RED: 5 failed" is a
claim. This check turns it into an observation. A CI job applies the mechanical
part of it (see "In CI").

## Commit shape

A branch is a sequence of groups. Each group is:

0. for a new rule only: one `chore: scaffold …` commit with the logic-free stub
   from `add-rule`, so that the tests can fail on their assertions
1. one or more `test:` commits — the tests-only commits
2. one or more implementation commits: `fix:`, `feat:`, `refactor:` or `perf:`
3. optional `docs:` / `chore:` commits (docs, changeset)

`git log --oneline --reverse <base>..HEAD` shows the groups. A group starts at
its first `test:` commit (or at the scaffold commit before it). For a group, `T` is
its **last** `test:` commit and `G` is its last commit (the commit before the
next group's first `test:`, or the branch tip). Check every group.

A branch that changes no behavior (docs, CI, dependency bumps, skills) has no
`test:` commit and this check does not apply.

## The rule, for each group

| # | Condition | How to observe |
|---|---|---|
| 1 | No `test:` commit of the group changes anything under `src/` | `git diff --name-only <first test: commit>^ T` lists only `tests/`, `benchmarks/` or fixtures |
| 2 | The suite fails at `T` | `pnpm vitest run` exits non-zero (read vitest's own exit status, not a pipeline's) |
| 3 | Every failing file is one that the group's `test:` commits added or changed | compare the failing files with the list from 1 |
| 4 | The failures are about the missing behavior | read the messages: an assertion on the new behavior; `Cannot find module` or `… is not a function` for a module or export that an implementation commit of this group adds; or the raw error that the new behavior replaces |
| 5 | The suite passes at `G`, and the whole gate passes at the branch tip | `pnpm vitest run` exits zero at `G`; `pnpm lint && pnpm typecheck && pnpm test` at the tip |
| 5a | A scaffold commit contains no logic | read `git show <scaffold>`: the rule reports nothing; with it, the new tests fail by assertion at `T`, not by `Cannot find module` |
| 6 | Later commits did not weaken the group's tests | `git diff T HEAD -- <the group's test files>`: every removed or loosened assertion is explained — replaced by another test, or the owner changed the decision. This includes edits made by a later group's `test:` commits |

Not RED, even though the suite fails: a syntax error in the test file, an import
of an existing module by the wrong path, a failure in a file the group's tests
did not touch, or a test that fails for a reason the implementation does not
address.

Two things to state in the result rather than to fail on:

- **A file that cannot load** (`Cannot find module`) reports no individual
  tests, so none of its tests were seen failing one by one. Name the file and
  say so; the count for the pull request is then "N tests failed, 1 file did not
  load".
- **Tests expected to pass before and after** — a pin for behavior that already
  works, or an existing test that `T` moves or renames — do not count toward
  RED. Say which they are. They are the tests in the group's files that pass at
  `T`; `pnpm vitest run --reporter=json --outputFile=<file>` lists each test with
  its status.

## Procedure

Run it where the branch is checked out (the implementer's worktree), with a
clean working tree. `<base>` is `origin/main` after `git fetch origin`.

```bash
git status --porcelain                              # must be empty
git log --oneline --reverse <base>..HEAD            # find the groups, T and G
git diff --name-only <first test: commit>^ <T>      # condition 1
git diff --quiet <T> HEAD -- pnpm-lock.yaml || echo "lockfile differs"
git checkout -q <T>
pnpm install --frozen-lockfile                      # only if the lockfile differs
pnpm vitest run > <log> 2>&1; echo "exit=$?"        # condition 2: must not be 0
grep -E "Test Files|Tests |FAIL" <log>              # condition 3: which files
grep -nE "AssertionError|Cannot find module|Error:" <log>   # condition 4: read these, and the log around them (the log repeats each failure)
git checkout -q <G> && pnpm vitest run > <log2> 2>&1; echo "exit=$?"   # condition 5, when G is not the tip
git checkout -q <branch>                            # or the tip's SHA in a detached worktree
pnpm install --frozen-lockfile                      # only if the lockfile differed
pnpm lint && pnpm typecheck && pnpm test            # condition 5, branch tip
git diff <T> HEAD -- <the group's test files>       # condition 6
```

Write the logs outside the repository. Record the counts
(`Tests 2 failed | 1528 passed`, plus any file that did not load) for the pull
request body.

## In CI

The `RED-first check` job runs `pnpm red-first` on every pull request. Locally,
`pnpm red-first [--base origin/main] [--head HEAD]` does the same on a clean
working tree; it checks commits out in place and restores the branch afterwards.
It discards whatever the suite leaves in the working tree, so do not edit files
there while it runs.

- **Enforced** (the job fails): conditions 1, 2, 3 and 5, and a `fix:` or `feat:`
  commit that changes `src/` with no `test:` commit before it in its group. A
  group ends at its docs/chore tail, so a `fix:` after the tail needs its own
  `test:` commit. A suite that exits non-zero at `T` without a failing test file
  (an unhandled error, a vitest that did not start) fails condition 3.
- **Still read by a person or a reviewer**: conditions 4 and 6, for which the job
  summary lists the counts, up to 5 failure messages and the test files changed
  after `T`. Also 5a, anything other than `tests/` and `benchmarks/` that a
  `test:` commit changes, and lint and typecheck at the branch tip (condition 5):
  the `Test` jobs run them on the pull request's merge commit, not on the tip.
- **Advisory**: the job is not a required check. A red result is a reason to run
  the procedure above, not a merge block. "Not applicable" means only that no
  group was found. The summary lists every commit that changes `src/` outside a
  group (`chore:`, `refactor:`, a mistyped `Fix:`, no prefix): read those.

## When a condition fails

Do not push. Send the implementer the condition number and the observed output,
and ask for the tests-only commit to be redone; do not rewrite the history
yourself. If the implementer wrote the fix first and the tests afterwards, the
tests have never been seen failing — ask for a tests-only commit that fails on
the parent of the fix.
