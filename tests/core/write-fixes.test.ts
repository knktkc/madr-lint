import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeFixedFiles } from '../../src/core/write-fixes.js';

// #266: a full disk cannot be set up in CI, so the writer is replaced by one
// that throws errors built the way Node builds them.
function systemError(code: keyof typeof constants.errno, syscall: string): Error {
  return Object.assign(new Error(`${code}: test`), {
    code,
    errno: -constants.errno[code],
    syscall,
  });
}

const cwd = join('/', 'project');
const file = (name: string, changed = true) => ({
  absPath: join(cwd, name),
  fixed: `fixed ${name}`,
  changed,
});

describe('writeFixedFiles (#266)', () => {
  // Windows numbers its errors differently from os.constants.
  it.skipIf(process.platform === 'win32')(
    'writes past failures and returns their lines in file order',
    () => {
      const failures: Record<string, Error> = {
        [join(cwd, 'b.md')]: systemError('ENOSPC', 'write'),
        [join(cwd, 'd.md')]: systemError('EACCES', 'open'),
      };
      const written: string[] = [];
      const lines = writeFixedFiles(
        ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'].map((name) => file(name)),
        cwd,
        (path) => {
          const failure = failures[path];
          if (failure) throw failure;
          written.push(path);
        },
      );
      expect(lines).toEqual([
        'Cannot write file "b.md": no space left on device (ENOSPC). The file may be incomplete; restore it from version control.',
        'Cannot write file "d.md": permission denied (EACCES).',
      ]);
      expect(written).toEqual(['a.md', 'c.md', 'e.md'].map((name) => join(cwd, name)));
    },
  );

  it('writes each changed file once, as UTF-8, and skips the others', () => {
    const calls: unknown[][] = [];
    const lines = writeFixedFiles([file('a.md'), file('b.md', false)], cwd, (...args) => {
      calls.push(args);
    });
    expect(lines).toEqual([]);
    expect(calls).toEqual([[join(cwd, 'a.md'), 'fixed a.md', 'utf8']]);
  });

  it('rethrows an error that is not a system error', () => {
    const bug = new Error('bug');
    expect(() =>
      writeFixedFiles([file('a.md')], cwd, () => {
        throw bug;
      }),
    ).toThrow(bug);
  });

  it('writes to disk by default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'madr-lint-write-fixes-'));
    try {
      const absPath = join(dir, 'a.md');
      writeFileSync(absPath, 'old');
      expect(writeFixedFiles([{ absPath, fixed: 'é\n', changed: true }], dir)).toEqual([]);
      expect(readFileSync(absPath, 'utf8')).toBe('é\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
