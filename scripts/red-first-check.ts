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
//
// What the suite leaves behind in the working tree is discarded, so do not edit
// files in this checkout while the check runs.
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
  type TreeChange,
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
      // -c: for a merge, the files that differ from every parent.
      const files = git(
        'diff-tree', '-c', '-r', '--root', '--no-commit-id', '--name-only', '--no-renames', '-z', sha,
      );
      return { sha, subject: line.slice(sha.length + 1), files: nulSeparated(files) };
    },
  );
}

/** `git` arguments that return to where HEAD is now: its branch, or the commit. */
function wayBack(): string[] {
  try {
    // Not --short: it prints `heads/x` when a tag is also named x.
    const ref = git('symbolic-ref', '--quiet', 'HEAD').trim();
    return ['switch', '-q', '--no-guess', ref.replace(/^refs\/heads\//, '')];
  } catch {
    return ['checkout', '-q', '--detach', resolveCommit('HEAD')];
  }
}

/** Changed and untracked paths, whatever `status.showUntrackedFiles` says. */
const changedPaths = (): string[] =>
  nulSeparated(git('status', '--porcelain', '-z', '--no-renames', '--untracked-files=all')).map(
    (entry) => entry.slice(3),
  );

/** Discard what a suite run changed. Safe: the run starts from a clean tree. */
function discardChanges(): string[] {
  const files = changedPaths();
  if (files.length > 0) {
    git('checkout', '-q', '-f', '--detach', resolveCommit('HEAD'));
    git('clean', '-q', '-f', '-d');
  }
  return files;
}

function check(base: string, head: string): RangeResult {
  const { groups, ...outside } = planRange(
    readCommits(git('merge-base', base, head).trim(), head),
  );
  const treeChanges: TreeChange[] = [];
  if (groups.length === 0) return { ...outside, groups: [], treeChanges };

  const original = wayBack();
  const reports = mkdtempSync(join(tmpdir(), 'red-first-'));
  let installed = resolveCommit('HEAD');

  const moveTo = (...gitArguments: string[]): void => {
    git(...gitArguments);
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
    moveTo('checkout', '-q', '--detach', sha);
    const output = join(reports, `${sha}.json`);
    const exitCode = pnpm('exec', 'vitest', 'run', '--reporter=json', `--outputFile=${output}`);
    const files = discardChanges();
    if (files.length > 0) treeChanges.push({ sha, files });
    try {
      return { exitCode, report: parseReport(JSON.parse(readFileSync(output, 'utf8')), root) };
    } catch {
      return { exitCode, report: null };
    }
  };

  // Ctrl-C signals the whole process group: the child ends, and with a listener
  // this process goes on to `finally`. A signal sent to one process only is not
  // covered: HEAD can then stay at the commit under test.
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
    return { ...outside, groups: results, treeChanges };
  } finally {
    rmSync(reports, { recursive: true, force: true });
    log(`restoring ${original.at(-1)}`);
    discardChanges();
    moveTo(...original);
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
  if (changedPaths().length > 0) {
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
