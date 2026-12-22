import { writeFileSync } from 'node:fs';
import type { FixedFile } from './lint.js';
import { describeRewriteFailure } from './path-problem.js';

/**
 * Write the changed files of a fix run in place. A file that cannot be written
 * does not stop the others (#266). Returns one line per failure, in file order.
 */
export function writeFixedFiles(
  files: readonly Pick<FixedFile, 'absPath' | 'fixed' | 'changed'>[],
  cwd: string,
  write: (path: string, data: string, encoding: 'utf8') => void = writeFileSync,
): string[] {
  const failures: string[] = [];
  for (const f of files) {
    if (!f.changed) continue;
    try {
      write(f.absPath, f.fixed, 'utf8');
    } catch (err) {
      const line = describeRewriteFailure(err, f.absPath, cwd);
      if (line === null) throw err;
      failures.push(line);
    }
  }
  return failures;
}
