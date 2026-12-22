import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// #266: the state madr-lint keeps (baseline, cache) and the files --fix writes
// can lack permissions too. A baseline changes the result, so it stops the run;
// a cache does not, so it is a warning; --fix writes what it can.

const TSX_ESM = pathToFileURL(
  join(import.meta.dirname, '../node_modules/tsx/dist/esm/index.mjs'),
).href;
const CLI = join(import.meta.dirname, '../src/cli.ts');
const TIMEOUT = 30_000;

const cannotChmod = process.platform === 'win32' || process.getuid?.() === 0;

const FIXABLE = '# T\n\n- Status: Accepted\n';
const FIXED = '# T\n\n- Status: accepted\n';
const FILES = ['docs/adr/0001-a.md', 'docs/adr/0002-b.md', 'docs/adr/0003-c.md'] as const;
const CONFIG = JSON.stringify({
  rules: { 'madr/status-enum': ['error', { caseSensitive: true }] },
});

const BASELINE = '.madr-lint/baseline.json';
const CACHE = '.madr-lint/cache';
const MANIFEST = '.madr-lint/cache/manifest.json';
const EMPTY_BASELINE = '{"version":1,"entries":{}}\n';
const MALFORMED =
  'madr-lint: warning: .madr-lint/baseline.json is malformed; ignoring it (run --update-baseline to regenerate)\n';

const cannotWrite = (path: string) =>
  `Cannot write file "${path}": permission denied (EACCES).\n`;

const withLabel = (args: string[]) => ({ args, label: args.join(' ') || '(no flags)' });

describe('CLI unreadable state (#266)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'madr-lint-cli-state-'));
    mkdirSync(join(dir, 'docs/adr'), { recursive: true });
    for (const file of FILES) writeFileSync(join(dir, file), FIXABLE);
    writeFileSync(join(dir, '.madrlintrc.json'), CONFIG);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(args: string[]) {
    const r = spawnSync(process.execPath, [`--import=${TSX_ESM}`, CLI, ...args], {
      cwd: dir,
      encoding: 'utf8',
      timeout: TIMEOUT,
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  /** Runs with each path at its given mode, restoring the old ones. */
  function runWithModes(modes: Record<string, number>, args: string[]) {
    const old = Object.keys(modes).map((p) => [p, statSync(join(dir, p)).mode & 0o777] as const);
    try {
      for (const [path, mode] of Object.entries(modes)) chmodSync(join(dir, path), mode);
      return run(args);
    } finally {
      for (const [path, mode] of old) chmodSync(join(dir, path), mode);
    }
  }

  function write(path: string, content: string) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }

  const read = (path: string) => readFileSync(join(dir, path), 'utf8');

  describe.skipIf(cannotChmod)('baseline', () => {
    const LOCKS = [
      {
        name: 'the .madr-lint directory',
        locked: '.madr-lint',
        line: 'Cannot read ".madr-lint/baseline.json": permission denied (EACCES).\n',
      },
      {
        name: 'baseline.json',
        locked: BASELINE,
        line: 'Cannot read file ".madr-lint/baseline.json": permission denied (EACCES).\n',
      },
    ];
    // The cache directory is outside .madr-lint, so a write to it can succeed
    // and would be seen.
    const MODES = [
      [],
      ['--no-cache'],
      ['--format', 'json'],
      ['--format', 'sarif'],
      ['--format', 'github'],
      ['--fix'],
      ['--fix', '--format', 'json'],
      ['--fix-dry-run'],
    ].map(withLabel);

    describe.for(LOCKS)('$name cannot be read', ({ locked, line }) => {
      it.for(MODES)(
        'stops with one line and exit 2, writing nothing: $label',
        { timeout: TIMEOUT },
        ({ args }) => {
          write(BASELINE, EMPTY_BASELINE);
          const r = runWithModes({ [locked]: 0o000 }, ['--cache-dir', 'elsewhere', ...args]);
          expect.soft(r.stderr).toBe(line);
          expect.soft(r.stdout).toBe('');
          expect.soft(existsSync(join(dir, 'elsewhere'))).toBe(false);
          for (const file of FILES) expect.soft(read(file)).toBe(FIXABLE);
          expect(r.status).toBe(2);
        },
      );

      it('is not looked at with --no-baseline', () => {
        write(BASELINE, EMPTY_BASELINE);
        const r = runWithModes({ [locked]: 0o000 }, ['--no-baseline', '--no-cache']);
        expect.soft(r.stderr).toBe('');
        expect.soft(r.stdout).toContain('3 errors');
        expect(r.status).toBe(1);
      }, TIMEOUT);
    });

    // --update-baseline ignores the old contents and replaces the file, which
    // needs permission on the directory only. The file keeps its mode.
    it('--update-baseline replaces a baseline.json it cannot read', () => {
      write(BASELINE, EMPTY_BASELINE);
      const r = runWithModes({ [BASELINE]: 0o000 }, ['--update-baseline', '--no-cache']);
      expect.soft(r.stderr).toBe('');
      expect.soft(r.stdout).toBe(
        'Wrote 3 violations across 3 files to .madr-lint/baseline.json\n',
      );
      expect.soft(Object.keys(JSON.parse(read(BASELINE)).entries)).toEqual([...FILES]);
      expect(r.status).toBe(0);
    }, TIMEOUT);

    it.for([
      { name: 'cannot be searched', mode: 0o000 },
      { name: 'is read-only', mode: 0o555 },
    ])(
      '--update-baseline stops with one line when .madr-lint $name',
      { timeout: TIMEOUT },
      ({ mode }) => {
        write(BASELINE, EMPTY_BASELINE);
        const r = runWithModes({ '.madr-lint': mode }, ['--update-baseline', '--no-cache']);
        expect.soft(r.stderr).toBe(
          'Cannot write file ".madr-lint/baseline.json": permission denied (EACCES).\n',
        );
        expect.soft(r.stdout).toBe('');
        expect(r.status).toBe(2);
      },
    );

    it('--update-baseline with the cache on also warns about the cache', () => {
      write(BASELINE, EMPTY_BASELINE);
      const r = runWithModes({ '.madr-lint': 0o000 }, ['--update-baseline']);
      expect.soft(r.stderr).toBe(
        'Warning: the cache was not used: Cannot read ".madr-lint/cache/manifest.json": permission denied (EACCES).\n' +
          'Cannot write file ".madr-lint/baseline.json": permission denied (EACCES).\n',
      );
      expect.soft(r.stdout).toBe('');
      expect(r.status).toBe(2);
    }, TIMEOUT);

    it('stops for a locked .madr-lint that holds no baseline', () => {
      mkdirSync(join(dir, '.madr-lint'));
      const r = runWithModes({ '.madr-lint': 0o000 }, ['--no-cache']);
      expect.soft(r.stderr).toBe(
        'Cannot read ".madr-lint/baseline.json": permission denied (EACCES).\n',
      );
      expect(r.status).toBe(2);
    }, TIMEOUT);
  });

  describe('.madr-lint is a file', () => {
    const NOT_CREATED = 'Cannot create directory ".madr-lint": file already exists (EEXIST).\n';

    beforeEach(() => write('.madr-lint', ''));

    it('--update-baseline names the directory it cannot create', () => {
      const r = run(['--update-baseline', '--no-cache']);
      expect.soft(r.stderr).toBe(NOT_CREATED);
      expect.soft(r.stdout).toBe('');
      expect(r.status).toBe(2);
    }, TIMEOUT);

    it('--update-baseline with the cache on also warns about the cache', () => {
      const r = run(['--update-baseline']);
      const lines = r.stderr.split(/(?<=\n)/);
      expect.soft(lines).toHaveLength(2);
      expect.soft(lines[0]).toMatch(/^Warning: the cache was not saved: /);
      expect.soft(lines[1]).toBe(NOT_CREATED);
      expect(r.status).toBe(2);
    }, TIMEOUT);

    it('--fix runs normally', () => {
      const r = run(['--fix']);
      expect.soft(r.stderr).toBe('');
      expect.soft(r.stdout).toBe('✓ All clear.\nFixed 3 problems\n');
      expect(r.status).toBe(0);
    }, TIMEOUT);
  });

  describe('the "not saved" warning', () => {
    it('is printed when .madr-lint/cache is a file', () => {
      write(CACHE, '');
      const r = run([]);
      expect.soft(r.stderr).toMatch(/^Warning: the cache was not saved: [^\n]+\n$/);
      expect.soft(r.stdout).toContain('3 errors');
      expect(r.status).toBe(1);
    }, TIMEOUT);

    // Unescaped, the second line would be a GitHub Actions workflow command.
    it.skipIf(process.platform === 'win32')('stays on one line for a path with a line break', () => {
      write('f', '');
      const config = { ...JSON.parse(CONFIG), cacheLocation: 'f\n::error::pwn/c' };
      write('.madrlintrc.json', JSON.stringify(config));
      write('f\n::error::pwn', '');
      const r = run([]);
      expect.soft(r.stderr).toMatch(/^Warning: the cache was not saved: [^\n]+\n$/);
      expect.soft(r.stderr).toContain('f\\n::error::pwn');
      expect(r.status).toBe(1);
    }, TIMEOUT);
  });

  describe('a baseline that is not a permission problem', () => {
    it('stays silent when absent', () => {
      const r = run(['--no-cache']);
      expect.soft(r.stderr).toBe('');
      expect(r.status).toBe(1);
    }, TIMEOUT);

    // lstat throws ENOTDIR here, despite throwIfNoEntry.
    it('stays silent when .madr-lint is a file', () => {
      write('.madr-lint', '');
      const r = run(['--no-cache']);
      expect.soft(r.stderr).toBe('');
      expect(r.status).toBe(1);
    }, TIMEOUT);

    it.for([
      { name: 'broken JSON', content: '{oops' },
      { name: 'a wrong shape', content: '{"version":1}' },
    ])('keeps the malformed warning for $name', { timeout: TIMEOUT }, ({ content }) => {
      write(BASELINE, content);
      const r = run(['--no-cache']);
      expect.soft(r.stderr).toBe(MALFORMED);
      expect(r.status).toBe(1);
    });

    it('keeps the malformed warning for a directory named baseline.json', () => {
      mkdirSync(join(dir, BASELINE), { recursive: true });
      const r = run(['--no-cache']);
      expect.soft(r.stderr).toBe(MALFORMED);
      expect(r.status).toBe(1);
    }, TIMEOUT);

    it('--update-baseline stops with one line when baseline.json is a directory', () => {
      mkdirSync(join(dir, BASELINE), { recursive: true });
      const r = run(['--update-baseline', '--no-cache']);
      // The code differs by platform (EISDIR, or EPERM on Windows).
      expect.soft(r.stderr).toMatch(
        /^Cannot write file "\.madr-lint\/baseline\.json": [^\n]+ \([A-Z]+\)\.\n$/,
      );
      expect.soft(r.stdout).toBe('');
      expect(r.status).toBe(2);
    }, TIMEOUT);
  });

  describe.skipIf(cannotChmod)('cache', () => {
    const LOCKS = [
      {
        name: 'the cache directory',
        locked: CACHE,
        line: 'Warning: the cache was not used: Cannot read ".madr-lint/cache/manifest.json": permission denied (EACCES).\n',
      },
      {
        name: 'manifest.json',
        locked: MANIFEST,
        line: 'Warning: the cache was not used: Cannot read file ".madr-lint/cache/manifest.json": permission denied (EACCES).\n',
      },
    ];
    const FORMATS = [[], ['--format', 'json'], ['--format', 'sarif'], ['--format', 'github']].map(
      withLabel,
    );

    describe.for(LOCKS)('$name cannot be read', ({ locked, line }) => {
      it.for(FORMATS)(
        'warns once and lints as without a cache: $label',
        { timeout: TIMEOUT },
        ({ args }) => {
          run([]);
          const expected = run(['--no-cache', ...args]);
          const r = runWithModes({ [locked]: 0o000 }, args);
          expect.soft(r.stderr).toBe(line);
          expect.soft(r.stdout).toBe(expected.stdout);
          expect(r.status).toBe(1);
        },
      );

      it('keeps exit 0 for clean files', () => {
        for (const file of FILES) write(file, FIXED);
        run([]);
        const r = runWithModes({ [locked]: 0o000 }, []);
        expect.soft(r.stderr).toBe(line);
        expect.soft(r.stdout).toBe('✓ All clear.\n');
        expect(r.status).toBe(0);
      }, TIMEOUT);

      it('still writes the baseline with --update-baseline', () => {
        run([]);
        const r = runWithModes({ [locked]: 0o000 }, ['--update-baseline']);
        expect.soft(r.stderr).toBe(line);
        expect.soft(existsSync(join(dir, BASELINE))).toBe(true);
        expect(r.status).toBe(0);
      }, TIMEOUT);

      it.for([['--no-cache'], ['--fix'], ['--fix-dry-run']].map(withLabel))(
        'says nothing when the cache is not used: $label',
        { timeout: TIMEOUT },
        ({ args }) => {
          run([]);
          const r = runWithModes({ [locked]: 0o000 }, args);
          expect(r.stderr).toBe('');
        },
      );
    });

    // The directory allows a write here. The edit gives the ADR a new hash, so a
    // saved manifest would differ from the old one.
    it('does not replace a manifest it cannot read', () => {
      run([]);
      const before = read(MANIFEST);
      write(FILES[0], FIXED);
      const r = runWithModes({ [MANIFEST]: 0o000 }, []);
      expect.soft(r.stdout).toContain('2 errors');
      expect(read(MANIFEST)).toBe(before);
    }, TIMEOUT);

    it('keeps the warning on one line for a --cache-dir with a line break', () => {
      run(['--cache-dir', 'ca\nche']);
      const r = runWithModes({ 'ca\nche': 0o000 }, ['--cache-dir', 'ca\nche']);
      expect.soft(r.stderr).toBe(
        'Warning: the cache was not used: Cannot read "ca\\nche/manifest.json": permission denied (EACCES).\n',
      );
      expect(r.status).toBe(1);
    }, TIMEOUT);

    // Readable but not writable: the existing warning, unchanged.
    it('still says the cache was not saved when only the write fails', () => {
      run([]);
      const r = runWithModes({ [CACHE]: 0o555 }, []);
      expect(r.stderr).toMatch(/^Warning: the cache was not saved: EACCES[^\n]*\n$/);
    }, TIMEOUT);
  });

  it('stays silent when the cache is absent', () => {
    const r = run([]);
    expect.soft(r.stderr).toBe('');
    expect(existsSync(join(dir, MANIFEST))).toBe(true);
  }, TIMEOUT);

  describe.skipIf(cannotChmod)('--fix', () => {
    const [first, middle, last] = FILES;

    it.for(
      [[], ['--format', 'json'], ['--format', 'sarif'], ['--format', 'github'], ['--quiet']].map(
        withLabel,
      ),
    )('writes the other files when one is read-only: $label', { timeout: TIMEOUT }, ({ args }) => {
      const r = runWithModes({ [middle]: 0o444 }, ['--fix', ...args]);
      expect.soft(r.stderr).toBe(cannotWrite(middle));
      expect.soft(r.stdout).toBe('');
      expect.soft(read(first)).toBe(FIXED);
      expect.soft(read(middle)).toBe(FIXABLE);
      expect.soft(read(last)).toBe(FIXED);
      expect(r.status).toBe(2);
    });

    it('prints one line for each file it cannot write', () => {
      const r = runWithModes({ [first]: 0o444, [last]: 0o444 }, ['--fix']);
      expect.soft(r.stderr).toBe(cannotWrite(first) + cannotWrite(last));
      expect.soft(read(middle)).toBe(FIXED);
      expect(r.status).toBe(2);
    }, TIMEOUT);

    it('ignores a read-only file that needs no fix', () => {
      write(middle, FIXED);
      const r = runWithModes({ [middle]: 0o444 }, ['--fix']);
      expect.soft(r.stderr).toBe('');
      expect.soft(r.stdout).toBe('✓ All clear.\nFixed 2 problems\n');
      expect(r.status).toBe(0);
    }, TIMEOUT);

    it('keeps the message on one line for a name with a line break', () => {
      const name = 'docs/adr/0004-\nd.md';
      write(name, FIXABLE);
      const r = runWithModes({ [name]: 0o444 }, ['--fix']);
      expect.soft(r.stderr).toBe(cannotWrite('docs/adr/0004-\\nd.md'));
      expect(r.status).toBe(2);
    }, TIMEOUT);
  });
});
