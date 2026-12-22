import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBaseline } from '../../src/core/baseline.js';
import { loadManifest } from '../../src/core/cache.js';
import { findAdrFiles, findAdrFilesWithinRoot } from '../../src/core/discover.js';
import { lintAndFix, lintFiles } from '../../src/core/lint.js';
import { loadBaseline } from '../../src/index.js';
import statusEnum from '../../src/rules/status-enum/index.js';

// #257: a path the walk or the read cannot open stops the run with one typed
// error that names the path. The error keeps Node's message, so `init`, which
// prints err.message in its Note, reads the same as before.

const cannotChmod = process.platform === 'win32' || process.getuid?.() === 0;

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to throw');
}

/** Runs `fn` with `path` at mode 000, restoring it before returning. */
function withLocked<T>(path: string, restore: number, fn: () => T): T {
  chmodSync(path, 0o000);
  try {
    return fn();
  } finally {
    chmodSync(path, restore);
  }
}

describe('unreadable paths (#257)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'madr-lint-unreadable-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function lockedDocs<T>(fn: () => T): T {
    mkdirSync(join(dir, 'docs/adr'), { recursive: true });
    writeFileSync(join(dir, 'docs/adr/0001-a.md'), '# a');
    return withLocked(join(dir, 'docs'), 0o755, fn);
  }

  describe('findAdrFiles', () => {
    it.skipIf(cannotChmod)('throws an UnreadablePathError for a subdirectory it cannot read', () => {
      writeFileSync(join(dir, '0001-a.md'), '# a');
      const locked = join(dir, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, '0002-b.md'), '# b');
      const err = withLocked(locked, 0o755, () => thrownBy(() => findAdrFiles(dir)));
      expect(err).toMatchObject({
        name: 'UnreadablePathError',
        path: locked,
        kind: 'directory',
        code: 'EACCES',
      });
      expect((err as Error).message).toBe(
        `EACCES: permission denied, scandir '${locked}'`,
      );
    });
  });

  // #266: the baseline and the cache manifest get the same typed error.
  describe.for([
    { name: 'readBaseline', load: readBaseline },
    { name: 'loadManifest', load: loadManifest },
  ])('$name', ({ load }) => {
    it.skipIf(cannotChmod)('throws for a file it cannot read', () => {
      const path = join(dir, 'state.json');
      writeFileSync(path, '{}');
      const err = withLocked(path, 0o644, () => thrownBy(() => load(path, dir)));
      expect(err).toMatchObject({ name: 'UnreadablePathError', path, kind: 'file', code: 'EACCES' });
    });

    it.skipIf(cannotChmod)('throws for a path it cannot look up', () => {
      const parent = join(dir, 'state');
      const path = join(parent, 'state.json');
      mkdirSync(parent);
      const err = withLocked(parent, 0o755, () => thrownBy(() => load(path, dir)));
      expect(err).toMatchObject({ name: 'UnreadablePathError', path, kind: 'path', code: 'EACCES' });
    });

    // lstat can throw ENOTDIR here, despite throwIfNoEntry.
    it('returns null below a file', () => {
      writeFileSync(join(dir, 'state'), '');
      expect(load(join(dir, 'state/state.json'), dir)).toBeNull();
    });
  });

  // The exported function keeps the behavior it had before #266: only the CLI
  // stops for a baseline it cannot read.
  describe('loadBaseline, the library export', () => {
    it.skipIf(cannotChmod)('returns null for a file it cannot read', () => {
      const path = join(dir, 'baseline.json');
      writeFileSync(path, '{"version":1,"entries":{}}');
      expect(withLocked(path, 0o644, () => loadBaseline(path))).toBeNull();
    });

    it.skipIf(cannotChmod)('throws the plain lstat error below a locked directory', () => {
      const parent = join(dir, '.madr-lint');
      const path = join(parent, 'baseline.json');
      mkdirSync(parent);
      const err = withLocked(parent, 0o755, () => thrownBy(() => loadBaseline(path, dir)));
      expect((err as Error).name).toBe('Error');
      expect((err as Error).message).toBe(`EACCES: permission denied, lstat '${path}'`);
      expect(err).toMatchObject({ code: 'EACCES', syscall: 'lstat', path });
      expect(err).not.toHaveProperty('kind');
      expect(err).not.toHaveProperty('cause');
    });

    // Whether lstat throws ENOTDIR here depends on the Node version.
    it('does what lstat does below a file', () => {
      writeFileSync(join(dir, '.madr-lint'), '');
      const path = join(dir, '.madr-lint/baseline.json');
      const outcome = (fn: () => unknown) => {
        try {
          return fn() ?? null;
        } catch (err) {
          return String(err);
        }
      };
      expect(outcome(() => loadBaseline(path, dir))).toBe(
        outcome(() => lstatSync(path, { throwIfNoEntry: false })),
      );
    });
  });

  // existsSync() called a target under an unsearchable directory absent.
  describe('a target under a directory that cannot be searched', () => {
    it.skipIf(cannotChmod)('throws an UnreadablePathError naming the target', () => {
      const target = join(dir, 'docs/adr');
      const err = lockedDocs(() => thrownBy(() => findAdrFiles(target)));
      expect(err).toMatchObject({
        name: 'UnreadablePathError',
        path: target,
        kind: 'path',
        code: 'EACCES',
      });
    });

    it.skipIf(cannotChmod)('does the same through findAdrFilesWithinRoot', () => {
      for (const input of ['docs/adr', 'docs/adr/0001-a.md']) {
        const err = lockedDocs(() => thrownBy(() => findAdrFilesWithinRoot(input, dir)));
        expect(err).toMatchObject({ name: 'UnreadablePathError', kind: 'path', code: 'EACCES' });
      }
    });
  });

  // A target that is not there keeps returning [], as with existsSync().
  describe('a target that does not exist', () => {
    it('returns [] below a file (ENOTDIR)', () => {
      writeFileSync(join(dir, 'file.md'), '# a');
      expect(findAdrFiles(join(dir, 'file.md', 'x'))).toEqual([]);
    });

    it('returns [] for a missing path (ENOENT)', () => {
      expect(findAdrFiles(join(dir, 'missing', 'adr'))).toEqual([]);
    });

    it('returns [] for a path with a null byte', () => {
      expect(findAdrFiles(join(dir, 'a\u0000b'))).toEqual([]);
    });
  });

  describe.for([
    ['lintFiles', (d: string, files: string[]) => lintFiles({
      rules: [statusEnum],
      ruleSeverity: { 'madr/status-enum': 'error' },
      files,
      cwd: d,
    })],
    ['lintAndFix', (d: string, files: string[]) => lintAndFix({
      rules: [statusEnum],
      ruleSeverity: { 'madr/status-enum': 'error' },
      files,
      cwd: d,
    })],
  ] as const)('%s', ([, run]) => {
    it.skipIf(cannotChmod)('throws an UnreadablePathError for a file it cannot read', () => {
      const ok = join(dir, '0001-a.md');
      const locked = join(dir, '0002-b.md');
      writeFileSync(ok, '# a\n\n- Status: Accepted\n');
      writeFileSync(locked, '# b\n');
      const err = withLocked(locked, 0o644, () => thrownBy(() => run(dir, [ok, locked])));
      expect(err).toMatchObject({
        name: 'UnreadablePathError',
        path: locked,
        kind: 'file',
        code: 'EACCES',
      });
      expect((err as Error).message).toBe(`EACCES: permission denied, open '${locked}'`);
    });

    // A file removed between the walk and the read.
    it('throws an UnreadablePathError for a file that no longer exists', () => {
      const gone = join(dir, '0001-gone.md');
      expect(thrownBy(() => run(dir, [gone]))).toMatchObject({
        name: 'UnreadablePathError',
        path: gone,
        kind: 'file',
        code: 'ENOENT',
      });
    });

    // A file replaced by a directory between the walk and the read.
    it('throws an UnreadablePathError for a directory in place of a file', () => {
      const folder = join(dir, '0001-folder.md');
      mkdirSync(folder);
      expect(thrownBy(() => run(dir, [folder]))).toMatchObject({
        name: 'UnreadablePathError',
        path: folder,
        kind: 'file',
        code: 'EISDIR',
      });
    });

    // An argument error is a bug in the caller, not a path problem: it must
    // surface unchanged.
    it('lets an invalid path argument through unchanged', () => {
      const err = thrownBy(() => run(dir, [join(dir, 'a\u0000b.md')]));
      expect(err).toBeInstanceOf(TypeError);
      expect(err).toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
    });
  });
});
