// Pure logic of the RED-first check: the mechanical part of the rule in
// .claude/skills/red-first-check/SKILL.md, whose condition numbers are used
// here. No I/O: scripts/red-first-check.ts collects the data.

export interface Commit {
  sha: string;
  subject: string;
  /**
   * Paths the commit adds, changes or deletes (a rename counts as both). For a
   * merge, only the paths that differ from every parent.
   */
  files: string[];
}

export interface Group {
  testCommits: Commit[];
  /** The last `test:` commit of the group. */
  t: Commit;
  /** The last commit of the group. */
  g: Commit;
  /** What the `test:` commits changed outside `src/`: tests, fixtures, helpers. */
  testFiles: string[];
}

export interface RangePlan {
  groups: Group[];
  /** Runs of `test:` commits that no implementation commit follows. */
  testOnly: Commit[][];
  /** `fix:` / `feat:` commits under `src/` that belong to no group. */
  orphans: Commit[];
  /** Every other commit that changes `src/` outside a group: a person reads it. */
  unclassified: Commit[];
}

export interface FileReport {
  path: string;
  /** The file's own status: a hook failure fails the file but no test in it. */
  failed: boolean;
  tests: number;
  testsFailed: number;
  testsPassed: number;
  messages: string[];
}

export interface Run {
  exitCode: number;
  /** null when vitest wrote no usable report. */
  report: FileReport[] | null;
}

export interface Violation {
  condition: 1 | 2 | 3 | 5;
  detail: string;
}

export interface GroupResult {
  group: Group;
  violations: Violation[];
  counts: { failed: number; pins: number; notLoaded: number; setupFailed: number };
  messages: string[];
  /** What a `test:` commit changes outside `src/` that is not a test either. */
  notTests: string[];
  changedSinceT: string[];
}

/** Files that running the suite at `sha` left changed in the working tree. */
export interface TreeChange {
  sha: string;
  files: string[];
}

export interface RangeResult extends Omit<RangePlan, 'groups'> {
  groups: GroupResult[];
  treeChanges: TreeChange[];
}

export type Verdict = 'pass' | 'fail' | 'not applicable';

const IMPLEMENTATION = new Set(['fix', 'feat', 'refactor', 'perf']);
const NEEDS_TESTS = new Set(['fix', 'feat']);
const TAIL = new Set(['docs', 'chore']);
const MAX_MESSAGES = 5;
const MAX_MESSAGE_LENGTH = 200;
const MAX_TREE_PATHS = 5;

const isUnderSrc = (path: string): boolean => path.startsWith('src/');
const isTestPath = (path: string): boolean => /^(?:tests|benchmarks)\//.test(path);

/** The conventional prefix (`fix` for `fix(core)!: …`), or null. */
export function commitType(subject: string): string | null {
  return /^([a-z]+)(?:\([^)]*\))?!?: /.exec(subject)?.[1] ?? null;
}

const isScaffold = (commit: Commit): boolean =>
  /^chore(?:\([^)]*\))?!?: scaffold\b/.test(commit.subject);

/** Split a range (oldest commit first) into groups and what is outside them. */
export function planRange(commits: readonly Commit[]): RangePlan {
  const plan: RangePlan = { groups: [], testOnly: [], orphans: [], unclassified: [] };
  const grouped = new Set<Commit>();
  let i = 0;
  while (i < commits.length) {
    if (commitType(commits[i]!.subject) !== 'test') {
      i++;
      continue;
    }
    const testCommits: Commit[] = [];
    while (i < commits.length && commitType(commits[i]!.subject) === 'test') {
      testCommits.push(commits[i]!);
      i++;
    }

    // The rest of the group. It ends before the next `test:` commit, and before
    // a `fix:` / `feat:` that follows the docs/chore tail: that is new work.
    const rest: Commit[] = [];
    let implemented = false;
    let inTail = false;
    for (; i < commits.length; i++) {
      const type = commitType(commits[i]!.subject) ?? '';
      if (type === 'test' || (inTail && NEEDS_TESTS.has(type))) break;
      if (IMPLEMENTATION.has(type)) implemented = true;
      else if (implemented && TAIL.has(type)) inTail = true;
      rest.push(commits[i]!);
    }
    if (!implemented) {
      plan.testOnly.push(testCommits);
      continue;
    }
    // A scaffold commit directly before the next `test:` opens the next group.
    const nextIsTest = i < commits.length && commitType(commits[i]!.subject) === 'test';
    if (nextIsTest && isScaffold(rest.at(-1)!)) rest.pop();

    for (const commit of [...testCommits, ...rest]) grouped.add(commit);
    const changed = new Set(testCommits.flatMap((c) => c.files));
    plan.groups.push({
      testCommits,
      t: testCommits.at(-1)!,
      g: rest.at(-1)!,
      testFiles: [...changed].filter((f) => !isUnderSrc(f)),
    });
  }
  for (const commit of commits) {
    if (grouped.has(commit) || !commit.files.some(isUnderSrc)) continue;
    const needsTests = NEEDS_TESTS.has(commitType(commit.subject) ?? '');
    (needsTests ? plan.orphans : plan.unclassified).push(commit);
  }
  return plan;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Read vitest's JSON report; null when it does not have the expected shape. */
export function parseReport(json: unknown, root: string): FileReport[] | null {
  if (!isRecord(json) || !Array.isArray(json.testResults)) return null;
  const prefix = `${root.replaceAll('\\', '/')}/`;
  const files: FileReport[] = [];
  for (const result of json.testResults as unknown[]) {
    if (
      !isRecord(result) ||
      typeof result.name !== 'string' ||
      typeof result.status !== 'string' ||
      !Array.isArray(result.assertionResults)
    ) {
      return null;
    }
    const tests = (result.assertionResults as unknown[]).filter(isRecord);
    const name = result.name.replaceAll('\\', '/');
    const raw = tests.flatMap((t) => (Array.isArray(t.failureMessages) ? t.failureMessages : []));
    files.push({
      path: name.startsWith(prefix) ? name.slice(prefix.length) : name,
      failed: result.status === 'failed',
      tests: tests.length,
      testsFailed: tests.filter((t) => t.status === 'failed').length,
      testsPassed: tests.filter((t) => t.status === 'passed').length,
      messages: [result.message, ...raw]
        .filter((m): m is string => typeof m === 'string' && m.trim() !== '')
        .map((m) => truncate(oneLine(m.replaceAll(`${root}/`, '')))),
    });
  }
  return files;
}

export function evaluateGroup(
  group: Group,
  data: { atT: Run; atG: Run; changedSinceT: readonly string[] },
): GroupResult {
  const { atT, atG } = data;
  const violations: Violation[] = [];
  const own = new Set(group.testFiles);

  const src = [...new Set(group.testCommits.flatMap((c) => c.files))].filter(isUnderSrc);
  if (src.length > 0) {
    violations.push({ condition: 1, detail: `a test: commit changes ${src.join(', ')}` });
  }

  const files = atT.report ?? [];
  const failing = files.filter((f) => f.failed);
  if (atT.exitCode === 0) {
    violations.push({ condition: 2, detail: 'the suite passes at T' });
  } else if (failing.length === 0) {
    // An unhandled error or a vitest that did not start: no test was seen failing.
    violations.push({
      condition: 3,
      detail: atT.report
        ? `vitest exits ${atT.exitCode} at T but reports no failing test file`
        : `vitest exits ${atT.exitCode} at T without a readable report`,
    });
  } else {
    const foreign = failing.filter((f) => !own.has(f.path)).map((f) => f.path);
    if (foreign.length > 0) {
      violations.push({
        condition: 3,
        detail: `failing at T, but not changed by the group's test: commits: ${foreign.join(', ')}`,
      });
    }
  }

  if (atG.exitCode !== 0) {
    const names = (atG.report ?? []).filter((f) => f.failed).map((f) => f.path);
    violations.push({
      condition: 5,
      detail: `the suite fails at G: ${names.join(', ') || `vitest exits ${atG.exitCode}`}`,
    });
  }

  return {
    group,
    violations,
    counts: {
      failed: files.reduce((n, f) => n + f.testsFailed, 0),
      pins: files.filter((f) => own.has(f.path)).reduce((n, f) => n + f.testsPassed, 0),
      notLoaded: failing.filter((f) => f.tests === 0).length,
      setupFailed: failing.filter((f) => f.tests > 0 && f.testsFailed === 0).length,
    },
    messages: [...new Set(failing.flatMap((f) => f.messages))].slice(0, MAX_MESSAGES),
    notTests: group.testFiles.filter((f) => !isTestPath(f)),
    changedSinceT: data.changedSinceT.filter((f) => own.has(f)),
  };
}

export function verdictOf(result: RangeResult): Verdict {
  if (result.orphans.length > 0) return 'fail';
  if (result.groups.some((g) => g.violations.length > 0)) return 'fail';
  return result.groups.length > 0 ? 'pass' : 'not applicable';
}

const truncate = (text: string): string =>
  text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : text;

/** First non-empty line, without control characters. */
function oneLine(text: string): string {
  const line = text.split(/[\r\n]+/).find((l) => l.trim() !== '') ?? '';
  return line.replace(/\p{Cc}\[[0-9;]*m/gu, '').replace(/\p{Cc}/gu, ' ').trim();
}

// Subjects, paths and messages come from the pull request, so they are quoted
// (`q`) before they reach a terminal or a Markdown page.
type Quote = (text: string) => string;
const codeSpan: Quote = (text) => `\`${oneLine(text).replaceAll('`', "'")}\``;

export const renderText = (result: RangeResult): string =>
  render(result, { q: oneLine, title: '', heading: '' });

export const renderMarkdown = (result: RangeResult): string =>
  render(result, { q: codeSpan, title: '## ', heading: '### ' });

function render(
  result: RangeResult,
  style: { q: Quote; title: string; heading: string },
): string {
  const { q } = style;
  const name = (c: Commit): string => `${c.sha.slice(0, 7)} ${q(c.subject)}`;
  const lines = [`${style.title}RED-first: ${verdictOf(result)}`];
  const section = (title: string, items: string[]): void => {
    lines.push('', `${style.heading}${title}`, '', ...items.map((i) => `- ${i}`));
  };

  result.groups.forEach((groupResult, i) => {
    const { group, violations, counts, messages, notTests, changedSinceT } = groupResult;
    const notes = [
      counts.notLoaded > 0 ? `, ${counts.notLoaded} file(s) did not load` : '',
      counts.setupFailed > 0 ? `, ${counts.setupFailed} file(s) failed outside a test` : '',
    ].join('');
    section(`Group ${i + 1}: ${violations.length > 0 ? 'fail' : 'pass'}`, [
      `T: ${name(group.t)}`,
      `G: ${name(group.g)}`,
      ...violations.map((v) => `FAIL condition ${v.condition}: ${q(v.detail)}`),
      `at T: ${counts.failed} tests failed, ${counts.pins} passed in the group's test files (pins)${notes}`,
      ...notTests.map((f) => `to read (condition 1), changed by a test: commit: ${q(f)}`),
      ...messages.map((m) => `to read (condition 4): ${q(m)}`),
      ...(changedSinceT.length > 0
        ? changedSinceT.map((f) => `to read (condition 6), changed after T: ${q(f)}`)
        : ['no test file of the group changed after T (condition 6)']),
    ]);
  });
  if (result.orphans.length > 0) {
    section(
      'FAIL: no tests-first commit',
      result.orphans.map((c) => `${name(c)} changes src/ without a test: commit before it`),
    );
  }
  if (result.unclassified.length > 0) {
    section(
      'To read: commits that change src/ outside a group',
      result.unclassified.map(name),
    );
  }
  if (result.treeChanges.length > 0) {
    section(
      'Note: the suite left changes behind, which were discarded',
      result.treeChanges.map(({ sha, files }) => {
        const shown = files.slice(0, MAX_TREE_PATHS).map(q).join(', ');
        const more = files.length - MAX_TREE_PATHS;
        const rest = more > 0 ? ` and ${more} more` : '';
        return `the suite changed the working tree at ${sha.slice(0, 7)}: ${shown}${rest}`;
      }),
    );
  }
  if (result.testOnly.length > 0) {
    section(
      'Not applicable: test: commits that no implementation follows',
      result.testOnly.flat().map(name),
    );
  }
  return `${lines.join('\n')}\n`;
}
