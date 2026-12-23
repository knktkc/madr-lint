#!/usr/bin/env tsx
// RED-first check: runs the suite at the tests-only commit and at the last
// commit of every group in a commit range, and applies conditions 1, 2, 3 and 5
// of .claude/skills/red-first-check/SKILL.md.
//
//   pnpm red-first [--base origin/main] [--head HEAD]
//
// Exit codes: 0 pass or not applicable, 1 a condition fails, 2 the check itself
// could not run. The summary goes to stdout, progress to stderr.
//
// Commits are checked out in place, so this file may vanish from disk while it
// runs: import everything statically. It also runs on pull requests from forks:
// pass git-derived text only as an argument-array element, never through a shell.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  evaluateGroup,
  parseReport,
  planRange,
  renderMarkdown,
  renderText,
  verdictOf,
  type Commit,
  type RangeResult,
  type Run,
} from './lib/red-first.js';

const log = (message: string): void => console.error(`[red-first] ${message}`);

let root = process.cwd();

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** Run pnpm with its output on stderr; throws when it did not run to an exit. */
function pnpm(...args: string[]): number {
  const { status, signal, error } = spawnSync('pnpm', args, { cwd: root, stdio: ['ignore', 2, 2] });
  if (error) throw error;
  const interrupted = [constants.signals.SIGINT, constants.signals.SIGTERM].map((s) => 128 + s);
  if (status === null || interrupted.includes(status)) {
    throw new Error(`pnpm ${args[0]} was interrupted (${signal ?? status})`);
  }
  return status;
}

function resolveCommit(ref: string): string {
  if (ref.startsWith('-')) throw new Error(`not a commit: ${ref}`);
  try {
    return git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`).trim();
  } catch {
    throw new Error(`not a commit: ${ref}`);
  }
}

const nulSeparated = (output: string): string[] => output.split('\0').filter((s) => s !== '');

function readCommits(from: string, to: string): Commit[] {
  return nulSeparated(git('log', '--reverse', '-z', '--format=%H %s', `${from}..${to}`)).map(
    (line) => {
      const sha = line.slice(0, line.indexOf(' '));
      const files = git(
        'diff-tree', '-r', '--root', '--no-commit-id', '--name-only', '--no-renames', '-z', sha,
      );
      return { sha, subject: line.slice(sha.length + 1), files: nulSeparated(files) };
    },
  );
}

/** Branch name, or the SHA when HEAD is detached. */
function currentPosition(): string {
  try {
    return git('symbolic-ref', '--quiet', '--short', 'HEAD').trim();
  } catch {
    return resolveCommit('HEAD');
  }
}

function check(base: string, head: string): RangeResult {
  const { groups, testOnly, orphans } = planRange(
    readCommits(git('merge-base', base, head).trim(), head),
  );
  if (groups.length === 0) return { groups: [], testOnly, orphans };

  const original = currentPosition();
  const reports = mkdtempSync(join(tmpdir(), 'red-first-'));
  let installed = resolveCommit('HEAD');

  const checkout = (target: string): void => {
    git('checkout', '-q', target, '--');
    const sha = resolveCommit('HEAD');
    if (git('diff', '--name-only', installed, sha, '--', 'pnpm-lock.yaml') === '') return;
    log(`pnpm-lock.yaml differs at ${sha.slice(0, 7)}: installing`);
    installed = sha;
    if (pnpm('install', '--frozen-lockfile') !== 0) {
      throw new Error(`pnpm install failed at ${sha}`);
    }
  };
  const runSuite = (sha: string): Run => {
    log(`running the suite at ${sha.slice(0, 7)}`);
    checkout(sha);
    const output = join(reports, `${sha}.json`);
    const exitCode = pnpm('exec', 'vitest', 'run', '--reporter=json', `--outputFile=${output}`);
    try {
      return { exitCode, report: parseReport(JSON.parse(readFileSync(output, 'utf8')), root) };
    } catch {
      return { exitCode, report: null };
    }
  };

  // With a listener, Ctrl-C ends the child but not this process, so `finally` runs.
  const ignore = (): void => {};
  process.on('SIGINT', ignore).on('SIGTERM', ignore);
  try {
    const results = groups.map((group) =>
      evaluateGroup(group, {
        atT: runSuite(group.t.sha),
        atG: runSuite(group.g.sha),
        changedSinceT: nulSeparated(
          git('diff', '--name-only', '--no-renames', '-z', group.t.sha, head),
        ),
      }),
    );
    return { groups: results, testOnly, orphans };
  } finally {
    rmSync(reports, { recursive: true, force: true });
    log(`restoring ${original}`);
    checkout(original);
    process.off('SIGINT', ignore).off('SIGTERM', ignore);
  }
}

function main(): number {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      base: { type: 'string', default: 'origin/main' },
      head: { type: 'string', default: 'HEAD' },
    },
  });
  // The real path, as vitest reports it; also makes the diff paths line up.
  root = git('rev-parse', '--show-toplevel').trim();
  if (git('status', '--porcelain') !== '') {
    throw new Error('the working tree has changes: commit them first');
  }
  const result = check(resolveCommit(values.base), resolveCommit(values.head));
  process.stdout.write(renderText(result));
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, renderMarkdown(result));
  return verdictOf(result) === 'fail' ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  log(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
