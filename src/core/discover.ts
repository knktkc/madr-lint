import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Dirent,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export class PathOutsideRootError extends Error {
  constructor(input: string) {
    super(
      `"${input}" is a symbolic link path that resolves outside the working directory. Run from a directory that contains the target, or pass the real path.`,
    );
    this.name = 'PathOutsideRootError';
  }
}

// Errors from opening a path that the user's environment causes: permissions,
// or a file that changed between the walk and the read. Other codes keep
// surfacing as they are, since they may point at a bug.
const UNREADABLE_REASONS: Readonly<Record<string, string>> = {
  EACCES: 'permission denied',
  EPERM: 'operation not permitted',
  ENOENT: 'no such file or directory',
  ENOTDIR: 'not a directory',
  EISDIR: 'is a directory',
  ELOOP: 'too many levels of symbolic links',
  EMFILE: 'too many open files',
  ENFILE: 'too many open files in system',
};

/**
 * A directory the walk cannot list, or a file the lint cannot read (#257). The
 * message stays Node's own; `reason` and `path` let a caller word its own line.
 */
export class UnreadablePathError extends Error {
  readonly path: string;
  readonly kind: 'directory' | 'file';
  readonly code: string;
  readonly reason: string;

  constructor(
    path: string,
    kind: 'directory' | 'file',
    code: string,
    reason: string,
    cause: Error,
  ) {
    super(cause.message, { cause });
    this.name = 'UnreadablePathError';
    this.path = path;
    this.kind = kind;
    this.code = code;
    this.reason = reason;
  }
}

/**
 * Returns `err` as an `UnreadablePathError` when it is a system error with a
 * known code, otherwise `err` unchanged. An argument error such as
 * ERR_INVALID_ARG_VALUE has a code but no `syscall`, so it passes through.
 */
export function asUnreadable(
  err: unknown,
  path: string,
  kind: 'directory' | 'file',
): unknown {
  if (!(err instanceof Error)) return err;
  const { code, syscall } = err as NodeJS.ErrnoException;
  if (typeof syscall !== 'string' || typeof code !== 'string') return err;
  const reason = UNREADABLE_REASONS[code];
  return reason === undefined ? err : new UnreadablePathError(path, kind, code, reason, err);
}

/** `readFileSync(path, 'utf8')` that throws `UnreadablePathError` (#257). */
export function readAdrFile(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    throw asUnreadable(err, path, 'file');
  }
}

/**
 * Resolves a target path to a list of `.md` files to lint.
 *
 * - If the target is a directory: recursively walks it and returns every `.md`
 *   file, sorted lexicographically. Links found during the walk are skipped. See
 *   ADR-0010.
 * - If the target is a `.md` file: returns just that file. A link counts only
 *   if its target is also named `.md`.
 * - If the target is a non-`.md` file or does not exist: returns `[]`.
 *
 * The empty-array fallback lets the CLI print "No .md files found" rather
 * than crashing — the caller decides whether that is an error.
 */
export function findAdrFiles(target: string): string[] {
  if (!existsSync(target)) return [];

  const stat = statSync(target);
  if (stat.isFile()) {
    return target.endsWith('.md') && realpathSync(target).endsWith('.md')
      ? [target]
      : [];
  }
  if (!stat.isDirectory()) return [];

  // Not `readdirSync({ recursive: true })`: since Node 22.13 it also recurses
  // through directory links, which never ends with two self-referential links.
  const files: string[] = [];
  const pending = [target];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw asUnreadable(err, dir, 'directory');
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && entry.name.endsWith('.md')) files.push(path);
    }
  }
  return files.toSorted();
}

export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/**
 * `findAdrFiles` for a path from the command line or the config. Throws when a
 * link takes the path outside `root`. A path outside `root` that contains no
 * link stays allowed, since the repository cannot redirect it.
 */
export function findAdrFilesWithinRoot(input: string, root: string): string[] {
  // resolve() would turn an empty path into the whole working directory.
  if (input === '') return [];
  const absolute = resolve(root, input);
  let real: string;
  try {
    real = realpathSync(absolute);
  } catch {
    return findAdrFiles(absolute);
  }
  const realRoot = realpathSync(root);
  const lexical = resolve(realRoot, input);
  if (!isInside(realRoot, real) && relative(lexical, real) !== '') {
    throw new PathOutsideRootError(input);
  }
  return findAdrFiles(absolute);
}
