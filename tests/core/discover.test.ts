import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as discover from '../../src/core/discover.js';
import { findAdrFiles, findAdrFilesWithinRoot } from '../../src/core/discover.js';

describe('core/discover', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'madr-lint-discover-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds nothing for an empty path', () => {
    writeFileSync(join(dir, '0001-x.md'), '# x');
    expect(findAdrFilesWithinRoot('', dir)).toEqual([]);
  });

  it('finds .md files at the top level', () => {
    writeFileSync(join(dir, '0001-x.md'), '# x');
    writeFileSync(join(dir, '0002-y.md'), '# y');
    expect(findAdrFiles(dir)).toHaveLength(2);
  });

  it('finds .md files recursively', () => {
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, '0001-x.md'), '# x');
    writeFileSync(join(dir, 'sub', '0002-y.md'), '# y');
    expect(findAdrFiles(dir)).toHaveLength(2);
  });

  it('ignores non-.md files', () => {
    writeFileSync(join(dir, '0001-x.md'), '# x');
    writeFileSync(join(dir, 'README.txt'), 'x');
    writeFileSync(join(dir, '.gitignore'), 'x');
    expect(findAdrFiles(dir)).toHaveLength(1);
  });

  it('returns sorted absolute paths', () => {
    writeFileSync(join(dir, '0002-b.md'), '# b');
    writeFileSync(join(dir, '0001-a.md'), '# a');
    const files = findAdrFiles(dir);
    expect(files[0]).toMatch(/0001-a\.md$/);
    expect(files[1]).toMatch(/0002-b\.md$/);
  });

  it('returns empty array for empty directory', () => {
    expect(findAdrFiles(dir)).toEqual([]);
  });

  it('returns empty array for non-existent directory', () => {
    expect(findAdrFiles(join(dir, 'does-not-exist'))).toEqual([]);
  });

  describe('single file target', () => {
    it('returns the file itself when target is a .md file', () => {
      const file = join(dir, '0001-x.md');
      writeFileSync(file, '# x');
      expect(findAdrFiles(file)).toEqual([file]);
    });

    it('returns empty array when target is a non-.md file', () => {
      const file = join(dir, 'README.txt');
      writeFileSync(file, 'x');
      expect(findAdrFiles(file)).toEqual([]);
    });

    it('returns empty array when target is a non-existent file', () => {
      expect(findAdrFiles(join(dir, 'nope.md'))).toEqual([]);
    });
  });
});

function systemError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: stat '/x'`), { code, syscall: 'stat' });
}

// Whether a stat error means "nothing is there". Older Node 22 releases
// (22.11.0 at least) throw ENOTDIR from statSync(…, { throwIfNoEntry: false })
// for a path below a file, where newer Node returns undefined; both must read
// as missing. Built errors keep this independent of the Node version.
describe('isMissingPathError', () => {
  // Not imported by name until it exists, so this file still typechecks.
  const isMissing = (discover as unknown as Record<string, (err: unknown) => boolean>)
    .isMissingPathError;

  it.for(['ENOENT', 'ENOTDIR'])('treats %s as missing', (code) => {
    expect(isMissing?.(systemError(code))).toBe(true);
  });

  it.for(['EACCES', 'EPERM', 'ELOOP', 'EIO'])('does not treat %s as missing', (code) => {
    expect(isMissing?.(systemError(code))).toBe(false);
  });

  it('does not treat a value that is not an error as missing', () => {
    expect(isMissing?.({ code: 'ENOENT' })).toBe(false);
    expect(isMissing?.(undefined)).toBe(false);
  });
});
