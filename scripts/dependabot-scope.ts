#!/usr/bin/env tsx
// Dependabot scope check: says whether a commit range is inside the standing
// auto-merge scope. It only classifies: it reads commits and diffs, asks the npm
// registry for publish times, and changes nothing.
//
//   pnpm dependabot-scope [--base origin/main] [--head HEAD]
//
// `eligible` says the diff is consistent with a patch bump in scope. It does NOT
// say who wrote the commits, and it is not a security boundary: check first that
// every commit is `verification.verified == true` with API
// `author.login == "dependabot[bot]"`.
//
// Exit codes: 0 eligible or held, 2 the check itself could not run.
//
// It runs on pull requests: pass git-derived text only as an argument-array
// element, never through a shell.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  classify,
  renderMarkdown,
  renderText,
  type RangeCommit,
  type RootFiles,
  type TreeFile,
} from './lib/dependabot-scope.js';

const FETCH_TIMEOUT_MS = 10_000;

let root = process.cwd();

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function resolveCommit(ref: string): string {
  if (ref.startsWith('-')) throw new Error(`not a commit: ${ref}`);
  try {
    return git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`).trim();
  } catch {
    throw new Error(`not a commit: ${ref}`);
  }
}

function readCommit(sha: string): RangeCommit {
  // NUL cannot occur in a commit message, so the message is the last field.
  const [author = '', parents = '', ...body] = git(
    'log', '-1', '--no-show-signature', '--format=%an%x00%P%x00%B', sha,
  ).split('\0');
  return { sha, author, parents: parents.split(' ').length, body: body.join('\0') };
}

/** The two root files at `sha`; only a regular file's content is read. */
function readRootFiles(sha: string): RootFiles {
  const found = new Map<string, TreeFile>();
  const listed = git('ls-tree', '-z', sha, '--', 'package.json', 'pnpm-lock.yaml');
  for (const line of listed.split('\0').filter((l) => l !== '')) {
    const [mode = '', type = '', object = '', path = ''] = line.split(/[ \t]/);
    const text = mode === '100644' && type === 'blob' ? git('cat-file', 'blob', object) : '';
    found.set(path, { mode, text });
  }
  return {
    manifest: found.get('package.json') ?? null,
    lockfile: found.get('pnpm-lock.yaml') ?? null,
  };
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      base: { type: 'string', default: 'origin/main' },
      head: { type: 'string', default: 'HEAD' },
    },
  });
  root = git('rev-parse', '--show-toplevel').trim();
  const head = resolveCommit(values.head);
  const from = git('merge-base', resolveCommit(values.base), head).trim();

  const commits = git('rev-list', '--reverse', `${from}..${head}`)
    .split('\n')
    .filter((sha) => sha !== '')
    .map(readCommit);
  // --ignore-submodules=none: .gitmodules must not be able to hide a change.
  const files = git(
    'diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', from, head, '--',
  )
    .split('\0')
    .filter((path) => path !== '');

  const result = await classify(
    { commits, files, base: readRootFiles(from), head: readRootFiles(head) },
    { fetchJson, now: new Date() },
  );
  process.stdout.write(renderText(result));
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, renderMarkdown(result));
}

try {
  await main();
} catch (error) {
  console.error(`[dependabot-scope] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
