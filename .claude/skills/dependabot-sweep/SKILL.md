---
name: dependabot-sweep
description: Use when clearing open Dependabot pull requests on madr-lint — several bumps are waiting, a bump went DIRTY or BEHIND after another merge, a bump's CI fails on lint or tests, or you must decide which bumps may be merged without asking.
---

# dependabot-sweep — merge dependency bumps one at a time

Repository auto-merge is disabled on purpose; every bump is merged by an
explicit `gh pr merge --squash` after its own checks pass on its current head.

## Approval and scope

**Standing scope (decided by the owner on 2026-12-24):** patch updates of
development dependencies that are not part of the build or release chain. The
owner sets it; this skill does not. A bump inside it needs no further approval.
It is inside only when all of these hold:

- every commit of the pull request is Dependabot's, with a readable
  `updated-dependencies:` block
- every dependency is `direct:development` and `version-update:semver-patch`
- every name is on the allow list: `fast-check`, `tinybench`, `oxlint`, `tsx`,
  `vitest`
- only the root `package.json` and `pnpm-lock.yaml` change, both of them
- in `package.json`, only the declared `devDependencies` change, each from one
  plain range (`^`, `~` or exact) to the declared version
- in `pnpm-lock.yaml`, no other package changes (`@vitest/*` may move with
  `vitest`, `@oxlint/*` with `oxlint`), and the declared versions are locked
- every new version is published, not deprecated, and at least 3 days old

Everything else is outside it, including:

| Outside the scope | Reason |
|---|---|
| `tsup`, `typescript`, `@changesets/cli`, `@changesets/changelog-github` | runs in the release workflow |
| `vite`, `@types/node`, `@types/mdast`, `@types/picomatch` | not decided by the owner yet |
| any other name | not on the allow list |
| `/website` and `github-actions` bumps | outside the scope |
| security updates and indirect dependencies | outside the scope |

The script prints `held` for every bump outside the standing scope. That is not
the "Held for the owner in every case" list below.

Check a bump from a checkout of main, not of the bump's branch:

```bash
git switch main && git pull --ff-only && pnpm install --frozen-lockfile
git fetch origin pull/<N>/head:dp<N>
git rev-parse dp<N>                    # the head that is classified
pnpm dependabot-scope --head dp<N>    # eligible, or held with every reason
git branch -D dp<N>
```

Security updates are held because they have no `update-type`: in this
repository's history, no security update's commit message carries one. This is
observed behaviour, not a documented guarantee, so before merging an `eligible`
bump confirm that it is not a security update (look for an alert on the package:
`gh api repos/{owner}/{repo}/dependabot/alerts`).

**`eligible` is necessary, not sufficient.** Its `package.json` and lockfile
conditions are a consistency check against Dependabot faults (a message that
declares another version than the diff) and transitive movement. They are not a
security boundary: a line scanner cannot be made to agree with pnpm's YAML
parser on every input. Authenticity is a separate check that comes first: every
commit is `verified` with the API author `dependabot[bot]` (step 4). No merge
step exists yet; the `Dependabot scope` CI job only reports. A merge step must do
these itself:

1. verify every commit through the API: `commit.verification.verified` is true
   and `author.login` is `dependabot[bot]`
   (`gh api repos/{owner}/{repo}/pulls/<N>/commits`)
2. run the classifier from a checkout and install of main, never of the pull
   request
3. merge with `--match-head-commit <sha>` for the head it classified, and
   classify again after a rebase

A bump outside the scope needs the owner's approval for that sweep:

- The owner asking for the sweep ("clear the Dependabot PRs") **is** that
  approval for every bump that is not held below. Do not ask again.
- A sweep you start yourself (for example on a schedule) has no approval: list
  the bumps and ask once.
- Approval covers a bump across Dependabot's rebases of it. It does not cover a
  bump that Dependabot opens after the approval.

Held for the owner in every case — report them, with what the decision needs:

- a semver-major bump (read the upstream migration notes; say what CI did and
  did not exercise)
- a bump of `typescript` to 7.x (ignored in `.github/dependabot.yml`; read the
  comment there before touching it)

A bump whose checks fail because of this repository's code is not merged, but
preparing its fix needs no approval — see step 3.

A runtime dependency bump (`dependencies` in `package.json`) changes what users
install. Merge it like the others. It carries no changeset, so nothing
announces it and nothing triggers a release: say so in the report, and let the
owner decide whether it deserves a changeset.

## Procedure

```bash
gh pr list --author app/dependabot --json number,title,headRefOid,mergeStateStatus
gh pr diff <N>                      # manifest and lockfile only? root or website/?
```

Work in ascending pull request number. Root (`/`) and `website/` have separate
lockfiles, so a merge only disturbs the other bumps of the same directory.

For each bump that is not held:

1. **Current checks.** `gh pr view <N> --json headRefOid,mergeStateStatus,statusCheckRollup`.
   Merge only when `mergeStateStatus` is `CLEAN`, no check is pending, and none
   failed or was cancelled. After a rebase the head SHA changes: results that
   belong to the old head are stale, so wait until the rollup is for the new
   `headRefOid`.
2. **Not CLEAN.** `DIRTY` or `BEHIND`: `gh pr comment <N> --body "@dependabot rebase"`,
   then wait for the new head and its checks. Do not resolve a conflict by hand.
   Run the classifier again on the new head.
   `BLOCKED` or `UNSTABLE`: a check is pending or red — wait, or go to 3.
   `UNKNOWN`: GitHub is still computing it; ask again in a few seconds.
3. **A check is red.** Classify it with `ci-stall-triage`. A stall is rerun
   there. A real failure caused by the new version (for example a new lint rule
   reporting existing code): reproduce it in a scratch worktree of the Dependabot
   branch, then prepare the fix as a **separate pull request from main**. A change
   under `src/` or `tests/` goes through `supervised-change`; a cleanup with no
   behavior change has no `test:` commit and no issue to close, and its evidence
   is that the failing command passes with the new version and still passes on
   main (branch `chore/<slug>`, commit type `chore:` — not `test:`, which
   `red-first-check` reads as a tests-first commit). Merging that pull request is
   the owner's decision; carry on with the remaining bumps meanwhile. After it
   merges, ask Dependabot to rebase the bump. Never push to the Dependabot branch.
4. **Merge.** First check who made the commits:

   ```bash
   gh api repos/{owner}/{repo}/pulls/<N>/commits --jq '.[] | [.sha[0:7], .author.login, .commit.verification.verified] | @tsv'
   ```

   Every line must show `dependabot[bot]` and `true`; otherwise stop and report.
   Then run the classifier on the current head (see "Approval and scope"); a
   bump you merge without asking must be `eligible`. Then
   `gh pr merge <N> --squash --match-head-commit <sha>`, with the SHA you
   classified. If the head moved, the merge is refused: start again at 1.
5. **Next bump.** Start again at 1; expect the other bumps of the same directory
   to be `DIRTY` now.

Dependabot closes a bump by itself once main already carries it.

## After the sweep

```bash
gh pr list --state open
gh run list --workflow CI --branch main --limit 1 --json headSha,status,conclusion
```

Report: merged; held, with the reason and the decision needed; fixes waiting for
a merge decision; runtime bumps merged; and the state of CI on the last main
commit. A pending "Version Packages" PR is refreshed by the bot on each push to
main and is not part of the sweep.
