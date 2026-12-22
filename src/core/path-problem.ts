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
 * system error and so may be a bug (#266). Every system error counts: whatever
 * its code (EACCES, EROFS, ENOSPC, …), it says the file was not written. `path`
 * is the file meant, since the error may name a temporary file next to it.
 */
export function describeWriteFailure(
  err: unknown,
  path: string,
  cwd: string,
): string | null {
  if (!(err instanceof Error)) return null;
  const { code, errno, syscall } = err as NodeJS.ErrnoException;
  if (typeof syscall !== 'string' || typeof errno !== 'number') return null;
  const reason = getSystemErrorMap().get(errno)?.[1] ?? 'system error';
  return problemLine('Cannot write file', path, cwd, reason, code ?? String(errno));
}
