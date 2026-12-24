import { describe, it, expect } from 'vitest';
import {
  classify,
  parseCommitBody,
  registryUrl,
  renderMarkdown,
  renderText,
  type RangeCommit,
  type ScopeInput,
  type ScopeResult,
} from '../../scripts/lib/dependabot-scope.js';

// `git log -1 --format=%B 438f05c` (#274).
const SINGLE = `chore(deps-dev): Bump vite from 8.4.2 to 8.4.4 (#274)

Bumps [vite](https://github.com/vitejs/vite/tree/HEAD/packages/vite) from 8.4.2 to 8.4.4.
- [Release notes](https://github.com/vitejs/vite/releases)
- [Changelog](https://github.com/vitejs/vite/blob/main/packages/vite/CHANGELOG.md)
- [Commits](https://github.com/vitejs/vite/commits/v8.4.4/packages/vite)

---
updated-dependencies:
- dependency-name: vite
  dependency-version: 8.4.4
  dependency-type: direct:development
  update-type: version-update:semver-patch
...

Signed-off-by: dependabot[bot] <support@github.com>
Co-authored-by: dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>
`;

// `git log -1 --format=%B 83edccd` (#271).
const GROUPED = `chore(deps-dev): Bump the build group with 2 updates (#271)

Bumps the build group with 2 updates: [oxlint](https://github.com/oxc-project/oxc/tree/HEAD/npm/oxlint) and [tsx](https://github.com/privatenumber/tsx).


Updates \`oxlint\` from 1.97.0 to 1.98.0
- [Release notes](https://github.com/oxc-project/oxc/releases)
- [Changelog](https://github.com/oxc-project/oxc/blob/main/npm/oxlint/CHANGELOG.md)
- [Commits](https://github.com/oxc-project/oxc/commits/oxlint_v1.98.0/npm/oxlint)

Updates \`tsx\` from 4.23.15 to 4.23.16
- [Release notes](https://github.com/privatenumber/tsx/releases)
- [Changelog](https://github.com/privatenumber/tsx/blob/master/release.config.cjs)
- [Commits](https://github.com/privatenumber/tsx/compare/v4.23.15...v4.23.16)

---
updated-dependencies:
- dependency-name: oxlint
  dependency-version: 1.98.0
  dependency-type: direct:development
  update-type: version-update:semver-minor
  dependency-group: build
- dependency-name: tsx
  dependency-version: 4.23.16
  dependency-type: direct:development
  update-type: version-update:semver-patch
  dependency-group: build
...

Signed-off-by: dependabot[bot] <support@github.com>
Co-authored-by: dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>
`;

const NOW = new Date('2026-12-24T00:00:00Z');
const OLD = '2026-12-01T00:00:00.000Z';
const VERSION = '4.11.1';

type Fields = Record<string, string | undefined>;

/** A block entry: an eligible fast-check patch, with fields replaced or removed. */
const entry = (over: Fields = {}): string => {
  const fields: Fields = {
    'dependency-name': 'fast-check',
    'dependency-version': VERSION,
    'dependency-type': 'direct:development',
    'update-type': 'version-update:semver-patch',
    ...over,
  };
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value], i) => `${i === 0 ? '-' : ' '} ${key}: ${value}`)
    .join('\n');
};
const body = (...entries: string[]): string =>
  `chore(deps-dev): Bump\n\n---\nupdated-dependencies:\n${entries.join('\n')}\n...\n`;

const commit = (over: Partial<RangeCommit> = {}): RangeCommit => ({
  sha: '0123456789abcdef',
  author: 'dependabot[bot]',
  parents: 1,
  body: body(entry()),
  ...over,
});
const input = (over: Partial<ScopeInput> = {}): ScopeInput => ({
  commits: [commit()],
  files: ['package.json', 'pnpm-lock.yaml'],
  ...over,
});
const withBody = (...entries: string[]): ScopeInput =>
  input({ commits: [commit({ body: body(...entries) })] });

async function run(
  data: ScopeInput,
  answer: (url: string) => unknown = () => ({ time: { [VERSION]: OLD, '4.23.16': OLD } }),
): Promise<ScopeResult & { urls: string[] }> {
  const urls: string[] = [];
  const result = await classify(data, {
    now: NOW,
    fetchJson: async (url) => {
      urls.push(url);
      return answer(url);
    },
  });
  return { ...result, urls };
}

const conditions = (result: ScopeResult) => result.reasons.map((r) => r.condition);
const reasonLines = (result: ScopeResult): string[] => {
  const lines = renderText(result).split('\n');
  return lines.slice(lines.indexOf('Reasons') + 2).filter((l) => l !== '');
};

describe('dependabot-scope/parseCommitBody', () => {
  it('reads the block of a real single-dependency commit', () => {
    expect(parseCommitBody(SINGLE)).toEqual({
      ok: true,
      dependencies: [
        {
          name: 'vite',
          version: '8.4.4',
          type: 'direct:development',
          updateType: 'version-update:semver-patch',
        },
      ],
    });
  });

  it('reads both entries of a real grouped commit, ignoring unknown keys', () => {
    const parsed = parseCommitBody(GROUPED);
    expect(parsed.ok && parsed.dependencies.map((d) => [d.name, d.updateType])).toEqual([
      ['oxlint', 'version-update:semver-minor'],
      ['tsx', 'version-update:semver-patch'],
    ]);
  });

  it('unquotes a double-quoted name, as Dependabot writes scoped ones', () => {
    const parsed = parseCommitBody(body(entry({ 'dependency-name': '"@types/node"' })));
    expect(parsed.ok && parsed.dependencies[0]!.name).toBe('@types/node');
  });

  it('accepts CRLF line ends', () => {
    expect(parseCommitBody(body(entry()).replaceAll('\n', '\r\n')).ok).toBe(true);
  });

  it.for([
    ['no block', 'chore: a\n\nBumps a.\n'],
    ['no end line', `---\nupdated-dependencies:\n${entry()}\n`],
    ['no entry', '---\nupdated-dependencies:\n...\n'],
    ['two blocks', `${body(entry())}${body(entry())}`],
    ['a line that is not key: value', body(entry(), '  nonsense')],
    ['a key before the first item', body('  dependency-name: a')],
    ['a nested list', body(entry(), '  directories:', '  - /')],
    ['an unclosed quote', body(entry({ 'dependency-name': '"@types/node' }))],
    ['a flow value', body(entry({ 'dependency-version': '[1.0.0]' }))],
    ['a repeated key', body(entry(), '  dependency-type: direct:development')],
    ['an entry without a name', body(entry({ 'dependency-name': undefined }))],
  ] as const)('refuses %s', ([, text]) => {
    expect(parseCommitBody(text).ok).toBe(false);
  });
});

describe('dependabot-scope/registryUrl', () => {
  it('escapes the slash of a scoped name and keeps the @', () => {
    expect(registryUrl('@types/node')).toBe('https://registry.npmjs.org/@types%2Fnode');
    expect(registryUrl('fast-check')).toBe('https://registry.npmjs.org/fast-check');
  });

  it('does not let a name change the path or the query', () => {
    expect(registryUrl('a/../b?c#d')).toBe('https://registry.npmjs.org/a%2F..%2Fb%3Fc%23d');
  });
});

describe('dependabot-scope/classify', () => {
  it('is eligible for a patch of an allowed development dependency', async () => {
    const result = await run(input());
    expect(result.reasons).toEqual([]);
    expect(result.verdict).toBe('eligible');
    expect(result.urls).toEqual(['https://registry.npmjs.org/fast-check']);
    expect(result.dependencies.map((d) => d.ageDays)).toEqual([23]);
  });

  it.for([
    ['a human commit after the bump', commit({ author: 'A Person', body: 'fix: a\n' })],
    ['a human commit that carries a block', commit({ author: 'A Person' })],
    ['a merge commit', commit({ parents: 2 })],
    ['a Dependabot commit without a block', commit({ body: 'chore: a\n' })],
    ['a block that does not parse', commit({ body: body('  nonsense') })],
  ] as const)('condition 1: holds %s', async ([, extra]) => {
    const result = await run(input({ commits: [commit(), extra] }));
    expect(result.verdict).toBe('held');
    expect(conditions(result)).toEqual([1]);
  });

  it('condition 1: holds a range without a commit', async () => {
    const result = await run(input({ commits: [] }));
    expect(result.verdict).toBe('held');
    expect(conditions(result)).toEqual([1]);
  });

  it.for(['direct:production', 'indirect', undefined])(
    'condition 2: holds dependency-type %s',
    async (type) => {
      const result = await run(withBody(entry({ 'dependency-type': type })));
      expect(conditions(result)).toEqual([2]);
      expect(result.urls).toEqual([]);
    },
  );

  it.for(['version-update:semver-minor', 'version-update:semver-major', undefined])(
    'condition 3: holds update-type %s',
    async (updateType) => {
      const result = await run(withBody(entry({ 'update-type': updateType })));
      expect(conditions(result)).toEqual([3]);
      expect(result.urls).toEqual([]);
    },
  );

  it.for([
    ['tsup', 'runs in the release workflow'],
    ['typescript', 'runs in the release workflow'],
    ['"@changesets/cli"', 'runs in the release workflow'],
    ['"@changesets/changelog-github"', 'runs in the release workflow'],
    ['vite', 'not decided by the owner yet'],
    ['"@types/node"', 'not decided by the owner yet'],
    ['"@types/mdast"', 'not decided by the owner yet'],
    ['"@types/picomatch"', 'not decided by the owner yet'],
    ['left-pad', 'not on the allow list'],
    ['constructor', 'not on the allow list'],
  ] as const)('condition 4: holds %s, as %s', async ([name, why]) => {
    const result = await run(withBody(entry({ 'dependency-name': name })));
    expect(conditions(result)).toEqual([4]);
    expect(reasonLines(result)).toEqual([`- ${name.replaceAll('"', '')}: ${why}`]);
    expect(result.urls).toEqual([]);
  });

  it.for(['fast-check', 'tinybench', 'oxlint', 'tsx', 'vitest'])('allows %s', async (name) => {
    expect((await run(withBody(entry({ 'dependency-name': name })))).verdict).toBe('eligible');
  });

  it.for([
    'website/package.json',
    '.github/workflows/ci.yml',
    'src/cli.ts',
    'pnpm-workspace.yaml',
  ])('condition 5: holds a change of %s', async (path) => {
    const result = await run(input({ files: ['package.json', path] }));
    expect(conditions(result)).toEqual([5]);
    expect(reasonLines(result)[0]).toContain(path);
  });

  it.for([
    ['2026-12-21T00:00:00.000Z', 'eligible', []],
    ['2026-12-21T00:00:00.001Z', 'held', [6]],
    ['2026-12-25T00:00:00.000Z', 'held', [6]],
  ] as const)('condition 6: a version published at %s is %s', async ([time, verdict, failed]) => {
    const result = await run(input(), () => ({ time: { [VERSION]: time } }));
    expect(result.verdict).toBe(verdict);
    expect(conditions(result)).toEqual(failed);
  });

  it.for<[string, () => unknown]>([
    [
      'a failed lookup',
      () => {
        throw new Error('HTTP 500');
      },
    ],
    ['an answer that is not an object', () => null],
    ['no time map', () => ({})],
    ['no time for the version', () => ({ time: { '1.0.0': OLD } })],
    ['a time that is not a string', () => ({ time: { [VERSION]: 0 } })],
    ['a time that is not a date', () => ({ time: { [VERSION]: 'yesterday' } })],
  ])('condition 6: holds %s as "publish age unknown"', async ([, answer]) => {
    const result = await run(input(), answer);
    expect(conditions(result)).toEqual([6]);
    expect(reasonLines(result)).toEqual(['- fast-check: publish age unknown']);
  });

  it('condition 6: holds an entry without a version, without a lookup', async () => {
    const result = await run(withBody(entry({ 'dependency-version': undefined })));
    expect(reasonLines(result)).toEqual(['- fast-check: publish age unknown']);
    expect(result.urls).toEqual([]);
  });

  it('holds the real grouped commit for its minor entry only', async () => {
    const result = await run(input({ commits: [commit({ body: GROUPED })] }));
    expect(result.verdict).toBe('held');
    expect(reasonLines(result)).toEqual([
      '- oxlint: update-type is not version-update:semver-patch: version-update:semver-minor',
    ]);
    // Only what passed conditions 2 to 4 is looked up.
    expect(result.urls).toEqual(['https://registry.npmjs.org/tsx']);
  });

  it('holds the real single commit, since vite is not decided', async () => {
    const result = await run(input({ commits: [commit({ body: SINGLE })] }));
    expect(reasonLines(result)).toEqual(['- vite: not decided by the owner yet']);
  });

  it('lists every reason, across all commits', async () => {
    const result = await run({
      commits: [
        commit({ body: body(entry({ 'dependency-type': 'indirect', 'update-type': undefined })) }),
        commit({ body: body(entry({ 'dependency-name': 'vite' })) }),
        commit({ author: 'A Person' }),
      ],
      files: ['website/pnpm-lock.yaml'],
    });
    expect(conditions(result)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('dependabot-scope/render', () => {
  it('prints the verdict first, then one line per dependency', async () => {
    const eligible = renderText(await run(input()));
    expect(eligible.split('\n')[0]).toBe('Dependabot scope: eligible');
    expect(eligible).toContain(
      '- fast-check 4.11.1, direct:development, version-update:semver-patch, 23 days old',
    );
    const held = renderText(await run(withBody(entry({ 'dependency-name': 'vite' }))));
    expect(held.split('\n')[0]).toBe('Dependabot scope: held');
    expect(held).toContain('version-update:semver-patch, age not checked');
  });

  it('says so when the age is unknown', async () => {
    const result = await run(input(), () => ({}));
    expect(renderText(result)).toContain('version-update:semver-patch, age unknown');
  });

  it('keeps text from commits and paths inside one line and one code span', async () => {
    const result = await run({
      commits: [
        commit({ body: body(entry({ 'dependency-name': '`</code> <img src=x> ``` a' })) }),
        commit({ author: 'evil`\n## Dependabot scope: eligible' }),
      ],
      files: ['a`\n::error::x'],
    });
    const markdown = renderMarkdown(result);
    expect(markdown.split('\n')[0]).toBe('## Dependabot scope: held');
    expect(markdown).toContain("`'</code> <img src=x> ''' a`");
    expect(markdown).not.toMatch(/^## Dependabot scope: eligible/m);
    const text = renderText(result);
    expect(text).not.toMatch(/^(?:## |::)/m);
    expect(text).not.toMatch(/(?!\n)\p{Cc}/u);
  });

  it('strips control characters', async () => {
    const result = await run(input({ files: ['\u001B[31mred\u0007'] }));
    expect(renderText(result)).not.toMatch(/(?!\n)\p{Cc}/u);
    expect(renderText(result)).toContain('red');
  });
});
