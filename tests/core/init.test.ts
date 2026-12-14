import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ADR_DIR_CANDIDATES,
  GETTING_STARTED_URL,
  buildEpilogue,
  detectAdrDir,
  detectConfigFormat,
  detectMadrVersion,
  findExistingConfigFile,
  renderConfig,
} from '../../src/core/init.js';

function writeAdr(dir: string, filename: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), content);
}

const V4_FRONTMATTER = `---
status: accepted
date: 2026-01-01
decision-makers:
  - alice
---

# 0001-example

## Context and Problem Statement

x
`;

const V3_FRONTMATTER = `---
status: accepted
date: 2026-01-01
deciders: alice
---

# 0001-example

## Context and Problem Statement

x
`;

const V2_BODY_LIST = `# 0001-example

* Status: accepted
* Date: 2026-01-01
* Deciders: alice

## Context and Problem Statement

x
`;

const NO_METADATA = `# 0001-example

## Context and Problem Statement

x
`;

/** MADR frontmatter plus a body metadata list in the same file. */
const MIXED_V3_LIST = `---
status: accepted
---

# A

* Date: 2026-01-01

## Context and Problem Statement

x
`;

function pad(n: number): string {
  return String(n).padStart(4, '0');
}

describe('core/init', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'madr-lint-init-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe('ADR_DIR_CANDIDATES', () => {
    it('is the fixed priority order from the issue spec', () => {
      expect(ADR_DIR_CANDIDATES).toEqual([
        'docs/adr',
        'docs/decisions',
        'doc/adr',
        'adr',
        'docs/architecture/decisions',
      ]);
    });
  });

  describe('detectAdrDir', () => {
    it('falls back to docs/adr with source "fallback" when nothing is found', () => {
      const result = detectAdrDir(dir);
      expect(result).toEqual({ adrDir: 'docs/adr', source: 'fallback' });
    });

    // #257: a candidate under a directory that cannot be searched is not a
    // candidate; detection moves on instead of throwing.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'skips candidates under a directory that cannot be searched',
      () => {
        writeAdr(join(dir, 'docs/adr'), '0001-a.md', NO_METADATA);
        writeAdr(join(dir, 'doc/adr'), '0001-b.md', NO_METADATA);
        chmodSync(join(dir, 'docs'), 0o000);
        try {
          expect(detectAdrDir(dir)).toEqual({ adrDir: 'doc/adr', source: 'detected' });
        } finally {
          chmodSync(join(dir, 'docs'), 0o755);
        }
      },
    );

    // lstatSync throws ENOTDIR below a file even with throwIfNoEntry: false,
    // on every Node version tested (22.11.0, 22.23.4, 24.22.1).
    it('skips candidates below a file', () => {
      writeFileSync(join(dir, 'docs'), 'not a directory');
      expect(detectAdrDir(dir)).toEqual({ adrDir: 'docs/adr', source: 'fallback' });
    });

    it('detects docs/adr when it contains an NNNN-*.md file', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-use-x.md', NO_METADATA);
      const result = detectAdrDir(dir);
      expect(result).toEqual({ adrDir: 'docs/adr', source: 'detected' });
    });

    it('detects docs/decisions when docs/adr is absent', () => {
      writeAdr(join(dir, 'docs/decisions'), '0001-use-x.md', NO_METADATA);
      const result = detectAdrDir(dir);
      expect(result).toEqual({ adrDir: 'docs/decisions', source: 'detected' });
    });

    it('prefers docs/adr over docs/decisions when both are present', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', NO_METADATA);
      writeAdr(join(dir, 'docs/decisions'), '0001-b.md', NO_METADATA);
      const result = detectAdrDir(dir);
      expect(result.adrDir).toBe('docs/adr');
    });

    it('detects doc/adr when earlier candidates are absent', () => {
      writeAdr(join(dir, 'doc/adr'), '0001-a.md', NO_METADATA);
      const result = detectAdrDir(dir);
      expect(result).toEqual({ adrDir: 'doc/adr', source: 'detected' });
    });

    it('detects adr/ when earlier candidates are absent', () => {
      writeAdr(join(dir, 'adr'), '0001-a.md', NO_METADATA);
      const result = detectAdrDir(dir);
      expect(result).toEqual({ adrDir: 'adr', source: 'detected' });
    });

    it('detects docs/architecture/decisions as the last-resort candidate', () => {
      writeAdr(join(dir, 'docs/architecture/decisions'), '0001-a.md', NO_METADATA);
      const result = detectAdrDir(dir);
      expect(result).toEqual({
        adrDir: 'docs/architecture/decisions',
        source: 'detected',
      });
    });

    it('ignores files that do not match the NNNN-*.md pattern', () => {
      writeAdr(join(dir, 'docs/adr'), 'README.md', NO_METADATA);
      const result = detectAdrDir(dir);
      expect(result).toEqual({ adrDir: 'docs/adr', source: 'fallback' });
    });

    it('does not scan recursively (top-level only, matches maxdepth 1)', () => {
      writeAdr(join(dir, 'docs/adr/nested'), '0001-a.md', NO_METADATA);
      const result = detectAdrDir(dir);
      // The only NNNN-*.md file is one level too deep under docs/adr/nested,
      // so docs/adr itself does not qualify — falls back.
      expect(result).toEqual({ adrDir: 'docs/adr', source: 'fallback' });
    });
  });

  describe('detectMadrVersion', () => {
    it('returns "auto" when the ADR dir has no files', () => {
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('returns "auto" when the ADR dir does not exist', () => {
      expect(detectMadrVersion(dir, 'does/not/exist')).toBe('auto');
    });

    it('detects v4 from frontmatter with decision-makers', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', V4_FRONTMATTER);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('v4');
    });

    it('detects v3 from frontmatter without decision-makers', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', V3_FRONTMATTER);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('v3');
    });

    it('detects v2 from body-list metadata with no frontmatter', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', V2_BODY_LIST);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('v2');
    });

    it('majority wins between v3 and v4, which share the frontmatter format', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr'), '0002-b.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr'), '0003-c.md', V4_FRONTMATTER);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('v3');
    });

    it('counts a body-list ADR with site-generator frontmatter as v2', () => {
      const SITE_V2 = '---\ntitle: A\nnav_order: 1\n---\n\n# A\n\n* Status: accepted\n';
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', SITE_V2);
      writeAdr(join(dir, 'docs/adr'), '0002-b.md', SITE_V2);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('v2');
    });

    it('returns "auto" when frontmatter and body-list files are mixed (#207)', () => {
      // A fixed version reads one format only, so the minority files' metadata
      // would go unread and fail madr/metadata-format.
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr'), '0002-b.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr'), '0003-c.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr'), '0004-d.md', V2_BODY_LIST);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('returns "auto" for a single file with MADR frontmatter plus a body metadata list', () => {
      // A fixed v3 reads frontmatter only, so the list's Date would go unread.
      const MIXED = '---\nstatus: accepted\n---\n\n# A\n\n* Date: 2026-01-01\n\n## Context and Problem Statement\n\nx\n';
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', MIXED);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('returns "auto" for a single file with v4 frontmatter plus a body metadata list', () => {
      const MIXED_V4 = '---\nstatus: accepted\ndecision-makers:\n  - alice\n---\n\n# A\n\n* Date: 2026-01-01\n\n## Context and Problem Statement\n\nx\n';
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', MIXED_V4);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('returns "auto" when one same-file mix sits among pure frontmatter files', () => {
      // The majority must not win: a fixed v3 would leave the mixed file's
      // list metadata unread.
      const MIXED = '---\nstatus: accepted\n---\n\n# A\n\n* Date: 2026-01-01\n\n## Context and Problem Statement\n\nx\n';
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr'), '0002-b.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr'), '0003-c.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr'), '0004-d.md', MIXED);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('keeps v3 for MADR frontmatter plus an ordinary leading list with no metadata key', () => {
      const PROSE_LIST = '---\nstatus: accepted\ndate: 2026-01-01\n---\n\n# A\n\n* first point\n* second point\n\n## Context and Problem Statement\n\nx\n';
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', PROSE_LIST);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('v3');
    });

    it('returns "auto" on an exact tie', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr'), '0002-b.md', V2_BODY_LIST);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('returns "auto" when no file carries recognizable metadata', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', NO_METADATA);
      writeAdr(join(dir, 'docs/adr'), '0002-b.md', NO_METADATA);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('reads every file, so frontmatter ADRs after the first 20 body-list ADRs still yield "auto"', () => {
      // 20 v2 files (0001-0020) + 5 v4 files (0021-0025): a repository that
      // migrated formats, oldest first. The initial lint reads all 25, and a
      // fixed v2 would leave the five v4 files' metadata unread.
      for (let i = 1; i <= 20; i++) {
        writeAdr(join(dir, 'docs/adr'), `${pad(i)}-v2.md`, V2_BODY_LIST);
      }
      for (let i = 21; i <= 25; i++) {
        writeAdr(join(dir, 'docs/adr'), `${pad(i)}-v4.md`, V4_FRONTMATTER);
      }
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('returns "auto" when a same-file mix is the 21st file', () => {
      for (let i = 1; i <= 20; i++) {
        writeAdr(join(dir, 'docs/adr'), `${pad(i)}-v3.md`, V3_FRONTMATTER);
      }
      writeAdr(join(dir, 'docs/adr'), '0021-mixed.md', MIXED_V3_LIST);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('returns "auto" for a same-file mix in a subdirectory', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr/archive'), '0002-b.md', MIXED_V3_LIST);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('returns "auto" for a body-list file in a subdirectory next to frontmatter files', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr/archive'), '0002-b.md', V2_BODY_LIST);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('returns "auto" for a body-list file whose name is outside NNNN-*.md', () => {
      writeAdr(join(dir, 'docs/adr'), '0001-a.md', V3_FRONTMATTER);
      writeAdr(join(dir, 'docs/adr'), 'notes.md', V2_BODY_LIST);
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
    });

    it('keeps a single format for a large set (25 v3 files)', () => {
      for (let i = 1; i <= 25; i++) {
        writeAdr(join(dir, 'docs/adr'), `${pad(i)}-v3.md`, V3_FRONTMATTER);
      }
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('v3');
    });

    it('decides the v3/v4 majority from all files, not the first 20', () => {
      // 12 v4 (0001-0012) then 18 v3 (0013-0030): v4 leads the first 20
      // (12 to 8), v3 leads overall (18 to 12).
      for (let i = 1; i <= 12; i++) {
        writeAdr(join(dir, 'docs/adr'), `${pad(i)}-v4.md`, V4_FRONTMATTER);
      }
      for (let i = 13; i <= 30; i++) {
        writeAdr(join(dir, 'docs/adr'), `${pad(i)}-v3.md`, V3_FRONTMATTER);
      }
      expect(detectMadrVersion(dir, 'docs/adr')).toBe('v3');
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'returns "auto" when a subdirectory cannot be read',
      () => {
        writeAdr(join(dir, 'docs/adr'), '0001-a.md', V3_FRONTMATTER);
        writeAdr(join(dir, 'docs/adr/locked'), '0002-b.md', V3_FRONTMATTER);
        chmodSync(join(dir, 'docs/adr/locked'), 0o000);
        try {
          expect(detectMadrVersion(dir, 'docs/adr')).toBe('auto');
        } finally {
          chmodSync(join(dir, 'docs/adr/locked'), 0o755);
        }
      },
    );
  });

  describe('detectConfigFormat', () => {
    it('returns "json" when there is no tsconfig.json and no package.json', () => {
      expect(detectConfigFormat(dir)).toBe('json');
    });

    it('returns "ts" when tsconfig.json is present', () => {
      writeFileSync(join(dir, 'tsconfig.json'), '{}');
      expect(detectConfigFormat(dir)).toBe('ts');
    });

    it('returns "ts" when package.json has typescript in devDependencies', () => {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ devDependencies: { typescript: '^5.0.0' } }),
      );
      expect(detectConfigFormat(dir)).toBe('ts');
    });

    it('returns "ts" when package.json has typescript in dependencies', () => {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ dependencies: { typescript: '^5.0.0' } }),
      );
      expect(detectConfigFormat(dir)).toBe('ts');
    });

    it('returns "json" when package.json has neither tsconfig nor typescript', () => {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ dependencies: { express: '^4.0.0' } }),
      );
      expect(detectConfigFormat(dir)).toBe('json');
    });

    it('returns "json" (does not throw) on a malformed package.json', () => {
      writeFileSync(join(dir, 'package.json'), '{ not valid json');
      expect(() => detectConfigFormat(dir)).not.toThrow();
      expect(detectConfigFormat(dir)).toBe('json');
    });
  });

  describe('findExistingConfigFile', () => {
    it('returns null when no config file exists', () => {
      expect(findExistingConfigFile(dir)).toBeNull();
    });

    it('finds .madrlintrc.json', () => {
      writeFileSync(join(dir, '.madrlintrc.json'), '{}');
      expect(findExistingConfigFile(dir)).toBe('.madrlintrc.json');
    });

    it('finds madr-lint.config.ts', () => {
      writeFileSync(join(dir, 'madr-lint.config.ts'), 'export default {};');
      expect(findExistingConfigFile(dir)).toBe('madr-lint.config.ts');
    });

    it('resolves priority order when multiple config files exist', () => {
      writeFileSync(join(dir, 'madr-lint.config.ts'), 'export default {};');
      writeFileSync(join(dir, '.madrlintrc.json'), '{}');
      // .madrlintrc.json precedes madr-lint.config.ts in CONFIG_FILES.
      expect(findExistingConfigFile(dir)).toBe('.madrlintrc.json');
    });
  });

  describe('renderConfig', () => {
    it('renders JSON without a madrVersion key when version is "auto"', () => {
      const content = renderConfig('json', { adrDir: 'docs/adr', madrVersion: 'auto' });
      const parsed = JSON.parse(content) as Record<string, unknown>;
      expect(parsed.extends).toEqual(['madr-lint:recommended']);
      expect(parsed.adrDir).toBe('docs/adr');
      expect(parsed.madrVersion).toBeUndefined();
    });

    it('renders JSON with an explicit madrVersion', () => {
      const content = renderConfig('json', { adrDir: 'docs/adr', madrVersion: 'v4' });
      const parsed = JSON.parse(content) as Record<string, unknown>;
      expect(parsed.madrVersion).toBe('v4');
    });

    it('renders a TS config extending madr-lint:recommended', () => {
      const content = renderConfig('ts', { adrDir: 'docs/decisions', madrVersion: 'auto' });
      expect(content).toContain("import { defineConfig } from 'madr-lint';");
      expect(content).toContain("extends: ['madr-lint:recommended']");
      expect(content).toContain("adrDir: 'docs/decisions'");
      expect(content).not.toContain('madrVersion');
    });

    it('renders a TS config with an explicit madrVersion', () => {
      const content = renderConfig('ts', { adrDir: 'docs/adr', madrVersion: 'v2' });
      expect(content).toContain("madrVersion: 'v2'");
    });
  });

  describe('buildEpilogue', () => {
    it('mentions the fallback default and that nothing was created', () => {
      const text = buildEpilogue({
        adrDir: 'docs/adr',
        adrDirSource: 'fallback',
        configPath: '.madrlintrc.json',
        filesChecked: 0,
        errors: 0,
        warnings: 0,
      });
      expect(text).toMatch(/docs\/adr/);
      expect(text).toMatch(/created nothing yet/i);
      expect(text).toContain(GETTING_STARTED_URL);
    });

    it('mentions the detected ADR directory', () => {
      const text = buildEpilogue({
        adrDir: 'docs/decisions',
        adrDirSource: 'detected',
        configPath: '.madrlintrc.json',
        filesChecked: 3,
        errors: 0,
        warnings: 0,
      });
      expect(text).toMatch(/detect/i);
      expect(text).toMatch(/docs\/decisions/);
    });

    it('mentions --dir when the directory was overridden', () => {
      const text = buildEpilogue({
        adrDir: 'custom/adr',
        adrDirSource: 'override',
        configPath: '.madrlintrc.json',
        filesChecked: 1,
        errors: 0,
        warnings: 0,
      });
      expect(text).toMatch(/--dir/);
    });

    it('suggests --update-baseline when violations are present', () => {
      const text = buildEpilogue({
        adrDir: 'docs/adr',
        adrDirSource: 'detected',
        configPath: '.madrlintrc.json',
        filesChecked: 5,
        errors: 2,
        warnings: 1,
      });
      expect(text).toMatch(/--update-baseline/);
    });

    it('does not suggest --update-baseline when there are no violations', () => {
      const text = buildEpilogue({
        adrDir: 'docs/adr',
        adrDirSource: 'detected',
        configPath: '.madrlintrc.json',
        filesChecked: 5,
        errors: 0,
        warnings: 0,
      });
      expect(text).not.toMatch(/--update-baseline/);
    });

    it('does not suggest --update-baseline when no files were linted yet', () => {
      const text = buildEpilogue({
        adrDir: 'docs/adr',
        adrDirSource: 'fallback',
        configPath: '.madrlintrc.json',
        filesChecked: 0,
        errors: 0,
        warnings: 0,
      });
      expect(text).not.toMatch(/--update-baseline/);
    });

    it('fallback with files found by the recursive lint must not claim nothing exists', () => {
      // detectAdrDir scans top-level only, but the initial lint is recursive:
      // a nested-only ADR tree is source 'fallback' WITH filesChecked > 0.
      // "created nothing yet" beside "found 5 error(s)" would contradict.
      const text = buildEpilogue({
        adrDir: 'docs/adr',
        adrDirSource: 'fallback',
        configPath: '.madrlintrc.json',
        filesChecked: 1,
        errors: 5,
        warnings: 0,
      });
      expect(text).not.toMatch(/created nothing yet/i);
      expect(text).not.toMatch(/no existing ADRs found/i);
      expect(text).toMatch(/docs\/adr/);
      expect(text).toMatch(/--update-baseline/);
    });

    it('fallback with a skipped initial lint must not claim no ADRs were found (#233)', () => {
      // filesChecked is 0 because the lint never looked (unreadable
      // directory, or a link out of the working directory), not because the
      // directory is empty.
      const text = buildEpilogue({
        adrDir: 'docs/adr',
        adrDirSource: 'fallback',
        configPath: '.madrlintrc.json',
        filesChecked: 0,
        errors: 0,
        warnings: 0,
        lintSkipped: true,
      });
      expect(text).not.toMatch(/no existing ADRs found/i);
      expect(text).not.toMatch(/created nothing yet/i);
      expect(text).toMatch(/initial lint was skipped/i);
      expect(text).toMatch(/docs\/adr/);
    });

    it.for(['detected', 'override'] as const)(
      'a skipped initial lint leaves the %s epilogue unchanged',
      (adrDirSource) => {
        const input = {
          adrDir: 'docs/adr',
          adrDirSource,
          configPath: '.madrlintrc.json',
          filesChecked: 0,
          errors: 0,
          warnings: 0,
        };
        expect(buildEpilogue({ ...input, lintSkipped: true })).toBe(
          buildEpilogue(input),
        );
      },
    );
  });
});
