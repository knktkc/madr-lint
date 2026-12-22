import { relative, sep } from 'node:path';
import { getSystemErrorMap } from 'node:util';
import type { UnreadablePathError } from './discover.js';

export function toPosix(p: string): string {
  if (sep === '/') return p;
  return p.split(sep).join('/');
}

// C0 and C1 controls, DEL, and the Unicode line and paragraph separators. Any
// of them in a printed path could start a new line, and a line that starts
// with "::" is a GitHub Actions workflow command.
// oxlint-disable-next-line no-control-regex -- matching controls is the point
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  '\b': '\\b',
  '\t': '\\t',
  '\n': '\\n',
  '\f': '\\f',
  '\r': '\\r',
};

// Escapes the way JSON.stringify does, so a value without control characters
// prints unchanged.
export function escapeControls(text: string): string {
  return text.replace(
    CONTROL_CHARACTERS,
    (c) => SHORT_ESCAPES[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function problemLine(
  action: string,
  path: string,
  cwd: string,
  reason: string,
  code: string,
): string {
  const shown = toPosix(relative(cwd, path)) || '.';
  return escapeControls(`${action} "${shown}": ${reason} (${code}).`);
}

/** One line for a path that could not be read, relative to `cwd` (#257). */
export function describeUnreadable(err: UnreadablePathError, cwd: string): string {
  // `path`: the target could not be looked up, so its kind is unknown.
  const action = err.kind === 'path' ? 'Cannot read' : `Cannot read ${err.kind}`;
  return problemLine(action, err.path, cwd, err.reason, err.code);
}

/**
 * One line for a file that could not be written, or null when `err` is not a
 * system error and so may be a bug (#266). Every system error counts, whatever
 * its code (EACCES, EROFS, ENOSPC, …). `path` is the file meant, since the error
 * may name a temporary file next to it. A failed mkdir is the exception: its
 * reason is about the directory, so the line names that.
 */
export function describeWriteFailure(
  err: unknown,
  path: string,
  cwd: string,
): string | null {
  if (!(err instanceof Error)) return null;
  const { code, errno, syscall, path: failed } = err as NodeJS.ErrnoException;
  if (typeof syscall !== 'string' || typeof errno !== 'number') return null;
  const reason = getSystemErrorMap().get(errno)?.[1] ?? 'system error';
  const shownCode = code ?? String(errno);
  return syscall === 'mkdir' && typeof failed === 'string'
    ? problemLine('Cannot create directory', failed, cwd, reason, shownCode)
    : problemLine('Cannot write file', path, cwd, reason, shownCode);
}

// Reasons to refuse opening an existing file for writing. A refused open leaves
// the file as it was. EMFILE and ENFILE are left out: on Windows, open can empty
// the file before it fails with them.
const OPEN_REFUSED: ReadonlySet<string | undefined> = new Set([
  'EACCES',
  'EPERM',
  'EROFS',
  'EISDIR',
  'ENOENT',
  'ENOTDIR',
  'ELOOP',
  'ETXTBSY',
  'EBUSY',
]);

/**
 * `describeWriteFailure` for a file written in place with `writeFileSync`, which
 * empties the file when it opens it. Unless the open was refused, the old
 * contents may be gone (e.g. ENOSPC from the write), so the line says so.
 */
export function describeRewriteFailure(
  err: unknown,
  path: string,
  cwd: string,
): string | null {
  const line = describeWriteFailure(err, path, cwd);
  if (line === null) return null;
  const { code, syscall } = err as NodeJS.ErrnoException;
  // The syscall too: a write can fail with EACCES or EPERM after the open.
  return syscall === 'open' && OPEN_REFUSED.has(code)
    ? line
    : `${line} The file may be incomplete; restore it from version control.`;
}
