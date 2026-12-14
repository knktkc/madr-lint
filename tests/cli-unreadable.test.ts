import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// #257: a subdirectory the walk cannot read, or an ADR file the lint cannot
// read, stops every mode with one line on stderr and exit 2. Nothing is
// written: no cache, no baseline, no fixed file.

const TSX_ESM = pathToFileURL(
  join(import.meta.dirname, '../node_modules/tsx/dist/esm/index.mjs'),
).href;
const CLI = join(import.meta.dirname, '../src/cli.ts');

function runCli(cwd: string, args: string[]) {
  const r = spawnSync(process.execPath, [`--import=${TSX_ESM}`, CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, NO_COLOR: '1' },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const cannotChmod = process.platform === 'win32' || process.getuid?.() === 0;

// A v2 body-list ADR whose status --fix rewrites to `accepted`. It sorts
// before the unreadable file, so a fix written before every file was read
// would show up here.
const FIXABLE = '# T\n\n- Status: Accepted\n';
const FIXABLE_PATH = 'docs/adr/0001-a.md';
const CONFIG = JSON.stringify({
  rules: { 'madr/status-enum': ['error', { caseSensitive: true }] },
});

interface Case {
  name: string;
  /** Path made unreadable, relative to the project. */
  locked: string;
  /** Mode restored before cleanup. */
  restore: number;
  setup: (dir: string) => void;
  line: string;
  /** Path given on the command line, and its line, when not `locked`. */
  arg?: { path: string; line: string };
}

const CASES: Case[] = [
  {
    name: 'an unreadable subdirectory',
    locked: 'docs/adr/locked',
    restore: 0o755,
    setup: (dir) => {
      mkdirSync(join(dir, 'docs/adr/locked'), { recursive: true });
      writeFileSync(join(dir, 'docs/adr/locked/0002-b.md'), FIXABLE);
    },
    line: 'Cannot read directory "docs/adr/locked": permission denied (EACCES).',
  },
  {
    name: 'an unreadable ADR file',
    locked: 'docs/adr/0002-b.md',
    restore: 0o644,
    setup: (dir) => {
      writeFileSync(join(dir, 'docs/adr/0002-b.md'), FIXABLE);
    },
    line: 'Cannot read file "docs/adr/0002-b.md": permission denied (EACCES).',
  },
  {
    // The target cannot even be looked up, so the line names the target as
    // given and does not say whether it is a file or a directory.
    name: 'a target under a directory that cannot be searched',
    locked: 'docs',
    restore: 0o755,
    setup: () => {},
    line: 'Cannot read "docs/adr": permission denied (EACCES).',
    arg: {
      path: 'docs/adr/0001-a.md',
      line: 'Cannot read "docs/adr/0001-a.md": permission denied (EACCES).',
    },
  },
];

const MODE_ARGS: string[][] = [
  [],
  ['--no-cache'],
  ['--format', 'json'],
  ['--format', 'sarif'],
  ['--format', 'github'],
  ['--fix'],
  ['--fix-dry-run'],
  ['--fix-dry-run', '--format', 'json'],
  ['--update-baseline'],
  ['--update-baseline', '--no-cache'],
];
const MODES = MODE_ARGS.map((args) => ({ args, label: args.join(' ') || '(no flags)' }));

describe.skipIf(cannotChmod)('CLI unreadable paths (#257)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'madr-lint-cli-unreadable-'));
    mkdirSync(join(dir, 'docs/adr'), { recursive: true });
    writeFileSync(join(dir, FIXABLE_PATH), FIXABLE);
    writeFileSync(join(dir, '.madrlintrc.json'), CONFIG);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runLocked(c: Case, args: string[]) {
    const locked = join(dir, c.locked);
    chmodSync(locked, 0o000);
    try {
      return runCli(dir, args);
    } finally {
      chmodSync(locked, c.restore);
    }
  }

  describe.for(CASES)('$name', (c) => {
    const name = 'stops with one line and exit 2, writing nothing: $label';
    it.for(MODES)(name, { timeout: 30_000 }, ({ args }) => {
      c.setup(dir);
      const r = runLocked(c, args);
      expect.soft(r.stderr).toBe(`${c.line}\n`);
      expect.soft(r.stdout).toBe('');
      expect.soft(existsSync(join(dir, '.madr-lint'))).toBe(false);
      expect.soft(readFileSync(join(dir, FIXABLE_PATH), 'utf8')).toBe(FIXABLE);
      expect(r.status).toBe(2);
    });

    it('does the same for the path given on the command line', () => {
      c.setup(dir);
      const arg = c.arg ?? { path: c.locked, line: c.line };
      const r = runLocked(c, [arg.path]);
      expect.soft(r.stderr).toBe(`${arg.line}\n`);
      expect.soft(r.stdout).toBe('');
      expect(r.status).toBe(2);
    }, 30_000);

    // A cache hit needs the content hash, so a warm cache cannot hide a file
    // that cannot be read, and the manifest is left as it was.
    it('is not hidden by a warm cache, which stays unchanged', () => {
      c.setup(dir);
      const warm = runCli(dir, []);
      expect(warm.status).toBe(1);
      const manifest = join(dir, '.madr-lint/cache/manifest.json');
      const before = readFileSync(manifest);
      const r = runLocked(c, []);
      expect.soft(r.stderr).toBe(`${c.line}\n`);
      expect.soft(readFileSync(manifest).equals(before)).toBe(true);
      expect(r.status).toBe(2);
    }, 30_000);

    it('leaves an existing baseline byte-identical under --update-baseline', () => {
      c.setup(dir);
      mkdirSync(join(dir, '.madr-lint'));
      const baseline = join(dir, '.madr-lint/baseline.json');
      const content = '{"version":1,"entries":{}}\n';
      writeFileSync(baseline, content);
      const r = runLocked(c, ['--update-baseline']);
      expect.soft(r.stderr).toBe(`${c.line}\n`);
      expect.soft(readFileSync(baseline, 'utf8')).toBe(content);
      expect(r.status).toBe(2);
    }, 30_000);
  });

  it('stops for a file given on the command line under an unreadable subdirectory', () => {
    mkdirSync(join(dir, 'docs/adr/sub'));
    writeFileSync(join(dir, 'docs/adr/sub/0002-b.md'), FIXABLE);
    const r = runLocked(
      { name: '', locked: 'docs/adr/sub', restore: 0o755, setup: () => {}, line: '' },
      ['docs/adr/sub/0002-b.md'],
    );
    expect.soft(r.stderr).toBe(
      'Cannot read "docs/adr/sub/0002-b.md": permission denied (EACCES).\n',
    );
    expect.soft(r.stdout).toBe('');
    expect(r.status).toBe(2);
  }, 30_000);

  // The fixable file stays readable, outside the lock, and is passed first, so
  // a fix or a cache written before the second path fails would show here.
  const SUB_MODES = [
    ['--fix'],
    ['--update-baseline'],
    ['--fix-dry-run'],
    ['--format', 'json'],
    ['--no-cache'],
  ].map((args) => ({ args, label: args.join(' ') }));
  it.for(SUB_MODES)(
    'writes nothing when a later path is under an unreadable subdirectory: $label',
    { timeout: 30_000 },
    ({ args }) => {
      mkdirSync(join(dir, 'docs/adr/sub'));
      writeFileSync(join(dir, 'docs/adr/sub/0002-b.md'), FIXABLE);
      const r = runLocked(
        { name: '', locked: 'docs/adr/sub', restore: 0o755, setup: () => {}, line: '' },
        [FIXABLE_PATH, 'docs/adr/sub/0002-b.md', ...args],
      );
      expect.soft(r.stderr).toBe(
        'Cannot read "docs/adr/sub/0002-b.md": permission denied (EACCES).\n',
      );
      expect.soft(r.stdout).toBe('');
      expect.soft(readFileSync(join(dir, FIXABLE_PATH), 'utf8')).toBe(FIXABLE);
      expect.soft(existsSync(join(dir, '.madr-lint'))).toBe(false);
      expect(r.status).toBe(2);
    },
  );

  // A control character in the name must not split the message.
  it('keeps the message on one line for a name with a line break', () => {
    const locked = join(dir, 'docs/adr/lo\nck');
    mkdirSync(locked);
    writeFileSync(join(locked, '0002-b.md'), FIXABLE);
    chmodSync(locked, 0o000);
    let r: ReturnType<typeof runCli>;
    try {
      r = runCli(dir, []);
    } finally {
      chmodSync(locked, 0o755);
    }
    expect.soft(r.stderr).toBe(
      'Cannot read directory "docs/adr/lo\\nck": permission denied (EACCES).\n',
    );
    expect(r.status).toBe(2);
  }, 30_000);

  // `init` reports these as a Note and still exits 0 (#233). Its wording keeps
  // Node's message, so it must read the same as before #257.
  describe('init', () => {
    it('keeps its Note for an unreadable subdirectory', () => {
      const c = CASES[0]!;
      rmSync(join(dir, '.madrlintrc.json'));
      c.setup(dir);
      // The child's process.cwd() is the real path (/private/var on macOS).
      const real = realpathSync(dir);
      const r = runLocked(c, ['init']);
      expect.soft(r.stderr).toBe(
        `Note: skipped the initial lint (EACCES: permission denied, scandir '${real}/docs/adr/locked'); the config was still written.\n`,
      );
      expect(r.status).toBe(0);
    }, 30_000);

    // New in #257: before, the ADR directory looked absent and init said no
    // ADRs were found.
    it('skips the initial lint with a Note when docs cannot be searched', () => {
      const c = CASES[2]!;
      rmSync(join(dir, '.madrlintrc.json'));
      // The child's process.cwd() is the real path (/private/var on macOS).
      const real = realpathSync(dir);
      const r = runLocked(c, ['init']);
      expect.soft(r.stderr).toBe(
        `Note: skipped the initial lint (EACCES: permission denied, stat '${real}/docs/adr'); the config was still written.\n`,
      );
      expect.soft(r.stdout).toMatch(/initial lint was skipped/i);
      expect.soft(r.stdout).not.toMatch(/no existing ADRs found/i);
      expect(r.status).toBe(0);
    }, 30_000);

    it('keeps its Note for an unreadable ADR file', () => {
      const c = CASES[1]!;
      rmSync(join(dir, '.madrlintrc.json'));
      c.setup(dir);
      // The child's process.cwd() is the real path (/private/var on macOS).
      const real = realpathSync(dir);
      const r = runLocked(c, ['init']);
      expect.soft(r.stderr).toBe(
        `Note: the initial lint failed (EACCES: permission denied, open '${real}/docs/adr/0002-b.md'); the config was still written.\n`,
      );
      expect(r.status).toBe(0);
    }, 30_000);
  });
});
