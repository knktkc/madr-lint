import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findAdrFiles } from '../../src/core/discover.js';
import { lintAndFix, lintFiles } from '../../src/core/lint.js';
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
