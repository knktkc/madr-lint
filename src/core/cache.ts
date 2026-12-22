import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { nullProtoMap } from './null-proto-map.js';
import { readStateFile, writeFileReplacingLinks } from './safe-fs.js';
import type { Diagnostic } from './types.js';

/**
 * Per-file cache entry: the file content's sha1 hash plus the per-file
 * diagnostics that the rule pipeline emitted last time.
 *
 * Note: project (cross-file) diagnostics are NOT cached — they depend on
 * the entire file set and would invalidate on any add/remove/rename.
 */
export interface CacheEntry {
  contentHash: string;
  perFileDiagnostics: Diagnostic[];
}

/**
 * On-disk manifest schema version. Bump whenever the shape of what we CACHE
 * changes — in particular the `Diagnostic` shape inside `perFileDiagnostics`.
 * pkgVersion invalidation only saves npm upgraders; repo devs and
 * same-version CI caches would otherwise be served stale-shape entries
 * verbatim (e.g. diagnostics missing the #67 `suggestion`/`docsUrl` keys,
 * silently dropped from json output). History: 3 = Diagnostic gained the
 * `fixable` boolean (#28); 2 = Diagnostic gained `suggestion` + `docsUrl`
 * (#67); 1 (implicit) = pre-schema manifests, which carry no `schemaVersion`
 * field at all.
 */
export const CACHE_SCHEMA_VERSION = 3;

export interface CacheManifest {
  /** Manifest schema version. Missing or mismatched ⇒ the cache is cold. */
  schemaVersion: number;
  /** madr-lint version when this manifest was written. Mismatch invalidates the cache. */
  version: string;
  /** Stable hash of the resolved config. Mismatch invalidates the cache. */
  configHash: string;
  /** Per-file cached entries, keyed by POSIX-normalized relative path. */
  files: Record<string, CacheEntry>;
}

export function computeContentHash(content: string): string {
  return createHash('sha1').update(content, 'utf8').digest('hex');
}

export function computeConfigHash(config: unknown): string {
  return createHash('sha1').update(stableStringify(config), 'utf8').digest('hex');
}

/**
 * Stable JSON stringify: object keys are sorted so the same logical
 * config always produces the same hash regardless of property insertion
 * order. Cycles are not handled — config objects are tree-shaped.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  const entries = Object.entries(value as Record<string, unknown>).toSorted(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
  );
  return (
    '{' +
    entries
      .map(([k, v]) => JSON.stringify(k) + ':' + stableStringify(v))
      .join(',') +
    '}'
  );
}

export function manifestPath(cacheDir: string): string {
  return join(cacheDir, 'manifest.json');
}

/**
 * Returns null when there is no usable manifest. Throws `UnreadablePathError`
 * when it cannot be read for lack of permission (#266).
 */
export function loadManifest(
  path: string,
  root: string = dirname(path),
): CacheManifest | null {
  const text = readStateFile(path, root);
  if (text === null) return null;
  try {
    const data = JSON.parse(text) as Partial<CacheManifest>;
    if (
      // Single invalidation point for schema drift: an unknown (or absent)
      // schema version nulls here, so every consumer sees a cold cache — no
      // scattered re-hydration of stale-shape entries downstream.
      data.schemaVersion !== CACHE_SCHEMA_VERSION ||
      typeof data.version !== 'string' ||
      typeof data.configHash !== 'string' ||
      typeof data.files !== 'object' ||
      data.files === null
    ) {
      return null;
    }
    // Rehydrate onto a null prototype: path keys come from the filesystem, so
    // a file named `__proto__` must behave as ordinary data on both read and
    // write (#56). JSON.parse gives it as an OWN property; copying it onto a
    // plain object would hand it back to the inherited setter.
    const files = nullProtoMap<CacheEntry>();
    for (const [key, entry] of Object.entries(
      data.files as Record<string, CacheEntry>,
    )) {
      files[key] = entry;
    }
    return { ...(data as CacheManifest), files };
  } catch {
    return null;
  }
}

/** `root` bounds the link check on parent directories. See `writeFileReplacingLinks`. */
export function saveManifest(
  path: string,
  manifest: CacheManifest,
  root: string = dirname(path),
): void {
  writeFileReplacingLinks(path, JSON.stringify(manifest), root);
}
