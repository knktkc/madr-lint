import { constants } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeRewriteFailure, describeWriteFailure } from '../../src/core/path-problem.js';

// #266: chmod can only produce EACCES, so the other codes use errors built the
// way Node builds them.
function systemError(code: keyof typeof constants.errno, syscall = 'open', path?: string): Error {
  return Object.assign(new Error(`${code}: test`), {
    code,
    errno: -constants.errno[code],
    syscall,
    ...(path === undefined ? {} : { path }),
  });
}

const cwd = join('/', 'project');
const path = join(cwd, 'docs', '0001-a.md');

describe('describeWriteFailure (#266)', () => {
  // Windows numbers its errors differently from os.constants.
  it.skipIf(process.platform === 'win32').for([
    ['EPERM', 'operation not permitted'],
    ['EROFS', 'read-only file system'],
    ['ENOSPC', 'no space left on device'],
  ] as const)('words %s', ([code, reason]) => {
    expect(describeWriteFailure(systemError(code), path, cwd)).toBe(
      `Cannot write file "docs/0001-a.md": ${reason} (${code}).`,
    );
  });

  // The write creates the parent directory first, and that is what failed.
  it.skipIf(process.platform === 'win32')('names the directory that could not be created', () => {
    const err = systemError('EEXIST', 'mkdir', join(cwd, 'docs'));
    expect(describeWriteFailure(err, path, cwd)).toBe(
      'Cannot create directory "docs": file already exists (EEXIST).',
    );
  });

  it('returns null for an error that is not a system error', () => {
    const argument = Object.assign(new TypeError('bad'), { code: 'ERR_INVALID_ARG_TYPE' });
    expect(describeWriteFailure(argument, path, cwd)).toBeNull();
    expect(describeWriteFailure(new Error('bug'), path, cwd)).toBeNull();
    expect(describeWriteFailure('bug', path, cwd)).toBeNull();
  });
});

// writeFileSync empties the file when it opens it, so only a refused open
// leaves the old contents.
describe.skipIf(process.platform === 'win32')('describeRewriteFailure (#266)', () => {
  const NOTE = ' The file may be incomplete; restore it from version control.';

  it.for([
    'EACCES',
    'EPERM',
    'EROFS',
    'EISDIR',
    'ENOENT',
    'ENOTDIR',
    'ELOOP',
    'ETXTBSY',
    'EBUSY',
  ] as const)('keeps the plain line when the open is refused with %s', (code) => {
    const err = systemError(code);
    const line = describeRewriteFailure(err, path, cwd);
    expect(line).toBe(describeWriteFailure(err, path, cwd));
    expect(line).toMatch(new RegExp(`^Cannot write file "docs/0001-a\\.md": .+ \\(${code}\\)\\.$`));
  });

  it('says the file may be incomplete when the disk is full', () => {
    expect(describeRewriteFailure(systemError('ENOSPC', 'write'), path, cwd)).toBe(
      `Cannot write file "docs/0001-a.md": no space left on device (ENOSPC).${NOTE}`,
    );
  });

  it.for([
    ['EIO', 'write'],
    ['EDQUOT', 'write'],
    ['EFBIG', 'write'],
    ['EIO', 'close'],
    ['ENOSPC', 'open'],
    // On Windows, open can empty the file before it fails with these.
    ['EMFILE', 'open'],
    ['ENFILE', 'open'],
    // An open can be refused with these, but here the file was open already.
    ['EACCES', 'write'],
    ['EPERM', 'write'],
  ] as const)('says the same for %s from %s', ([code, syscall]) => {
    const line = describeRewriteFailure(systemError(code, syscall), path, cwd);
    expect(line?.endsWith(NOTE)).toBe(true);
    expect(line).not.toContain('\n');
  });

  it('returns null for an error that is not a system error', () => {
    expect(describeRewriteFailure(new Error('bug'), path, cwd)).toBeNull();
  });
});
