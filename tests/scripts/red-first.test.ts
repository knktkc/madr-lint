import { describe, it, expect } from 'vitest';
import {
  commitType,
  evaluateGroup,
  parseReport,
  planRange,
  renderMarkdown,
  renderText,
  verdictOf,
  type Commit,
  type Group,
  type GroupResult,
  type RangeResult,
  type Run,
} from '../../scripts/lib/red-first.js';

const ROOT = '/repo';

/** Commits numbered c1, c2, … from [subject, ...changed files] rows. */
function commits(...rows: [subject: string, ...files: string[]][]): Commit[] {
  return rows.map(([subject, ...files], i) => ({ sha: `c${i + 1}`, subject, files }));
}

function onlyGroup(range: Commit[]): Group {
  const { groups } = planRange(range);
  expect(groups).toHaveLength(1);
  return groups[0]!;
}

// The shapes below were observed from `vitest run --reporter=json` (vitest 5.1).
const assertion = (status: string, ...failureMessages: string[]) => ({ status, failureMessages });
const file = (path: string, status: string, assertionResults: unknown[], message = '') => ({
  name: `${ROOT}/${path}`,
  status,
  message,
  assertionResults,
});
const run = (exitCode: number, ...testResults: unknown[]): Run => ({
  exitCode,
  report: parseReport({ testResults }, ROOT),
});

const RED = run(
  1,
  file('tests/a.test.ts', 'failed', [
    assertion('failed', 'AssertionError: expected 1 to be 2\n    at /repo/tests/a.test.ts:2:55'),
    assertion('passed'),
  ]),
  file('tests/other.test.ts', 'passed', [assertion('passed'), assertion('passed')]),
);
const GREEN = run(0, file('tests/a.test.ts', 'passed', [assertion('passed')]));

const GROUP = onlyGroup(commits(['test: a', 'tests/a.test.ts'], ['fix: a', 'src/a.ts']));
const evaluate = (atT: Run, atG: Run = GREEN, group = GROUP, changed: string[] = []): GroupResult =>
  evaluateGroup(group, { atT, atG, changedSinceT: changed });
const none: RangeResult = {
  groups: [],
  testOnly: [],
  orphans: [],
  unclassified: [],
  treeChanges: [],
};
const failedConditions = (result: GroupResult) => result.violations.map((v) => v.condition);

describe('red-first/commitType', () => {
  it.for([
    ['fix: a', 'fix'],
    ['chore(deps-dev): Bump vite from 8.4.2 to 8.4.4', 'chore'],
    ['feat!: a', 'feat'],
    ['fix(core)!: a', 'fix'],
    ['Version Packages (#277)', null],
    ['Bump vite from 8.4.2 to 8.4.4', null],
    ['testing: a', 'testing'],
    ['fix a: b', null],
  ] as const)('%s -> %s', ([subject, type]) => {
    expect(commitType(subject)).toBe(type);
  });
});

describe('red-first/planRange', () => {
  it('splits a range into groups, with the docs and chore tail in the group', () => {
    const { groups, orphans, testOnly } = planRange(
      commits(
        ['test: a', 'tests/a.test.ts'],
        ['test(core): a2', 'tests/a2.test.ts'],
        ['fix: a', 'src/a.ts'],
        ['docs: a', 'README.md'],
        ['chore: changeset', '.changeset/a.md'],
        ['test: b', 'tests/b.test.ts'],
        ['feat(core)!: b', 'src/b.ts'],
      ),
    );
    expect(groups.map((g) => [g.t.sha, g.g.sha, g.testFiles])).toEqual([
      ['c2', 'c5', ['tests/a.test.ts', 'tests/a2.test.ts']],
      ['c6', 'c7', ['tests/b.test.ts']],
    ]);
    expect(orphans).toEqual([]);
    expect(testOnly).toEqual([]);
  });

  it('does not make a group of a test run that no implementation follows', () => {
    const { groups, testOnly } = planRange(
      commits(['test: drop an unused counter', 'tests/a.test.ts'], ['docs: a', 'README.md']),
    );
    expect(groups).toEqual([]);
    expect(testOnly.map((r) => r.map((c) => c.sha))).toEqual([['c1']]);
  });

  it('keeps a test-only run apart from the group after it', () => {
    const { groups, testOnly } = planRange(
      commits(['test: a'], ['docs: a'], ['test: b'], ['perf: b', 'src/b.ts']),
    );
    expect(testOnly.map((r) => r.map((c) => c.sha))).toEqual([['c1']]);
    expect(groups.map((g) => [g.t.sha, g.g.sha])).toEqual([['c3', 'c4']]);
  });

  it('leaves a scaffold commit out of the previous group and out of the checked files', () => {
    const { groups, orphans } = planRange(
      commits(
        ['test: a', 'tests/a.test.ts'],
        ['fix: a', 'src/a.ts'],
        ['chore: scaffold madr/b', 'src/rules/b/index.ts'],
        ['test: b', 'tests/b.test.ts'],
        ['feat: b', 'src/rules/b/index.ts'],
      ),
    );
    expect(groups.map((g) => [g.t.sha, g.g.sha])).toEqual([
      ['c1', 'c2'],
      ['c4', 'c5'],
    ]);
    expect(groups[1]!.testCommits.map((c) => c.sha)).toEqual(['c4']);
    expect(orphans).toEqual([]);
  });

  it('reports fix: and feat: under src/ that no test: commit precedes', () => {
    const { orphans } = planRange(
      commits(
        ['fix: a', 'src/a.ts'],
        ['feat: b', 'src/b.ts'],
        ['fix: ci', '.github/workflows/ci.yml'],
        ['test: c', 'tests/c.test.ts'],
        ['fix: c', 'src/c.ts'],
      ),
    );
    expect(orphans.map((c) => c.sha)).toEqual(['c1', 'c2']);
  });

  it('ends a group at its docs tail, so a later fix: needs its own tests', () => {
    const { groups, orphans } = planRange(
      commits(
        ['test: a', 'tests/a.test.ts'],
        ['fix: a', 'src/a.ts'],
        ['docs: a', 'README.md'],
        ['fix: b', 'src/b.ts'],
      ),
    );
    expect(groups.map((g) => g.g.sha)).toEqual(['c3']);
    expect(orphans.map((c) => c.sha)).toEqual(['c4']);
  });

  it.for([
    'refactor: a',
    'perf: a',
    'chore(deps-dev): Bump vite from 8.4.2 to 8.4.4',
    'Bump vite from 8.4.2 to 8.4.4',
    'Version Packages',
  ])('finds nothing to check in "%s" alone', (subject) => {
    expect(planRange(commits([subject, 'package.json', 'pnpm-lock.yaml']))).toEqual({
      groups: [],
      testOnly: [],
      orphans: [],
      unclassified: [],
    });
  });

  it.for([
    'Fix: a',
    'fix : a',
    'fix:a',
    'fixup! fix: a',
    'chore: a',
    'docs: a',
    'build: a',
    'refactor: a',
    'perf(core): a',
    'Tidy up',
  ])('lists "%s" as a commit to read when it changes src/ outside a group', (subject) => {
    const alone = planRange(commits([subject, 'src/a.ts']));
    expect(alone).toMatchObject({ unclassified: [{ sha: 'c1' }] });
    expect(alone.orphans).toEqual([]);
  });

  it.for(['Fix: a', 'fix:a', 'chore: a', 'Tidy up'])(
    'lists "%s" after a test: commit too, since it makes no group',
    (subject) => {
      const plan = planRange(commits(['test: a', 'tests/a.test.ts'], [subject, 'src/a.ts']));
      expect(plan.groups).toEqual([]);
      expect(plan).toMatchObject({ unclassified: [{ sha: 'c2' }] });
    },
  );

  it('lists a test-only commit and a scaffold commit under src/, but no group member or orphan', () => {
    const plan = planRange(
      commits(
        ['fix: orphan', 'src/o.ts'],
        ['test: only', 'src/t.ts'],
        ['docs: a', 'README.md'],
        ['test: a', 'tests/a.test.ts'],
        ['refactor: a', 'src/a.ts'],
        ['chore: a', 'src/a.ts'],
        ['chore: scaffold madr/b', 'src/rules/b/index.ts'],
        ['test: b', 'tests/b.test.ts'],
        ['feat: b', 'src/rules/b/index.ts'],
      ),
    );
    expect(plan.orphans.map((c) => c.sha)).toEqual(['c1']);
    expect(plan).toMatchObject({ unclassified: [{ sha: 'c2' }, { sha: 'c7' }] });
  });

  it('judges a merge commit by the files that the merge itself changed', () => {
    const plan = planRange(
      commits(["Merge branch 'main' into feat/a"], ['fix: sneaky merge', 'src/a.ts']),
    );
    expect(plan.orphans.map((c) => c.sha)).toEqual(['c2']);
    expect(plan.unclassified).toEqual([]);
  });
});

describe('red-first/parseReport', () => {
  it('returns null for something that is not a vitest report', () => {
    expect(parseReport({}, ROOT)).toBeNull();
    expect(parseReport(null, ROOT)).toBeNull();
    expect(parseReport({ testResults: [{ name: 1 }] }, ROOT)).toBeNull();
  });

  it('makes paths relative to the repository, with forward slashes', () => {
    const report = parseReport(
      { testResults: [{ name: 'D:\\repo\\tests\\a.test.ts', status: 'passed', message: '', assertionResults: [] }] },
      'D:\\repo',
    );
    expect(report?.map((f) => f.path)).toEqual(['tests/a.test.ts']);
  });
});

describe('red-first/evaluateGroup', () => {
  it('passes a group that is red at T and green at G, and counts pins in its own files only', () => {
    const result = evaluate(RED, GREEN, GROUP, ['tests/a.test.ts', 'tests/unrelated.test.ts']);
    expect(result.violations).toEqual([]);
    expect(result.counts).toEqual({ failed: 1, pins: 1, notLoaded: 0, setupFailed: 0 });
    expect(result.messages).toEqual(['AssertionError: expected 1 to be 2']);
    expect(result.changedSinceT).toEqual(['tests/a.test.ts']);
  });

  it('condition 1: fails when a test: commit changes src/', () => {
    const group = onlyGroup(
      commits(['test: a', 'tests/a.test.ts', 'src/a.ts'], ['fix: a', 'src/a.ts']),
    );
    const result = evaluate(RED, GREEN, group);
    expect(failedConditions(result)).toEqual([1]);
    expect(result.violations[0]!.detail).toContain('src/a.ts');
  });

  it('lists what a test: commit changes outside src/, tests/ and benchmarks/, without failing', () => {
    const group = onlyGroup(
      commits(
        [
          'test: a',
          'tests/a.test.ts',
          'tests/fixtures/a.md',
          'benchmarks/a/bench.ts',
          'scripts/impl.ts',
          'package.json',
          'vitest.config.ts',
        ],
        ['fix: a', 'src/a.ts'],
      ),
    );
    const result = evaluate(RED, GREEN, group);
    expect(result.violations).toEqual([]);
    expect(result.notTests).toEqual(['scripts/impl.ts', 'package.json', 'vitest.config.ts']);
    expect(renderText({ ...none, groups: [result] })).toContain(
      'to read (condition 1), changed by a test: commit: scripts/impl.ts',
    );
  });

  it('condition 2: fails when the suite passes at T', () => {
    expect(failedConditions(evaluate(GREEN))).toEqual([2]);
  });

  it('condition 3: fails when a file outside the group fails at T', () => {
    const atT = run(
      1,
      file('tests/a.test.ts', 'failed', [assertion('failed', 'AssertionError: a')]),
      file('tests/other.test.ts', 'failed', [assertion('failed', 'AssertionError: b')]),
    );
    const result = evaluate(atT);
    expect(failedConditions(result)).toEqual([3]);
    expect(result.violations[0]!.detail).toContain('tests/other.test.ts');
    expect(result.violations[0]!.detail).not.toContain('tests/a.test.ts');
  });

  it('condition 3: fails when vitest exits non-zero without a failing file or a report', () => {
    // An unhandled error after the tests: exit 1, every file "passed".
    const unhandled = run(1, file('tests/a.test.ts', 'passed', [assertion('passed')]));
    expect(failedConditions(evaluate(unhandled))).toEqual([3]);
    expect(failedConditions(evaluate({ exitCode: 1, report: null }))).toEqual([3]);
  });

  it('condition 5: fails when the suite fails at G', () => {
    const result = evaluate(RED, RED);
    expect(failedConditions(result)).toEqual([5]);
    expect(result.violations[0]!.detail).toContain('tests/a.test.ts');
  });

  it('counts a file that did not load, and shows its message', () => {
    const atT = run(
      1,
      file(
        'tests/a.test.ts',
        'failed',
        [],
        "Cannot find module '../src/a.js' imported from /repo/tests/a.test.ts",
      ),
    );
    const result = evaluate(atT);
    expect(result.violations).toEqual([]);
    expect(result.counts).toEqual({ failed: 0, pins: 0, notLoaded: 1, setupFailed: 0 });
    expect(result.messages).toEqual([
      "Cannot find module '../src/a.js' imported from tests/a.test.ts",
    ]);
  });

  it('counts a file whose hook failed: failed, with only skipped tests', () => {
    const result = evaluate(run(1, file('tests/a.test.ts', 'failed', [assertion('skipped')])));
    expect(result.violations).toEqual([]);
    expect(result.counts).toEqual({ failed: 0, pins: 0, notLoaded: 0, setupFailed: 1 });
  });

  it('shows at most 5 distinct messages', () => {
    const messages = ['m1', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6'];
    const atT = run(
      1,
      file('tests/a.test.ts', 'failed', messages.map((m) => assertion('failed', `Error: ${m}`))),
    );
    expect(evaluate(atT).messages).toEqual([1, 2, 3, 4, 5].map((n) => `Error: m${n}`));
  });
});

describe('red-first/verdict and summary', () => {
  const firstLine = (result: RangeResult) => renderText(result).split('\n')[0];

  it('is "not applicable" without a group', () => {
    const result = { ...none, testOnly: [commits(['test: cleanup', 'tests/a.test.ts'])] };
    expect(verdictOf(none)).toBe('not applicable');
    expect(firstLine(result)).toBe('RED-first: not applicable');
    expect(renderText(result)).toContain('test: cleanup');
  });

  it('is "pass" when every group passes and "fail" when one does not', () => {
    expect(firstLine({ ...none, groups: [evaluate(RED)] })).toBe('RED-first: pass');
    expect(firstLine({ ...none, groups: [evaluate(RED), evaluate(GREEN)] })).toBe('RED-first: fail');
  });

  it('is "fail" for an implementation without tests, even when no group exists', () => {
    const result = { ...none, orphans: commits(['fix: a', 'src/a.ts']) };
    expect(firstLine(result)).toBe('RED-first: fail');
    expect(renderText(result)).toContain('no tests-first commit');
  });

  it('lists commits to read without changing the verdict', () => {
    const result = { ...none, unclassified: commits(['Fix: a', 'src/a.ts']) };
    expect(firstLine(result)).toBe('RED-first: not applicable');
    expect(renderText(result)).toContain('To read: commits that change src/ outside a group');
    expect(renderText(result)).toContain('- c1 Fix: a');
  });

  it('notes a suite that changed the working tree, with at most 5 paths', () => {
    const sha = '0123456789abcdef';
    const few = { ...none, treeChanges: [{ sha, files: ['a.ts', 'b`.ts'] }] };
    expect(renderText(few)).toContain('- the suite changed the working tree at 0123456: a.ts, b`.ts\n');
    expect(renderMarkdown(few)).toContain("at 0123456: `a.ts`, `b'.ts`\n");
    const many = { ...none, treeChanges: [{ sha, files: ['1', '2', '3', '4', '5', '6', '7'] }] };
    expect(renderText(many)).toContain('at 0123456: 1, 2, 3, 4, 5 and 2 more\n');
  });

  it('keeps commit subjects from breaking out of their Markdown code span', () => {
    const orphans = commits(['fix: `</code> <img src=x> ``` a', 'src/a.ts']);
    const markdown = renderMarkdown({ ...none, orphans });
    expect(markdown).toContain('RED-first: fail');
    expect(markdown).toContain("`fix: '</code> <img src=x> ''' a`");
  });
});
