import { constants } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeWriteFailure } from '../../src/core/path-problem.js';

// #266: chmod can only produce EACCES, so the other codes use errors built the
// way Node builds them.
function systemError(code: 'EPERM' | 'EROFS' | 'ENOSPC'): Error {
  return Object.assign(new Error(`${code}: test`), {
    code,
    errno: -constants.errno[code],
    syscall: 'open',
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

  it('returns null for an error that is not a system error', () => {
    const argument = Object.assign(new TypeError('bad'), { code: 'ERR_INVALID_ARG_TYPE' });
    expect(describeWriteFailure(argument, path, cwd)).toBeNull();
    expect(describeWriteFailure(new Error('bug'), path, cwd)).toBeNull();
    expect(describeWriteFailure('bug', path, cwd)).toBeNull();
  });
});
