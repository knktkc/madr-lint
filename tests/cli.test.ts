import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recommended } from '../src/configs/recommended.js';
import { computeConfigHash } from '../src/core/cache.js';

// Run the real CLI via node + tsx ESM hook. We avoid node_modules/.bin/tsx
// because on Windows those are .cmd wrapper scripts that execFileSync cannot
// execute directly (no shell). Instead, point node at the tsx ESM loader
// via an absolute file:// URL so resolution never depends on cwd or PATH.
const NODE = process.execPath;
const TSX_ESM = pathToFileURL(
  join(import.meta.dirname, '../node_modules/tsx/dist/esm/index.mjs'),
).href;
const CLI = join(import.meta.dirname, '../src/cli.ts');

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

// spawnSync (not execFileSync) so stderr is captured on SUCCESS runs too —
// e.g. --fix-dry-run routes the diff to stderr for structured formats while
// exiting 0. Exec's success path only returns stdout.
function runCli(cwd: string, args: string[]): CliResult {
  const r = spawnSync(NODE, [`--import=${TSX_ESM}`, CLI, ...args], {
    cwd,
    encoding: 'utf8',
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// Helper: write a JSON config and a file that violates filename-format at the
// given severity level. The file 'wrong.md' does not match the default
// pattern ^[0-9]{4}-[a-z0-9-]+\.md$, so it always triggers the rule.
function setupWarnFixture(dir: string, severity: 'warn' | 'error' = 'warn') {
  writeFileSync(
    join(dir, '.madrlintrc.json'),
    JSON.stringify({ rules: { 'madr/filename-format': severity } }),
  );
  writeFileSync(join(dir, 'wrong.md'), '# x\n');
}

// status-enum under caseSensitive:true flags `Accepted` and can mechanically
// lowercase a v2 list-sourced value — the seed for the --fix e2e tests.
function setupFixable(d: string) {
  writeFileSync(
    join(d, '.madrlintrc.json'),
    JSON.stringify({
      rules: { 'madr/status-enum': ['error', { caseSensitive: true }] },
    }),
  );
  writeFileSync(join(d, '0001-a.md'), '# T\n\n- Status: Accepted\n');
}

// The exact reproduction from issue #206: a typo'd preset and a typo'd rule ID.
const ISSUE_206_CONFIG = JSON.stringify({
  extends: ['madr-lint:recomended'],
  rules: { 'madr/status-enmu': 'error' },
});

function expectIssue206Error(r: CliResult): void {
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('"madr-lint:recomended"');
  expect(r.stderr).toContain('Did you mean "madr-lint:recommended"?');
  expect(r.stderr).toContain('"madr/status-enmu"');
  expect(r.stderr).toContain('Did you mean "madr/status-enum"?');
  expect(r.stdout).toBe('');
}

function expectConfigError(r: CliResult, stderr: string): void {
  expect(r.stderr).toBe(stderr);
  expect(r.stdout).toBe('');
  expect(r.status).toBe(2);
}

// #234: the stderr warning for an adrDir that lints nothing. `shown` is the
// path as the warning prints it, quotes included.
function adrDirWarning(shown: string, problem: string): string {
  return `Warning: adrDir ${shown} ${problem}, so no files were linted. Check adrDir in the config (default "docs/adr"), or pass paths to lint.\n`;
}
const missing = (path: string): string => adrDirWarning(`"${path}"`, 'does not exist');
const notDirectory = (path: string): string =>
  adrDirWarning(`"${path}"`, 'is not a directory');

function canSymlink(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'madr-lint-can-link-'));
  try {
    symlinkSync('.', join(probe, 'link'), 'dir');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

function writeAdrDirConfig(dir: string, adrDir: string): void {
  writeFileSync(join(dir, '.madrlintrc.json'), JSON.stringify({ adrDir }));
}

describe('cli (end-to-end)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'madr-lint-cli-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('exits 2 with a clear message on an invalid config option', () => {
    writeFileSync(
      join(dir, '.madrlintrc.json'),
      JSON.stringify({
        rules: { 'madr/filename-format': ['error', { pattern: 123 }] },
      }),
    );
    writeFileSync(join(dir, '0001-a.md'), '# x\n');

    const r = runCli(dir, ['0001-a.md', '--no-cache']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('Invalid rule options in config');
  }, 30_000);

  it('applies a valid config pattern option (custom-named file passes, exit 0)', () => {
    writeFileSync(
      join(dir, '.madrlintrc.json'),
      JSON.stringify({
        rules: {
          'madr/filename-format': ['error', { pattern: '^ADR-[0-9]+\\.md$' }],
        },
      }),
    );
    writeFileSync(join(dir, 'ADR-001.md'), '# x\n');

    const r = runCli(dir, ['ADR-001.md', '--no-cache']);
    expect(r.status).toBe(0);
  }, 30_000);

  it('exits 1 when the configured pattern does not match', () => {
    writeFileSync(
      join(dir, '.madrlintrc.json'),
      JSON.stringify({
        rules: {
          'madr/filename-format': ['error', { pattern: '^ADR-[0-9]+\\.md$' }],
        },
      }),
    );
    writeFileSync(join(dir, '0001-a.md'), '# x\n');

    const r = runCli(dir, ['0001-a.md', '--no-cache']);
    expect(r.status).toBe(1);
  }, 30_000);

  // ──────────────────────────────────────────────────────────────────────────
  // --quiet
  // ──────────────────────────────────────────────────────────────────────────

  describe('--quiet', () => {
    it('suppresses warning lines from text output and exits 0 (no errors)', () => {
      setupWarnFixture(dir, 'warn');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--quiet']);
      expect(r.status).toBe(0);
      // The 'warn' token must not appear anywhere in stdout
      expect(r.stdout).not.toMatch(/\bwarn\b/i);
    }, 30_000);

    it('still shows errors with --quiet (only warnings are hidden)', () => {
      // Configure filename-format as error → produces 1 error for wrong.md
      setupWarnFixture(dir, 'error');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--quiet']);
      expect(r.status).toBe(1);
      expect(r.stdout).toMatch(/\berror\b/i);
    }, 30_000);

    it('suppresses warnings from JSON output', () => {
      setupWarnFixture(dir, 'warn');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--quiet', '--format', 'json']);
      expect(r.status).toBe(0);
      const payload = JSON.parse(r.stdout) as {
        summary: { warnings: number };
        results: { severity: string }[];
      };
      expect(payload.summary.warnings).toBe(0);
      expect(payload.results.filter((x) => x.severity === 'warn')).toHaveLength(0);
    }, 30_000);

    it('suppresses warnings from SARIF output', () => {
      setupWarnFixture(dir, 'warn');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--quiet', '--format', 'sarif']);
      expect(r.status).toBe(0);
      const sarif = JSON.parse(r.stdout) as { runs: { results: { level: string }[] }[] };
      const results = sarif.runs[0]?.results ?? [];
      expect(results.filter((x) => x.level === 'warning')).toHaveLength(0);
    }, 30_000);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // --max-warnings
  // ──────────────────────────────────────────────────────────────────────────

  describe('--max-warnings', () => {
    it('--max-warnings 0 exits 1 when there is at least one warning', () => {
      setupWarnFixture(dir, 'warn');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--max-warnings', '0']);
      expect(r.status).toBe(1);
    }, 30_000);

    it('--max-warnings 1 exits 0 when warning count is exactly at the limit', () => {
      setupWarnFixture(dir, 'warn'); // 1 warning
      const r = runCli(dir, ['wrong.md', '--no-cache', '--max-warnings', '1']);
      expect(r.status).toBe(0);
    }, 30_000);

    it('--max-warnings 0 exits 0 when there are no warnings', () => {
      // Clean file: 0001-a.md passes the default filename-format pattern
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ rules: { 'madr/filename-format': 'warn' } }),
      );
      writeFileSync(join(dir, '0001-a.md'), '# x\n');
      const r = runCli(dir, ['0001-a.md', '--no-cache', '--max-warnings', '0']);
      expect(r.status).toBe(0);
    }, 30_000);

    it('exits 2 with usage message when --max-warnings value is non-numeric', () => {
      setupWarnFixture(dir, 'warn');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--max-warnings', 'foo']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/max-warnings/i);
    }, 30_000);

    it('exits 2 when --max-warnings value is a float (non-integer)', () => {
      setupWarnFixture(dir, 'warn');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--max-warnings', '1.5']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/max-warnings/i);
    }, 30_000);

    it('exits 2 when --max-warnings value is empty (Number("") is 0 — must not become strictest)', () => {
      setupWarnFixture(dir, 'warn');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--max-warnings', '']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/max-warnings/i);
    }, 30_000);

    it('exits 2 when --max-warnings value is whitespace-only', () => {
      setupWarnFixture(dir, 'warn');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--max-warnings', '  ']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/max-warnings/i);
    }, 30_000);

    it('prints the threshold verdict to stderr when warnings exceed the limit (no --quiet)', () => {
      setupWarnFixture(dir, 'warn'); // 1 warning
      const r = runCli(dir, ['wrong.md', '--no-cache', '--max-warnings', '0']);
      expect(r.status).toBe(1);
      // Warnings stay visible in stdout, and stderr states WHY the run failed
      expect(r.stdout).toMatch(/\bwarn\b/i);
      expect(r.stderr).toMatch(/exceeds --max-warnings 0/);
    }, 30_000);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // --quiet × --max-warnings interplay
  // Mirror ESLint: --quiet filters OUTPUT, but --max-warnings still checks
  // the ORIGINAL (pre-quiet) warning count. Warnings hidden ≠ warnings ignored.
  // ──────────────────────────────────────────────────────────────────────────

  describe('--quiet × --max-warnings', () => {
    it('--quiet --max-warnings 0: warns not shown but still counted → exit 1', () => {
      setupWarnFixture(dir, 'warn'); // 1 warning produced
      const r = runCli(dir, ['wrong.md', '--no-cache', '--quiet', '--max-warnings', '0']);
      expect(r.status).toBe(1); // warning count (1) > limit (0)
      // Despite exit 1, no warning text in output (quiet suppressed it)
      expect(r.stdout).not.toMatch(/\bwarn\b/i);
    }, 30_000);

    it('--quiet --max-warnings 1: 1 warning at limit → exit 0, no warn output', () => {
      setupWarnFixture(dir, 'warn'); // 1 warning
      const r = runCli(dir, ['wrong.md', '--no-cache', '--quiet', '--max-warnings', '1']);
      expect(r.status).toBe(0);
      expect(r.stdout).not.toMatch(/\bwarn\b/i);
    }, 30_000);

    it('over-limit under --quiet: stderr explains the threshold, no "All clear" banner beside exit 1', () => {
      setupWarnFixture(dir, 'warn'); // 1 warning, quiet hides it
      const r = runCli(dir, ['wrong.md', '--no-cache', '--quiet', '--max-warnings', '0']);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/exceeds --max-warnings 0/);
      // A success banner next to a failing exit code would lie
      expect(r.stdout).not.toMatch(/all clear/i);
    }, 30_000);

    it('over-limit with --format json --quiet: stdout stays valid JSON, stderr carries the verdict', () => {
      setupWarnFixture(dir, 'warn');
      const r = runCli(dir, [
        'wrong.md', '--no-cache', '--quiet', '--format', 'json', '--max-warnings', '0',
      ]);
      expect(r.status).toBe(1);
      const payload = JSON.parse(r.stdout) as { summary: { warnings: number } };
      expect(payload.summary.warnings).toBe(0); // quiet-filtered payload
      expect(r.stderr).toMatch(/exceeds --max-warnings 0/);
    }, 30_000);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // --config
  // ──────────────────────────────────────────────────────────────────────────

  describe('--config', () => {
    it('loads a JSON config from the given path, bypassing discovery', () => {
      // Write a config that allows the file (no rules → no violations)
      const cfgPath = join(dir, 'custom.json');
      writeFileSync(cfgPath, JSON.stringify({ rules: {} }));
      // Also write a stricter discovered config that would fail
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ rules: { 'madr/filename-format': 'error' } }),
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');

      const r = runCli(dir, ['wrong.md', '--no-cache', '--config', cfgPath]);
      // custom.json has no rules → no errors → exit 0
      expect(r.status).toBe(0);
    }, 30_000);

    it('loads a TS config from the given path, bypassing discovery', () => {
      const cfgPath = join(dir, 'custom.config.ts');
      // Plain default-export object — no defineConfig import needed; jiti
      // handles the interopDefault unwrapping in loadConfigFromPath.
      writeFileSync(cfgPath, `export default { rules: {} };\n`);
      // Discovered config that would fail if used
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ rules: { 'madr/filename-format': 'error' } }),
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');

      const r = runCli(dir, ['wrong.md', '--no-cache', '--config', cfgPath]);
      expect(r.status).toBe(0);
    }, 30_000);

    it('exits 2 with a clear message when the config file does not exist', () => {
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--config', '/does/not/exist.json']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/not found|no such file|cannot find/i);
    }, 30_000);

    it('exits 2 when the config file contains invalid JSON', () => {
      const cfgPath = join(dir, 'bad.json');
      writeFileSync(cfgPath, '{ invalid json }');
      writeFileSync(join(dir, 'wrong.md'), '# x\n');

      const r = runCli(dir, ['wrong.md', '--no-cache', '--config', cfgPath]);
      expect(r.status).toBe(2);
    }, 30_000);

    it('exits 2 with an honest message when --config points at a directory', () => {
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      // Passing the fixture dir itself: existsSync passes, jiti would say
      // "Cannot find module" — we want a clear directory-specific message.
      const r = runCli(dir, ['wrong.md', '--no-cache', '--config', dir]);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/directory, not a file/i);
    }, 30_000);

    it('works combined with positional paths', () => {
      const cfgPath = join(dir, 'custom.json');
      writeFileSync(cfgPath, JSON.stringify({ rules: {} }));
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      writeFileSync(join(dir, '0001-a.md'), '# y\n');

      const r = runCli(dir, ['wrong.md', '0001-a.md', '--no-cache', '--config', cfgPath]);
      expect(r.status).toBe(0);
    }, 30_000);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // recommended fallback for an auto-detected config without rules (#205)
  // The fallback fills in the rules only; every other setting in the file
  // must survive it.
  // ──────────────────────────────────────────────────────────────────────────

  describe('recommended fallback (auto-detected config without rules)', () => {
    it('lints adrDir from the file with the recommended rules', () => {
      writeFileSync(join(dir, '.madrlintrc.json'), JSON.stringify({ adrDir: 'decisions' }));
      mkdirSync(join(dir, 'decisions'));
      // wrong.md breaks madr/filename-format, which recommended sets to error.
      writeFileSync(join(dir, 'decisions', 'wrong.md'), '# x\n');

      const r = runCli(dir, ['--no-cache']);
      expect(r.stdout).not.toContain('No .md files to lint');
      expect(r.stdout).toContain('madr/filename-format');
      expect(r.status).toBe(1);
    }, 30_000);

    it('keeps ignorePatterns from the file', () => {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ ignorePatterns: ['wrong.md'] }),
      );
      mkdirSync(join(dir, 'docs', 'adr'), { recursive: true });
      writeFileSync(join(dir, 'docs', 'adr', 'wrong.md'), '# x\n');

      const r = runCli(dir, ['--no-cache']);
      expect(r.stdout).toContain('No .md files to lint in docs/adr (1 ignored by config)');
      expect(r.status).toBe(0);
    }, 30_000);

    it('keeps cacheLocation from the file', () => {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ cacheLocation: 'custom-cache' }),
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');

      runCli(dir, ['wrong.md']);
      expect(existsSync(join(dir, 'custom-cache', 'manifest.json'))).toBe(true);
      expect(existsSync(join(dir, '.madr-lint', 'cache'))).toBe(false);
    }, 30_000);

    it('keeps cache: false from the file', () => {
      writeFileSync(join(dir, '.madrlintrc.json'), JSON.stringify({ cache: false }));
      writeFileSync(join(dir, 'wrong.md'), '# x\n');

      const r = runCli(dir, ['wrong.md']);
      expect(r.status).toBe(1); // still linted with recommended
      expect(existsSync(join(dir, '.madr-lint', 'cache'))).toBe(false);
    }, 30_000);

    it('keeps madrVersion from the file (observable through the cache configHash)', () => {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ madrVersion: 'v3' }),
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');

      runCli(dir, ['wrong.md']);
      const manifest = JSON.parse(
        readFileSync(join(dir, '.madr-lint', 'cache', 'manifest.json'), 'utf8'),
      ) as { configHash: string };
      expect(manifest.configHash).toBe(
        computeConfigHash({
          rules: { ...recommended },
          ignorePatterns: [],
          madrVersion: 'v3',
        }),
      );
    }, 30_000);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // An adrDir that does not exist lints nothing and exits 0, so a typo passed
  // CI silently (#234). The CLI now warns on stderr; the exit code and the
  // stdout line stay as they were.
  // ──────────────────────────────────────────────────────────────────────────

  describe('adrDir that does not exist (#234)', () => {
    it('warns on stderr and keeps stdout and exit 0', () => {
      writeAdrDirConfig(dir, 'docs/adrr');
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe(missing('docs/adrr'));
      expect(r.stdout).toBe('No .md files to lint in docs/adrr\n');
      expect(r.status).toBe(0);
    }, 30_000);

    it('warns for the default docs/adr when no config exists', () => {
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe(missing('docs/adr'));
      expect(r.stdout).toBe('No .md files to lint in docs/adr\n');
      expect(r.status).toBe(0);
    }, 30_000);

    it('warns when adrDir names a file that is not .md', () => {
      writeAdrDirConfig(dir, 'notes.txt');
      writeFileSync(join(dir, 'notes.txt'), 'x\n');
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe(notDirectory('notes.txt'));
      expect(r.stdout).toBe('No .md files to lint in notes.txt\n');
      expect(r.status).toBe(0);
    }, 30_000);

    it('warns when a parent of adrDir is a file', () => {
      writeAdrDirConfig(dir, 'notes.txt/adr');
      writeFileSync(join(dir, 'notes.txt'), 'x\n');
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe(missing('notes.txt/adr'));
      expect(r.status).toBe(0);
    }, 30_000);

    // config.ts rejects "" (#229) but lets a whitespace-only string through.
    it('warns for a whitespace-only adrDir', () => {
      writeAdrDirConfig(dir, '  ');
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe(missing('  '));
      expect(r.stdout).toBe('No .md files to lint in   \n');
      expect(r.status).toBe(0);
    }, 30_000);

    it.for([
      ['--format json'],
      ['--format sarif'],
      ['--format github'],
      ['--fix'],
      ['--fix-dry-run'],
      ['--update-baseline'],
      ['--quiet'],
      ['--max-warnings 0'],
    ] as const)('warns the same way with %s', { timeout: 30_000 }, ([flags]) => {
      writeAdrDirConfig(dir, 'docs/adrr');
      const r = runCli(dir, ['--no-cache', ...flags.split(' ')]);
      expect(r.stderr).toBe(missing('docs/adrr'));
      expect(r.stdout).toBe('No .md files to lint in docs/adrr\n');
      expect(r.status).toBe(0);
      expect(existsSync(join(dir, '.madr-lint', 'baseline.json'))).toBe(false);
    });

    // A repository with no ADRs yet must stay quiet.
    it('does not warn for an existing empty directory', () => {
      mkdirSync(join(dir, 'docs', 'adr'), { recursive: true });
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe('');
      expect(r.stdout).toBe('No .md files to lint in docs/adr\n');
      expect(r.status).toBe(0);
    }, 30_000);

    it('does not warn when every file in adrDir is ignored', () => {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ ignorePatterns: ['template.md'] }),
      );
      mkdirSync(join(dir, 'docs', 'adr'), { recursive: true });
      writeFileSync(join(dir, 'docs', 'adr', 'template.md'), '# x\n');
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe('');
      expect(r.stdout).toBe('No .md files to lint in docs/adr (1 ignored by config)\n');
      expect(r.status).toBe(0);
    }, 30_000);

    it('lints an adrDir that names a .md file, without a warning', () => {
      writeAdrDirConfig(dir, 'wrong.md');
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain('madr/filename-format');
      expect(r.status).toBe(1);
    }, 30_000);

    // Paths on the command line are out of scope for #234.
    it('does not warn for a missing path given on the command line', () => {
      const r = runCli(dir, ['--no-cache', 'nope']);
      expect(r.stderr).toBe('');
      expect(r.stdout).toBe('No .md files to lint in nope\n');
      expect(r.status).toBe(0);
    }, 30_000);

    it('does not check adrDir when paths are given', () => {
      writeAdrDirConfig(dir, 'docs/adrr');
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, ['--no-cache', 'wrong.md']);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(1);
    }, 30_000);

    it.skipIf(!canSymlink())(
      'does not warn when adrDir is a link to an existing empty directory',
      () => {
        mkdirSync(join(dir, 'decisions'));
        symlinkSync('decisions', join(dir, 'adr'), 'dir');
        writeAdrDirConfig(dir, 'adr');
        const r = runCli(dir, ['--no-cache']);
        expect(r.stderr).toBe('');
        expect(r.stdout).toBe('No .md files to lint in adr\n');
        expect(r.status).toBe(0);
      },
      30_000,
    );

    // A newline in adrDir used to start a second stderr line, which GitHub
    // Actions reads as a workflow command under --format github. Windows
    // rejects these characters in a path, so the stat there may not report
    // the path as missing.
    it.skipIf(process.platform === 'win32')(
      'escapes control characters in adrDir so the warning stays one line',
      () => {
        writeAdrDirConfig(dir, 'docs/adrr\n::error::injected\u001b[31mRED\u007f\u0085\u2028');
        const r = runCli(dir, ['--no-cache', '--format', 'github']);
        expect(r.stderr).toBe(
          adrDirWarning(
            '"docs/adrr\\n::error::injected\\u001b[31mRED\\u007f\\u0085\\u2028"',
            'does not exist',
          ),
        );
        expect(r.status).toBe(0);
      },
      30_000,
    );

    it('shortens a long adrDir to 80 characters', () => {
      const long = `docs/${'a'.repeat(145)}`;
      writeAdrDirConfig(dir, long);
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe(adrDirWarning(`"${long.slice(0, 80)}…"`, 'does not exist'));
      expect(r.status).toBe(0);
    }, 30_000);

    it('does not split a surrogate pair when it shortens adrDir', () => {
      // The emoji's first half is the 80th character.
      const long = `docs/${'a'.repeat(74)}\u{1F600}${'b'.repeat(20)}`;
      writeAdrDirConfig(dir, long);
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe(adrDirWarning(`"docs/${'a'.repeat(74)}…"`, 'does not exist'));
      expect(r.status).toBe(0);
    }, 30_000);
    // The stdout line printed the target raw too, so a newline in adrDir or a
    // path still started a second line (a workflow command under
    // --format github). A value without control characters prints as before.
    describe.skipIf(process.platform === 'win32')('control characters on the other lines', () => {
      it('escapes them in the stdout line for adrDir', () => {
        writeAdrDirConfig(dir, 'docs/adrr\n::error::injected\u001b[31mRED\u007f\u0085\u2028');
        const r = runCli(dir, ['--no-cache', '--format', 'github']);
        expect(r.stdout).toBe(
          'No .md files to lint in docs/adrr\\n::error::injected\\u001b[31mRED\\u007f\\u0085\\u2028\n',
        );
        expect(r.status).toBe(0);
      }, 30_000);

      it('escapes them in the stdout line for paths on the command line', () => {
        const r = runCli(dir, ['--no-cache', 'a\n::error::x', 'b\tc']);
        expect(r.stdout).toBe('No .md files to lint in a\\n::error::x, b\\tc\n');
        expect(r.stderr).toBe('');
        expect(r.status).toBe(0);
      }, 30_000);

      it('escapes them in the cacheLocation warning', () => {
        writeFileSync(
          join(dir, '.madrlintrc.json'),
          JSON.stringify({ cacheLocation: '../c\n::error::x' }),
        );
        writeFileSync(join(dir, 'wrong.md'), '# x\n');
        const r = runCli(dir, ['wrong.md']);
        expect(r.stderr).toBe(
          'Warning: ignoring cacheLocation "../c\\n::error::x" because it is outside the working directory. Use --cache-dir to choose this location.\n',
        );
        expect(r.status).toBe(1);
      }, 30_000);

      it.skipIf(!canSymlink())(
        'escapes them in the error for a link that leaves the working directory',
        () => {
          const outside = mkdtempSync(join(tmpdir(), 'madr-lint-outside-'));
          try {
            symlinkSync(outside, join(dir, 'out\n::error::x'), 'dir');
            writeAdrDirConfig(dir, 'out\n::error::x');
            const r = runCli(dir, ['--no-cache']);
            expect(r.stderr).toBe(
              '"out\\n::error::x" is a symbolic link path that resolves outside the working directory. Run from a directory that contains the target, or pass the real path.\n',
            );
            expect(r.status).toBe(2);
          } finally {
            rmSync(outside, { recursive: true, force: true });
          }
        },
        30_000,
      );
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // baseline × --quiet / --max-warnings interplay
  // lintFiles subtracts the baseline BEFORE returning diagnostics, so
  // baselined warnings never count toward --max-warnings, and
  // summary.baselineHidden counts ONLY baseline-absorbed diagnostics —
  // quiet-filtered warnings are not "hidden by baseline".
  // ──────────────────────────────────────────────────────────────────────────

  describe('baseline × --quiet / --max-warnings', () => {
    // Baseline wrong.md's filename-format warning via --update-baseline, so
    // subsequent runs see it as inherited debt.
    function setupBaselinedWarn() {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ rules: { 'madr/filename-format': 'warn' } }),
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const u = runCli(dir, ['wrong.md', '--no-cache', '--update-baseline']);
      expect(u.status).toBe(0);
    }

    it('baselined warnings do NOT count toward --max-warnings', () => {
      setupBaselinedWarn();
      const r = runCli(dir, ['wrong.md', '--no-cache', '--quiet', '--max-warnings', '0']);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(/exceeds --max-warnings/);
    }, 30_000);

    it('threshold counts only post-baseline warnings (1 fresh of 2 total)', () => {
      setupBaselinedWarn();
      writeFileSync(join(dir, 'bad.md'), '# y\n'); // fresh, unbaselined warning
      const r = runCli(dir, ['wrong.md', 'bad.md', '--no-cache', '--max-warnings', '0']);
      expect(r.status).toBe(1);
      // "1", not "2": the baselined warning was subtracted before the count
      expect(r.stderr).toMatch(/1 warning\(s\) found, exceeds --max-warnings 0/);
    }, 30_000);

    it('--quiet × baseline in one run: json baselineHidden counts only baseline-absorbed', () => {
      setupBaselinedWarn();
      writeFileSync(join(dir, 'bad.md'), '# y\n');
      const r = runCli(dir, [
        'wrong.md', 'bad.md', '--no-cache', '--quiet', '--format', 'json',
      ]);
      expect(r.status).toBe(0); // warnings never fail a run without --max-warnings
      const payload = JSON.parse(r.stdout) as {
        summary: { warnings: number; baselineHidden: number };
      };
      expect(payload.summary.baselineHidden).toBe(1); // NOT 2 — quiet-filtered ≠ baselined
      expect(payload.summary.warnings).toBe(0); // quiet filtered the fresh warning
    }, 30_000);

    it('text baseline footer still shown under --quiet', () => {
      setupBaselinedWarn();
      const r = runCli(dir, ['wrong.md', '--no-cache', '--quiet']);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/hidden by baseline/);
    }, 30_000);

    it('baseline hides all and the run passes: All clear AND footer coexist', () => {
      setupBaselinedWarn();
      const r = runCli(dir, ['wrong.md', '--no-cache']);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/all clear/i);
      expect(r.stdout).toMatch(/hidden by baseline/);
    }, 30_000);

    it('threshold fails under --quiet: no All clear banner, footer still printed', () => {
      setupBaselinedWarn();
      writeFileSync(join(dir, 'bad.md'), '# y\n');
      const r = runCli(dir, [
        'wrong.md', 'bad.md', '--no-cache', '--quiet', '--max-warnings', '0',
      ]);
      expect(r.status).toBe(1);
      expect(r.stdout).not.toMatch(/all clear/i);
      expect(r.stdout).toMatch(/hidden by baseline/);
      expect(r.stderr).toMatch(/exceeds --max-warnings 0/);
    }, 30_000);

    it('--no-baseline resurfaces absorbed warnings into the threshold count', () => {
      setupBaselinedWarn(); // wrong.md's warning is in the baseline file
      const r = runCli(dir, [
        'wrong.md', '--no-cache', '--no-baseline', '--quiet', '--max-warnings', '0',
      ]);
      // Baseline ignored → the absorbed warning reappears and trips the limit
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/1 warning\(s\) found, exceeds --max-warnings 0/);
      expect(r.stdout).not.toMatch(/all clear/i);
    }, 30_000);

    it('--update-baseline --quiet writes the baseline and exits 0', () => {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ rules: { 'madr/filename-format': 'warn' } }),
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, ['wrong.md', '--no-cache', '--quiet', '--update-baseline']);
      expect(r.status).toBe(0);
      expect(existsSync(join(dir, '.madr-lint/baseline.json'))).toBe(true);
    }, 30_000);

    it('--update-baseline --max-warnings 0 exits 0 despite warnings (update mode wins)', () => {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ rules: { 'madr/filename-format': 'warn' } }),
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, [
        'wrong.md', '--no-cache', '--max-warnings', '0', '--update-baseline',
      ]);
      expect(r.status).toBe(0);
      expect(r.stderr).not.toMatch(/exceeds --max-warnings/);
    }, 30_000);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // --fix / --fix-dry-run (autofix framework, #28)
  // ──────────────────────────────────────────────────────────────────────────

  describe('--fix', () => {
    it('rewrites the file in place and exits 0 (remaining clean)', () => {
      setupFixable(dir);
      const r = runCli(dir, ['0001-a.md', '--fix', '--no-cache']);
      expect(r.status).toBe(0);
      expect(readFileSync(join(dir, '0001-a.md'), 'utf8')).toBe(
        '# T\n\n- Status: accepted\n',
      );
    }, 30_000);

    it('--fix-dry-run prints a diff, writes nothing, and exits as if applied', () => {
      setupFixable(dir);
      const r = runCli(dir, ['0001-a.md', '--fix-dry-run', '--no-cache']);
      expect(r.status).toBe(0);
      // File is untouched on disk.
      expect(readFileSync(join(dir, '0001-a.md'), 'utf8')).toBe(
        '# T\n\n- Status: Accepted\n',
      );
      // A unified diff is printed.
      expect(r.stdout).toContain('--- a/0001-a.md');
      expect(r.stdout).toContain('+- Status: accepted');
    }, 30_000);

    it('--update-baseline --fix is a usage error (exit 2)', () => {
      setupFixable(dir);
      const r = runCli(dir, ['0001-a.md', '--fix', '--update-baseline', '--no-cache']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/--fix/);
    }, 30_000);

    it('fix → warm run: a stale cached diagnostic never leaks after --fix', () => {
      setupFixable(dir);
      // 1) Cold run (cache ON): records the invalid file's diagnostics.
      const r1 = runCli(dir, ['0001-a.md']);
      expect(r1.status).toBe(1);
      // 2) --fix rewrites the file (new content hash).
      const r2 = runCli(dir, ['0001-a.md', '--fix']);
      expect(r2.status).toBe(0);
      expect(readFileSync(join(dir, '0001-a.md'), 'utf8')).toContain('accepted');
      // 3) Warm run: the old-hash cache entry must not be served for new content.
      const r3 = runCli(dir, ['0001-a.md']);
      expect(r3.status).toBe(0);
    }, 30_000);

    // Machine-readable stdout must stay parseable under --fix-dry-run: the raw
    // diff is embedded in the json payload (top-level `diffs`) and routed to
    // stderr for the other structured formats — never mixed into their stdout.
    it('--fix-dry-run --format json keeps stdout pure JSON and embeds the diff', () => {
      setupFixable(dir);
      const r = runCli(dir, ['0001-a.md', '--fix-dry-run', '--no-cache', '--format', 'json']);
      expect(r.status).toBe(0);
      const parsed = JSON.parse(r.stdout) as {
        summary: { fixed: number };
        diffs: Array<{ path: string; diff: string }>;
      };
      expect(parsed.summary.fixed).toBe(1);
      expect(parsed.diffs).toHaveLength(1);
      expect(parsed.diffs[0]?.path).toBe('0001-a.md');
      expect(parsed.diffs[0]?.diff).toContain('+- Status: accepted');
      // File is untouched on disk.
      expect(readFileSync(join(dir, '0001-a.md'), 'utf8')).toBe(
        '# T\n\n- Status: Accepted\n',
      );
    }, 30_000);

    it('--fix-dry-run --format sarif keeps stdout parseable; the diff goes to stderr', () => {
      setupFixable(dir);
      const r = runCli(dir, ['0001-a.md', '--fix-dry-run', '--no-cache', '--format', 'sarif']);
      expect(() => JSON.parse(r.stdout)).not.toThrow();
      expect(r.stdout).not.toContain('--- a/0001-a.md');
      expect(r.stderr).toContain('+- Status: accepted');
    }, 30_000);
  });

  describe('madrVersion from the config (#207)', () => {
    // A v2 body-list ADR whose status is a fixable typo.
    const V2 = '# A\n\n- Status: depricated\n- Date: 2026-11-11\n';

    function setup(madrVersion: string): string {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ madrVersion, rules: { 'madr/status-enum': 'error' } }),
      );
      const file = join(dir, '0001-a.md');
      writeFileSync(file, V2);
      return file;
    }

    function messageIds(r: CliResult): string[] {
      const out = JSON.parse(r.stdout) as { results: Array<{ messageId: string }> };
      return out.results.map((d) => d.messageId);
    }

    it('rejects an unknown madrVersion with exit 2', () => {
      writeFileSync(join(dir, '.madrlintrc.json'), JSON.stringify({ madrVersion: 'V3' }));
      writeFileSync(join(dir, '0001-a.md'), V2);
      const r = runCli(dir, ['--no-cache', '0001-a.md']);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('madrVersion');
    }, 30_000);

    it('rejects an unknown madrVersion in an explicit --config with exit 2', () => {
      writeFileSync(join(dir, 'custom.json'), JSON.stringify({ madrVersion: 'v5' }));
      writeFileSync(join(dir, '0001-a.md'), V2);
      const r = runCli(dir, ['--no-cache', '--config', 'custom.json', '0001-a.md']);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('madrVersion');
    }, 30_000);

    it('reads the body list under auto', () => {
      setup('auto');
      const r = runCli(dir, ['--no-cache', '--format', 'json', '0001-a.md']);
      expect(messageIds(r)).toEqual(['invalidStatus']);
    }, 30_000);

    it('reads only frontmatter under v4', () => {
      setup('v4');
      const r = runCli(dir, ['--no-cache', '--format', 'json', '0001-a.md']);
      expect(messageIds(r)).toEqual(['missingStatus']);
    }, 30_000);

    it.for([
      ['auto', V2.replace('depricated', 'deprecated')],
      ['v4', V2],
    ] as const)('applies to --fix under %s', { timeout: 30_000 }, ([madrVersion, expected]) => {
      const file = setup(madrVersion);
      runCli(dir, ['--no-cache', '--fix', '0001-a.md']);
      expect(readFileSync(file, 'utf8')).toBe(expected);
    });
  });

  // Before #206 this config checked nothing and exited 0.
  describe('unknown rule IDs and extends entries (#206)', () => {
    it('exits 2 for the issue reproduction in a discovered config', () => {
      writeFileSync(join(dir, '.madrlintrc.json'), ISSUE_206_CONFIG);
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      expectIssue206Error(runCli(dir, ['--no-cache', 'wrong.md']));
    }, 30_000);

    it('exits 2 for the issue reproduction in an explicit --config', () => {
      writeFileSync(join(dir, 'custom.json'), ISSUE_206_CONFIG);
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      expectIssue206Error(
        runCli(dir, ['--no-cache', '--config', 'custom.json', 'wrong.md']),
      );
    }, 30_000);

    it('exits 2 when a reserved core/ ID is configured', () => {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ rules: { 'core/internal-error': 'off' } }),
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, ['--no-cache', 'wrong.md']);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('"core/internal-error"');
      expect(r.stderr).toMatch(/reserved/);
    }, 30_000);

    // --config skips the no-rules fallback, so if the bare string were dropped
    // no rule would run and this would exit 0.
    it('still lints with a bare-string extends of the recommended preset', () => {
      writeFileSync(
        join(dir, 'custom.json'),
        JSON.stringify({ extends: 'madr-lint:recommended' }),
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, [
        '--no-cache',
        '--config',
        'custom.json',
        '--format',
        'json',
        'wrong.md',
      ]);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('madr/filename-format');
    }, 30_000);

    it('exits 2, not 1, for a config value that JSON cannot serialize', () => {
      writeFileSync(join(dir, 'madr-lint.config.mjs'), 'export default { extends: [10n] };\n');
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, ['--no-cache', 'wrong.md']);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('Unknown preset 10n in extends.');
      expect(r.stderr).not.toContain('TypeError');
    }, 30_000);

    it('exits 0 for extends: null in an explicit --config', () => {
      writeFileSync(join(dir, '.madrlintrc.json'), JSON.stringify({ extends: null }));
      writeFileSync(join(dir, '0001-a.md'), '# x\n');
      const r = runCli(dir, ['--no-cache', '--config', '.madrlintrc.json', '0001-a.md']);
      expect(r.status).toBe(0);
    }, 30_000);
  });

  // Before #222 these configs were ignored and the run linted with defaults.
  describe('unknown top-level keys and config shape (#222)', () => {
    const KNOWN_KEYS =
      '"extends", "madrVersion", "adrDir", "rules", "ignorePatterns", "cache", "cacheLocation"';
    const LOOKS_LIKE_CONFIG_HINT =
      'The export "config" looks like a config. Export it as the default: `export default config` (ESM) or `module.exports = config` (CommonJS).';
    // The issue reproduction: the config sits in a named export.
    const NAMED_EXPORT_CONFIG =
      'export const config = { rules: { "madr/filename-format": "off" } };\n';
    const NAMED_EXPORT_ERROR = `Unknown key "config" in the config. Known keys: ${KNOWN_KEYS}.\n${LOOKS_LIKE_CONFIG_HINT}\n`;

    it('exits 2 for a named-export-only madr-lint.config.ts', () => {
      writeFileSync(join(dir, 'madr-lint.config.ts'), NAMED_EXPORT_CONFIG);
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      expectConfigError(runCli(dir, ['--no-cache', 'wrong.md']), NAMED_EXPORT_ERROR);
    }, 30_000);

    it('exits 2 for a named-export-only config given with --config', () => {
      writeFileSync(join(dir, 'custom.config.ts'), NAMED_EXPORT_CONFIG);
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      expectConfigError(
        runCli(dir, ['--no-cache', '--config', 'custom.config.ts', 'wrong.md']),
        `Failed to load config "custom.config.ts": ${NAMED_EXPORT_ERROR}`,
      );
    }, 30_000);

    it.for([
      ['madr-lint.config.mjs', NAMED_EXPORT_CONFIG],
      ['madr-lint.config.cjs', 'exports.config = { rules: { "madr/filename-format": "off" } };\n'],
    ] as const)('exits 2 for a named-export-only %s', { timeout: 30_000 }, ([name, content]) => {
      writeFileSync(join(dir, name), content);
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      expectConfigError(runCli(dir, ['--no-cache', 'wrong.md']), NAMED_EXPORT_ERROR);
    });

    it.for([
      ['export default () => ({ rules: {} });\n', 'a function'],
      ['export default undefined;\n', 'undefined'],
    ] as const)('exits 2 for %j', { timeout: 30_000 }, ([content, shown]) => {
      writeFileSync(join(dir, 'madr-lint.config.mjs'), content);
      writeFileSync(join(dir, 'custom.mjs'), content);
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const message = `The config must be an object, not ${shown}.`;
      expectConfigError(runCli(dir, ['--no-cache', 'wrong.md']), `${message}\n`);
      expectConfigError(
        runCli(dir, ['--no-cache', '--config', 'custom.mjs', 'wrong.md']),
        `Failed to load config "custom.mjs": ${message}\n`,
      );
    });

    it('exits 2 for unknown keys in .madrlintrc.json, discovered and with --config', () => {
      const content = '{ "rule": { "madr/filename-format": "off" }, "adrdir": "x" }\n';
      writeFileSync(join(dir, '.madrlintrc.json'), content);
      writeFileSync(join(dir, 'custom.json'), content);
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const message = [
        'Invalid config (2 problems):',
        '  - Unknown key "rule" in the config. Did you mean "rules"?',
        '  - Unknown key "adrdir" in the config. Did you mean "adrDir"?',
      ].join('\n');
      expectConfigError(runCli(dir, ['--no-cache', 'wrong.md']), `${message}\n`);
      expectConfigError(
        runCli(dir, ['--no-cache', '--config', 'custom.json', 'wrong.md']),
        `Failed to load config "custom.json": ${message}\n`,
      );
    }, 30_000);

    it('exits 2 with a Promise message for an async config', () => {
      writeFileSync(
        join(dir, 'madr-lint.config.mjs'),
        'export default (async () => ({ rules: {} }))();\n',
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      expectConfigError(
        runCli(dir, ['--no-cache', 'wrong.md']),
        'The config must be an object, not a Promise. Async configs are not supported: export the config object itself.\n',
      );
    }, 30_000);

    it('applies a CommonJS config that is also its own default export', () => {
      writeFileSync(
        join(dir, 'madr-lint.config.cjs'),
        'const c = { rules: { "madr/filename-format": "off" } };\nmodule.exports = c;\nmodule.exports.default = c;\n',
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, ['--no-cache', 'wrong.md']);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    }, 30_000);

    it('exits 2 for a JSON config that is an array', () => {
      writeFileSync(join(dir, '.madrlintrc.json'), '[]\n');
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      expectConfigError(
        runCli(dir, ['--no-cache', 'wrong.md']),
        'The config must be an object, not [].\n',
      );
    }, 30_000);

    it('applies named exports that are all known keys', () => {
      writeFileSync(
        join(dir, 'madr-lint.config.mjs'),
        'export const rules = { "madr/filename-format": "off", "madr/required-sections": "off" };\n',
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, ['--no-cache', 'wrong.md']);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    }, 30_000);

    it('lints with the config that init writes', () => {
      mkdirSync(join(dir, 'docs', 'adr'), { recursive: true });
      writeFileSync(join(dir, 'docs', 'adr', '0001-a.md'), '# x\n');
      expect(runCli(dir, ['init']).status).toBe(0);
      expect(existsSync(join(dir, '.madrlintrc.json'))).toBe(true);
      const r = runCli(dir, ['--no-cache']);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('madr/required-sections');
    }, 30_000);
  });

  // Before #229 these values weakened the lint without a message or crashed
  // with a stack trace and exit 1.
  describe('config values (#229)', () => {
    // Valid apart from the status, so status-enum is the only rule it trips.
    const ADR = [
      '---',
      'status: bogus',
      'date: 2024-01-01',
      '---',
      '# Use X',
      '',
      '## Context and Problem Statement',
      '',
      'x',
      '',
      '## Considered Options',
      '',
      '* a',
      '',
      '## Decision Outcome',
      '',
      'Chosen option: "a"',
      '',
    ].join('\n');
    const SEVERITY_USE = 'use one of "error", "warn", "off".';
    const IGNORE_PATTERNS_USE = 'use a list of glob patterns, such as ["template.md"].';

    beforeEach(() => {
      mkdirSync(join(dir, 'docs', 'adr'), { recursive: true });
      writeFileSync(join(dir, 'docs', 'adr', '0001-use-x.md'), ADR);
    });

    function ruleNames(r: CliResult): string[] {
      const out = JSON.parse(r.stdout) as { results: Array<{ ruleName: string; severity: string }> };
      return out.results.map((d) => `${d.severity} ${d.ruleName}`);
    }

    // The rows of the issue's reproduction table.
    it.for([
      ['ignorePatterns "0001-*"', { ignorePatterns: '0001-*' }, `Invalid ignorePatterns "0001-*": ${IGNORE_PATTERNS_USE}`],
      ['severity "eror"', { rules: { 'madr/status-enum': 'eror' } }, `Invalid severity "eror" for rule "madr/status-enum": ${SEVERITY_USE} Did you mean "error"?`],
      ['severity "Error"', { rules: { 'madr/status-enum': 'Error' } }, `Invalid severity "Error" for rule "madr/status-enum": ${SEVERITY_USE} Did you mean "error"?`],
      ['severity 2', { rules: { 'madr/status-enum': 2 } }, 'Invalid severity 2 for rule "madr/status-enum": use "error" instead.'],
      ['severity true', { rules: { 'madr/status-enum': true } }, 'Invalid severity true for rule "madr/status-enum": use one of "error", "warn", "off", or a list [severity, options].'],
      ['severity ["eror", {}]', { rules: { 'madr/status-enum': ['eror', {}] } }, `Invalid severity "eror" for rule "madr/status-enum": ${SEVERITY_USE} Did you mean "error"?`],
      ['cache "false"', { cache: 'false' }, 'Invalid cache "false": use true or false.'],
      ['adrDir 42', { adrDir: 42 }, 'Invalid adrDir 42: use a non-empty string, such as "docs/adr".'],
      ['adrDir ["docs/adr"]', { adrDir: ['docs/adr'] }, 'Invalid adrDir ["docs/adr"]: use a non-empty string, such as "docs/adr".'],
      ['ignorePatterns {}', { ignorePatterns: {} }, `Invalid ignorePatterns {}: ${IGNORE_PATTERNS_USE}`],
      ['ignorePatterns [42]', { ignorePatterns: [42] }, 'Invalid ignorePatterns entry 42: use a non-empty string.'],
      ['cacheLocation 42', { cacheLocation: 42 }, 'Invalid cacheLocation 42: use a non-empty string, such as ".madr-lint/cache".'],
      ['a rule set to null', { rules: { 'madr/status-enum': null } }, 'Invalid severity null for rule "madr/status-enum": use one of "error", "warn", "off", or a list [severity, options].'],
      ['a rule set to false', { extends: ['madr-lint:recommended'], rules: { 'madr/status-enum': false } }, 'Invalid severity false for rule "madr/status-enum": use "off" instead.'],
    ] as const)('exits 2 for %s, discovered and with --config', { timeout: 60_000 }, ([, config, line]) => {
      const content = JSON.stringify(config);
      writeFileSync(join(dir, '.madrlintrc.json'), content);
      writeFileSync(join(dir, 'custom.json'), content);
      // Without --no-cache, so a run that linted would leave a cache behind.
      expectConfigError(runCli(dir, []), `${line}\n`);
      expectConfigError(
        runCli(dir, ['--config', 'custom.json']),
        `Failed to load config "custom.json": ${line}\n`,
      );
      expect(existsSync(join(dir, '.madr-lint'))).toBe(false);
    });

    it('lists every invalid value in one error', () => {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ adrDir: 42, cache: 'false', rules: { 'madr/status-enum': 'eror' } }),
      );
      expectConfigError(
        runCli(dir, ['--no-cache']),
        [
          'Invalid config (3 problems):',
          '  - Invalid adrDir 42: use a non-empty string, such as "docs/adr".',
          '  - Invalid cache "false": use true or false.',
          `  - Invalid severity "eror" for rule "madr/status-enum": ${SEVERITY_USE} Did you mean "error"?`,
          '',
        ].join('\n'),
      );
    }, 30_000);

    // `ci && 'error'` outside CI: undefined used to turn the rule off; read as
    // "not written" it would run at the preset severity without a message.
    it('exits 2 for a rule set to undefined, discovered and with --config', () => {
      const content =
        'const ci = process.env.MADR_LINT_TEST_UNSET;\nexport default { extends: ["madr-lint:recommended"], rules: { "madr/no-duplicate-numbering": ci && "error" } };\n';
      writeFileSync(join(dir, 'madr-lint.config.mjs'), content);
      writeFileSync(join(dir, 'custom.mjs'), content);
      const line =
        'Invalid severity undefined for rule "madr/no-duplicate-numbering": use "off" instead, or remove the entry.';
      expectConfigError(runCli(dir, ['--no-cache']), `${line}\n`);
      expectConfigError(
        runCli(dir, ['--no-cache', '--config', 'custom.mjs']),
        `Failed to load config "custom.mjs": ${line}\n`,
      );
    }, 60_000);

    // The linter reads the resolved value later; it must be the value that was
    // checked, not a second read of the user's getter.
    it('lints with the severity it checked when a getter would change it', () => {
      writeFileSync(
        join(dir, 'madr-lint.config.mjs'),
        [
          'let reads = 0;',
          'const tuple = Object.defineProperty(["x"], 0, {',
          '  get() { reads += 1; if (reads > 1) throw new Error("second read"); return "error"; },',
          '});',
          'export default { rules: { "madr/status-enum": tuple } };',
          '',
        ].join('\n'),
      );
      const r = runCli(dir, ['--no-cache', '--format', 'json']);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(1);
      expect(ruleNames(r)).toEqual(['error madr/status-enum']);
    }, 30_000);

    it('keeps the rule options error for an options object the rule rejects', () => {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ rules: { 'madr/status-enum': ['error', { bogus: 1 }] } }),
      );
      expectConfigError(
        runCli(dir, ['--no-cache']),
        'Invalid rule options in config: Invalid options for rule madr/status-enum: data must NOT have additional properties\n',
      );
    }, 30_000);

    it.for([
      ['["error"]', ['error'], 1, ['error madr/status-enum']],
      ['["warn", {}]', ['warn', {}], 0, ['warn madr/status-enum']],
      ['["off", options the rule rejects]', ['off', { bogus: 1 }], 0, []],
      ['["error", null]', ['error', null], 1, ['error madr/status-enum']],
    ] as const)('still lints with %s', { timeout: 30_000 }, ([, value, status, reported]) => {
      writeFileSync(
        join(dir, '.madrlintrc.json'),
        JSON.stringify({ rules: { 'madr/status-enum': value } }),
      );
      const r = runCli(dir, ['--no-cache', '--format', 'json']);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(status);
      expect(ruleNames(r)).toEqual(reported);
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // A discovered config file that cannot be loaded (#225) gets the message
  // --config already prints: `Failed to load config "<file>": <reason>`, no
  // stack trace, exit 2. Some reasons (a JSON parse error that quotes the
  // file, a jiti ParseError) span two lines on both paths.
  // ──────────────────────────────────────────────────────────────────────────
  describe('a discovered config file that fails to load (#225)', () => {
    const STACK_LINE = /^\s+at /m;
    const UNPRINTABLE = 'the thrown value cannot be converted to a string';
    // `instanceof` on these throws, so the error handler cannot classify them
    // with a bare `instanceof` check.
    const PROXY_PROTO_THROWS = 'throw new Proxy({}, { getPrototypeOf() { throw null; } });\n';
    const REVOKED_PROXY =
      'const { proxy, revoke } = Proxy.revocable({}, {});\nrevoke();\nthrow proxy;\n';

    function expectLoadFailure(r: CliResult, name: string): void {
      const prefix = `Failed to load config "${name}": `;
      expect(r.stderr.slice(0, prefix.length)).toBe(prefix);
      expect(r.stderr).not.toMatch(STACK_LINE);
      expect(r.stdout).toBe('');
      expect(r.status).toBe(2);
    }

    const CASES = [
      ['.madrlintrc.json', 'empty', ''],
      ['.madrlintrc.json', 'truncated', '{ "rules": '],
      ['.madrlintrc.json', 'comment-only', '// madr-lint config\n'],
      [
        'madr-lint.config.cjs',
        'getter that throws',
        'module.exports = { rule: {}, get madrVersion() { throw new Error("getter failed"); } };\n',
      ],
      [
        'madr-lint.config.cjs',
        'Proxy whose ownKeys throws',
        'module.exports = { rules: new Proxy({}, { ownKeys() { throw new Error("cannot enumerate rules"); } }) };\n',
      ],
      ['madr-lint.config.cjs', 'top-level throw', 'throw new Error("config failed");\n'],
      ['madr-lint.config.cjs', 'syntax error', 'module.exports = { rules: { ;\n'],
      ['madr-lint.config.ts', 'syntax error', 'export default { rules: { ;\n'],
      ['madr-lint.config.cjs', 'string throw', 'throw "boom";\n'],
      ['madr-lint.config.cjs', 'null throw', 'throw null;\n'],
      ['madr-lint.config.cjs', 'unprintable throw', 'throw Object.create(null);\n'],
      ['madr-lint.config.cjs', 'undefined throw', 'throw undefined;\n'],
      ['madr-lint.config.cjs', 'zero throw', 'throw 0;\n'],
      ['madr-lint.config.cjs', 'Proxy throw whose getPrototypeOf throws', PROXY_PROTO_THROWS],
      ['madr-lint.config.cjs', 'revoked Proxy throw', REVOKED_PROXY],
    ] as const;

    it.for(CASES)(
      'exits 2 for a discovered %s (%s), with the --config message',
      { timeout: 30_000 },
      ([name, , content]) => {
        writeFileSync(join(dir, name), content);
        writeFileSync(join(dir, 'wrong.md'), '# x\n');
        const discovered = runCli(dir, ['--no-cache', 'wrong.md']);
        expectLoadFailure(discovered, name);
        const explicit = runCli(dir, ['--no-cache', '--config', name, 'wrong.md']);
        expect(discovered.stderr).toBe(explicit.stderr);
      },
    );

    // Controls: what --config prints for these files stays as it was.
    it.for([
      ['.madrlintrc.json', '', 'Unexpected end of JSON input'],
      [
        'madr-lint.config.cjs',
        'module.exports = { rule: {}, get madrVersion() { throw new Error("getter failed"); } };\n',
        'getter failed',
      ],
      [
        'madr-lint.config.cjs',
        'module.exports = { rules: new Proxy({}, { ownKeys() { throw new Error("cannot enumerate rules"); } }) };\n',
        'cannot enumerate rules',
      ],
      ['madr-lint.config.cjs', 'throw new Error("config failed");\n', 'config failed'],
      ['madr-lint.config.cjs', 'throw "boom";\n', 'boom'],
      ['madr-lint.config.cjs', 'throw null;\n', 'null'],
      ['madr-lint.config.cjs', 'throw undefined;\n', 'undefined'],
      ['madr-lint.config.cjs', 'throw 0;\n', '0'],
    ] as const)(
      'keeps the --config message for %s %j',
      { timeout: 30_000 },
      ([name, content, reason]) => {
        writeFileSync(join(dir, name), content);
        writeFileSync(join(dir, 'wrong.md'), '# x\n');
        expectConfigError(
          runCli(dir, ['--no-cache', '--config', name, 'wrong.md']),
          `Failed to load config "${name}": ${reason}\n`,
        );
      },
    );

    it('keeps the --config message for a syntax error in a module', () => {
      writeFileSync(join(dir, 'madr-lint.config.cjs'), 'module.exports = { rules: { ;\n');
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      expectLoadFailure(
        runCli(dir, ['--no-cache', '--config', 'madr-lint.config.cjs', 'wrong.md']),
        'madr-lint.config.cjs',
      );
    }, 30_000);

    it('exits 2 without crashing for a thrown value that cannot be printed', () => {
      writeFileSync(join(dir, 'madr-lint.config.cjs'), 'throw Object.create(null);\n');
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      expectConfigError(
        runCli(dir, ['--no-cache', 'wrong.md']),
        `Failed to load config "madr-lint.config.cjs": ${UNPRINTABLE}\n`,
      );
      expectConfigError(
        runCli(dir, ['--no-cache', '--config', 'madr-lint.config.cjs', 'wrong.md']),
        `Failed to load config "madr-lint.config.cjs": ${UNPRINTABLE}\n`,
      );
    }, 30_000);

    it.for([
      ['a Proxy whose getPrototypeOf throws', PROXY_PROTO_THROWS],
      ['a revoked Proxy', REVOKED_PROXY],
    ] as const)(
      'exits 2 with --config when the config throws %s',
      { timeout: 30_000 },
      ([, content]) => {
        writeFileSync(join(dir, 'madr-lint.config.cjs'), content);
        writeFileSync(join(dir, 'wrong.md'), '# x\n');
        expectConfigError(
          runCli(dir, ['--no-cache', '--config', 'madr-lint.config.cjs', 'wrong.md']),
          `Failed to load config "madr-lint.config.cjs": ${UNPRINTABLE}\n`,
        );
      },
    );

    it('names the first config file in discovery order', () => {
      writeFileSync(join(dir, '.madrlintrc.ts'), 'throw new Error("first");\n');
      writeFileSync(
        join(dir, 'madr-lint.config.cjs'),
        'module.exports = { rules: { "madr/filename-format": "off" } };\n',
      );
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      expectConfigError(
        runCli(dir, ['--no-cache', 'wrong.md']),
        'Failed to load config ".madrlintrc.ts": first\n',
      );
    }, 30_000);

    // Controls: a valid discovered config of each type still lints.
    it.for([
      ['.madrlintrc.json', '{ "rules": { "madr/filename-format": "error" } }\n'],
      ['madr-lint.config.cjs', 'module.exports = { rules: { "madr/filename-format": "error" } };\n'],
      ['madr-lint.config.ts', 'export default { rules: { "madr/filename-format": "error" } };\n'],
    ] as const)('lints with a valid discovered %s', { timeout: 30_000 }, ([name, content]) => {
      writeFileSync(join(dir, name), content);
      writeFileSync(join(dir, 'wrong.md'), '# x\n');
      const r = runCli(dir, ['--no-cache', 'wrong.md']);
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain('madr/filename-format');
      expect(r.status).toBe(1);
    });
  });
});
