---
name: ci-stall-triage
description: Use when a required check on a madr-lint pull request or on main shows fail or cancelled and you must decide whether to rerun it — especially a macOS job that "fails" after about 15 minutes, a check that stays pending, or a Version Packages PR with no checks.
---

# ci-stall-triage — rerun a stalled job, read a failed one

A job that never got a runner and a job whose tests failed both show as `fail`
in `gh pr checks`. They need opposite responses. Decide per job, from the job's
step count, never from its name or from what happened earlier today.

## Classify each job that is not green

```bash
gh pr checks <N>                                   # which checks are not "pass"
gh pr checks <N> --json name,state,link            # the link holds the run id: …/actions/runs/<run-id>/job/<job-id>
gh run view <run-id> --json jobs \
  -q '.jobs[]|select(.conclusion!="success")|"\(.name) \(.conclusion // .status) steps=\(.steps|length)"'
gh api repos/knktkc/madr-lint/actions/jobs/<job-id> -q '"\(.conclusion) runner=\(.runner_name) steps=\(.steps|length)"'
```

For main: `gh run list --workflow CI --branch main --limit 1 --json databaseId,headSha,status,conclusion`.

`gh run view --job <id> --json steps` is not a valid query; use the two forms above.

| What the job shows | Class | Action |
|---|---|---|
| `cancelled`, `steps=0`, empty runner name (typically 15m02s, macOS) | **Stall** — no runner was assigned | Rerun, within the limits below |
| any step ran (`steps>0`) and the job failed or was cancelled | **Failure** | Read `gh run view <run-id> --log-failed`. Do not rerun to see if it passes |
| `Perf regression check` failed, the PR changes nothing under `src/`, and untouched benchmarks swing in the same run | Runner noise | Rerun once. A second failure is a Failure |
| no checks at all on a "Version Packages" PR | Not a stall | `gh pr close <N> && gh pr reopen <N>` (see `release-cut` Step 5) |
| checks listed belong to an older head | Stale | Compare `gh pr view <N> --json headRefOid` with the run's `headSha`; wait for the new head's run |

A Failure is fixed through a pull request, or reported to the owner with the
test name and log excerpt. A pass on rerun would not explain it.

## Rerun limits for a Stall

1. `gh run rerun <run-id> --failed` — at most **twice** per run.
2. Still stalled: start a **fresh run** once. Dependabot PR:
   `gh pr comment <N> --body "@dependabot rebase"`. Any other PR:
   `gh pr close <N> && gh pr reopen <N>`. On main there is no fresh run; go to 3.
3. Still stalled: **stop and report** to the owner — which jobs, how many
   attempts, that every other job passed. Do not keep retrying.

Jobs that passed in the same run stay passed across `--failed` reruns; only the
stalled jobs run again.

## Waiting

Wait in a background loop of at most 10 minutes, then look again; a stalled job
takes 15 minutes to be cancelled, so one loop may end with the job still
pending.

```bash
gh run watch <run-id> --exit-status        # one run
# several PRs: poll `gh pr view <N> --json mergeStateStatus,statusCheckRollup` every 30 s
```

## Never

- Merge with a required check red or pending, with `--admin`, or by changing the
  ruleset or the workflow so the check stops being required.
- Rerun a job that ran steps because "the macOS jobs were stalling today".
- Treat a rerun request as a result. Read the job's conclusion after it finishes.
