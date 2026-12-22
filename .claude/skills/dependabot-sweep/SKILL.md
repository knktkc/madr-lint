---
name: dependabot-sweep
description: Use when clearing open Dependabot pull requests on madr-lint — several bumps are waiting, a bump went DIRTY or BEHIND after another merge, a bump's CI fails on lint or tests, or you must decide which bumps may be merged without asking.
---

# dependabot-sweep — merge dependency bumps one at a time

Repository auto-merge is disabled on purpose; every bump is merged by an
explicit `gh pr merge --squash` after its own checks pass on its current head.

## Scope: what may be merged without asking

**Open parameter — set by the owner, not by this skill.** Until the owner
records a standing scope here, ask once per sweep ("clear these N PRs?") and
list the PRs. In every case, these are held for the owner:

- a semver-major bump (read the upstream migration notes first and say what CI
  did and did not exercise)
- a bump whose checks fail for a reason in this repository's code
- a bump of `typescript` to 7.x (ignored in `.github/dependabot.yml`; see the
  comment there before touching it)

A runtime dependency bump (`dependencies` in `package.json`) changes what users
install: merge it like the others once approved, and say in the report that the
next release will carry it.

## Procedure

```bash
gh pr list --author app/dependabot --json number,title,headRefOid,mergeStateStatus
gh pr diff <N>                      # lockfile and manifest only? which directory?
```

Root (`/`) and `website/` have separate lockfiles. Only bumps in the same
directory conflict with each other, so alternate directories when you can.

For each PR, in order:

1. **Current checks.** `gh pr view <N> --json headRefOid,mergeStateStatus,statusCheckRollup`.
   Merge only when `mergeStateStatus` is `CLEAN`, no check is pending, and none
   failed or was cancelled. After a rebase, the head SHA changes: results that
   belong to the old head are stale, so wait until the rollup is for the new
   `headRefOid`.
2. **DIRTY or BEHIND.** `gh pr comment <N> --body "@dependabot rebase"`, then wait
   for the new head and its checks. Do not resolve the conflict by hand.
3. **A check is red.** Classify it with `ci-stall-triage`. A stall is rerun
   there. A real failure caused by the new version (for example a new lint rule
   reporting existing code) is fixed in a **separate pull request to main**
   through `supervised-change`; after it merges, ask Dependabot to rebase the
   bump. Do not push commits to the Dependabot branch.
4. **Merge.** `gh pr merge <N> --squash`.
5. **Next PR.** Every other open bump in the same directory is now DIRTY; go to 2
   for the next one.

Dependabot closes a bump by itself once main already carries it.

## After the sweep

```bash
gh pr list --state open
gh run list --workflow CI --branch main --limit 1 --json headSha,status,conclusion
```

Report: merged, held (with the reason and the decision needed), and the state of
CI on the last main commit. Dependency-only bumps carry no changeset; a pending
"Version Packages" PR is refreshed by the bot on each push to main and is not
part of the sweep.
