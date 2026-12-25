// Pure logic of the Dependabot scope check: is a pull request inside the standing
// auto-merge scope of .claude/skills/dependabot-sweep/SKILL.md? The condition
// numbers below are this file's own. It classifies only. No I/O:
// scripts/dependabot-scope.ts collects the data and supplies the fetch.
// A wrong `eligible` is the severe failure: when in doubt, hold.
//
// Conditions 7 to 9 are a consistency check against Dependabot faults (#210
// declared 8.3.6 and bumped 8.3.7) and transitive movement (#243 moved
// `magic-string`). They are not a security boundary. Authenticity is a separate
// check that comes first: every commit `verification.verified == true` with API
// `author.login == "dependabot[bot]"`.

import {
  compareVersions,
  lockFindings,
  readLockfile,
  type Lockfile,
} from './pnpm-lock-keys.js';

export interface RangeCommit {
  sha: string;
  /** Author name. Anyone can forge it: the caller must not rely on it alone. */
  author: string;
  parents: number;
  /** The whole commit message. */
  body: string;
}

export interface TreeFile {
  /** The tree entry mode; `100644` is a regular file. */
  mode: string;
  /** The content; empty unless the mode is `100644`. */
  text: string;
}

/** The two root files at one commit; null when a file is not there. */
export interface RootFiles {
  manifest: TreeFile | null;
  lockfile: TreeFile | null;
}

export interface ScopeInput {
  /** `merge-base..head`, oldest first. */
  commits: RangeCommit[];
  /** Paths that differ between the merge base and head. */
  files: string[];
  /** At the merge base. */
  base: RootFiles;
  head: RootFiles;
}

export interface Dependency {
  name: string;
  version: string | undefined;
  type: string | undefined;
  updateType: string | undefined;
}

export type ParsedBody =
  | { ok: true; dependencies: Dependency[] }
  | { ok: false; reason: string };

export interface DependencyReport extends Dependency {
  /** `not checked` when conditions 2 to 4 already hold it. */
  age: number | 'unknown' | 'not checked';
  /** Whole days since publication; null when `age` is not a number. */
  ageDays: number | null;
}

export interface Reason {
  condition: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  /** A commit, dependency or path: text from the pull request. */
  about: string;
  text: string;
  /** More text from the pull request, shown after `text`. */
  value?: string;
}

export interface ScopeResult {
  verdict: 'eligible' | 'held';
  dependencies: DependencyReport[];
  reasons: Reason[];
}

export interface Lookup {
  /** Resolves to the parsed JSON at `url`; rejects when there is none. */
  fetchJson: (url: string) => Promise<unknown>;
  now: Date;
}

const BOT = 'dependabot[bot]';
const REGULAR = '100644';
/** pnpm's `minimumReleaseAge` of 4320 minutes. */
const MIN_AGE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const ALLOWED = new Set(['fast-check', 'tinybench', 'oxlint', 'tsx', 'vitest']);
const RELEASE_CHAIN = 'runs in the release workflow';
const UNDECIDED = 'not decided by the owner yet';
const HELD = new Map([
  ['tsup', RELEASE_CHAIN],
  ['typescript', RELEASE_CHAIN],
  ['@changesets/cli', RELEASE_CHAIN],
  ['@changesets/changelog-github', RELEASE_CHAIN],
  ['vite', UNDECIDED],
  ['@types/node', UNDECIDED],
  ['@types/mdast', UNDECIDED],
  ['@types/picomatch', UNDECIDED],
]);
const ROOT_FILES = ['package.json', 'pnpm-lock.yaml'];
const PLAIN_VERSION = /^\d+\.\d+\.\d+$/;
const PLAIN_RANGE = /^([\^~]?)(\d+\.\d+\.\d+)$/;
const MAX_TEXT_LENGTH = 200;

const HEADER = 'updated-dependencies:';
const ENTRY_LINE = /^([- ]) ([a-z][a-z-]*): (.+)$/;

/** A plain or double-quoted string; null for every other YAML form. */
function scalar(raw: string): string | null {
  const text = raw.trim();
  if (text.startsWith('"')) return /^"([^"\\]*)"$/.exec(text)?.[1] ?? null;
  return text === '' || /^['[{&*!|>]/.test(text) ? null : text;
}

/**
 * Read the `updated-dependencies:` block of a Dependabot commit message. Only
 * the form Dependabot writes is accepted: a list of flat `key: value` maps.
 */
export function parseCommitBody(body: string): ParsedBody {
  const refuse = (reason: string): ParsedBody => ({ ok: false, reason });
  const lines = body.split(/\r?\n/);
  const headers = lines.flatMap((line, i) => (line === HEADER && lines[i - 1] === '---' ? [i] : []));
  if (headers.length === 0) return refuse('no updated-dependencies block');
  if (headers.length > 1) return refuse('more than one updated-dependencies block');
  const start = headers[0]! + 1;
  const end = lines.indexOf('...', start);
  if (end === -1) return refuse('the updated-dependencies block does not end');
  if (lines.slice(end + 1).some((line) => line === HEADER || ENTRY_LINE.test(line))) {
    return refuse('entry lines after the end of the updated-dependencies block');
  }

  const entries: Map<string, string>[] = [];
  for (const line of lines.slice(start, end)) {
    const match = ENTRY_LINE.exec(line);
    const value = match ? scalar(match[3]!) : null;
    if (match?.[1] === '-') entries.push(new Map());
    const entry = entries.at(-1);
    if (!match || value === null || !entry || entry.has(match[2]!)) {
      return refuse('a malformed line in the updated-dependencies block');
    }
    entry.set(match[2]!, value);
  }

  const dependencies: Dependency[] = [];
  for (const entry of entries) {
    const name = entry.get('dependency-name');
    if (name === undefined) return refuse('an entry without a dependency-name');
    dependencies.push({
      name,
      version: entry.get('dependency-version'),
      type: entry.get('dependency-type'),
      updateType: entry.get('update-type'),
    });
  }
  return dependencies.length > 0
    ? { ok: true, dependencies }
    : refuse('an empty updated-dependencies block');
}

export const registryUrl = (name: string): string =>
  `https://registry.npmjs.org/${encodeURIComponent(name).replace(/^%40/, '@')}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** Condition 6: the age in days, and why the version is held, if it is. */
async function published(
  { name, version }: Dependency,
  lookup: Lookup,
): Promise<{ days: number | null; why: string[] }> {
  const unknown = { days: null, why: ['publish age unknown'] };
  if (version === undefined) return unknown;
  if (!PLAIN_VERSION.test(version)) return { days: null, why: ['not a plain x.y.z version'] };
  let packument: unknown;
  try {
    packument = await lookup.fetchJson(registryUrl(name));
  } catch {
    return unknown;
  }
  if (!isRecord(packument) || !isRecord(packument.versions)) return unknown;
  const manifest = Object.hasOwn(packument.versions, version)
    ? packument.versions[version]
    : undefined;
  if (!isRecord(manifest)) return { days: null, why: ['version is not published'] };
  const why = Object.hasOwn(manifest, 'deprecated') ? ['version is deprecated'] : [];
  const times = isRecord(packument.time) ? packument.time : {};
  const time = Object.hasOwn(times, version) ? times[version] : undefined;
  const date = typeof time === 'string' ? Date.parse(time) : Number.NaN;
  if (Number.isNaN(date)) return { days: null, why: [...why, 'publish age unknown'] };
  const days = (lookup.now.getTime() - date) / DAY_MS;
  if (days < MIN_AGE_DAYS) why.push(`published less than ${MIN_AGE_DAYS} days ago`);
  return { days, why };
}

async function registryIntegrity(
  name: string,
  version: string,
  lookup: Lookup,
): Promise<string | undefined> {
  try {
    const packument = await lookup.fetchJson(registryUrl(name));
    const value = own(own(own(own(packument, 'versions'), version), 'dist'), 'integrity');
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** `package.json` as an object, or null. */
function parseManifest(file: TreeFile): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(file.text);
    return isRecord(parsed) && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const own = (value: unknown, key: string): unknown =>
  isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;

/** The keys under which two objects differ, key order included. */
function differingKeys(a: unknown, b: unknown, ignored: Set<string>): string[] {
  const entries = (value: unknown): [string, unknown][] =>
    isRecord(value) ? Object.entries(value).filter(([key]) => !ignored.has(key)) : [];
  const [left, right] = [entries(a), entries(b)];
  if (JSON.stringify(left) === JSON.stringify(right)) return [];
  const text = (list: [string, unknown][]): Map<string, string | undefined> =>
    new Map(list.map(([key, value]) => [key, JSON.stringify(value)]));
  const [before, after] = [text(left), text(right)];
  const keys = [...new Set([...before.keys(), ...after.keys()])];
  const differing = keys.filter((key) => before.get(key) !== after.get(key));
  return differing.length > 0 ? differing : ['the order of the keys'];
}

/** Condition 7: only the declared devDependencies change, from one plain range to another. */
function manifestReasons(input: ScopeInput, declared: Dependency[]): Reason[] {
  const reasons: Reason[] = [];
  const add = (about: string, text: string, value?: string): void => {
    reasons.push({ condition: 7, about, text, ...(value === undefined ? {} : { value }) });
  };
  const [from, to] = [input.base.manifest, input.head.manifest];
  if (from?.mode !== REGULAR || to?.mode !== REGULAR) {
    add('package.json', 'not a regular file before and after');
    return reasons;
  }
  const [before, after] = [parseManifest(from), parseManifest(to)];
  if (!before || !after) {
    add('package.json', 'cannot be read');
    return reasons;
  }

  const names = new Set(declared.map((d) => d.name));
  const outside = [
    ...differingKeys(before, after, new Set(['devDependencies'])),
    ...differingKeys(before.devDependencies, after.devDependencies, names),
  ];
  if (outside.length > 0) {
    add('package.json', 'changed outside the declared devDependencies', outside.join(', '));
  }
  for (const { name, version } of declared) {
    const range = (manifest: Record<string, unknown>): RegExpExecArray | null => {
      const value = own(manifest.devDependencies, name);
      return typeof value === 'string' ? PLAIN_RANGE.exec(value) : null;
    };
    const [old, next] = [range(before), range(after)];
    if (!old || !next) add(name, 'not a devDependency with a plain range in package.json');
    else if (old[1] !== next[1]) add(name, 'the range operator changed in package.json');
    else if (next[2] !== version) add(name, 'package.json has another version than declared', next[2]);
    else if ((compareVersions(next[2]!, old[2]!) ?? 0) <= 0) {
      add(name, 'the range did not go up in package.json');
    }
  }
  return reasons;
}

/**
 * Condition 8: see lockFindings. `passed` are the declared names that no other
 * condition about the registry holds: only their releases are looked up.
 */
async function lockfileReasons(
  input: ScopeInput,
  declared: Dependency[],
  passed: Set<string>,
  lookup: Lookup,
): Promise<Reason[]> {
  const read = (file: TreeFile | null): Lockfile | null =>
    file?.mode === REGULAR ? readLockfile(file.text) : null;
  const [before, after] = [read(input.base.lockfile), read(input.head.lockfile)];
  if (!before || !after) {
    const text = 'cannot be read, or is not a regular file';
    return [{ condition: 8, about: 'pnpm-lock.yaml', text }];
  }
  const { findings, releases } = lockFindings(before, after, declared);
  for (const { owner, name, version, integrity } of releases) {
    if (!passed.has(owner)) continue;
    if (integrity === undefined || integrity !== (await registryIntegrity(name, version, lookup))) {
      const text = "integrity in pnpm-lock.yaml is not the registry's";
      findings.push({ about: `${name}@${version}`, text });
    }
  }
  return findings.map((finding) => ({ condition: 8, ...finding }));
}

/** Conditions 2 to 4: what the commit message alone says about a dependency. */
function declaredReasons({ name, type, updateType }: Dependency): Reason[] {
  const reasons: Reason[] = [];
  const add = (condition: Reason['condition'], text: string, value?: string): void => {
    reasons.push({ condition, about: name, text, ...(value === undefined ? {} : { value }) });
  };
  if (type !== 'direct:development') {
    add(2, 'dependency-type is not direct:development', type ?? 'missing');
  }
  if (updateType !== 'version-update:semver-patch') {
    add(3, 'update-type is not version-update:semver-patch', updateType ?? 'missing');
  }
  if (!ALLOWED.has(name)) add(4, HELD.get(name) ?? 'not on the allow list');
  return reasons;
}

export async function classify(input: ScopeInput, lookup: Lookup): Promise<ScopeResult> {
  const reasons: Reason[] = [];
  const declared: Dependency[] = [];

  if (input.commits.length === 0) {
    reasons.push({ condition: 1, about: 'range', text: 'no commit' });
  }
  for (const commit of input.commits) {
    const hold = (text: string, value?: string): void => {
      reasons.push({
        condition: 1,
        about: commit.sha.slice(0, 7),
        text,
        ...(value === undefined ? {} : { value }),
      });
    };
    if (commit.parents > 1) hold('a merge commit');
    else if (commit.author !== BOT) hold('not a Dependabot commit, author', commit.author);
    else {
      const parsed = parseCommitBody(commit.body);
      if (parsed.ok) declared.push(...parsed.dependencies);
      else hold(parsed.reason);
    }
  }

  // One request per package, whoever asks.
  const requests = new Map<string, Promise<unknown>>();
  const registry: Lookup = {
    now: lookup.now,
    fetchJson: (url) => {
      const request = requests.get(url) ?? lookup.fetchJson(url);
      requests.set(url, request);
      return request;
    },
  };
  const passed = new Set<string>();
  const dependencies: DependencyReport[] = [];
  for (const dependency of declared) {
    const failed = declaredReasons(dependency);
    reasons.push(...failed);
    let age: DependencyReport['age'] = 'not checked';
    if (failed.length === 0) {
      const { days, why } = await published(dependency, registry);
      if (why.length === 0) passed.add(dependency.name);
      age = days ?? 'unknown';
      reasons.push(
        ...why.map((text): Reason => ({ condition: 6, about: dependency.name, text })),
      );
    }
    const ageDays = typeof age === 'number' ? Math.floor(age) : null;
    dependencies.push({ ...dependency, age, ageDays });
  }

  for (const path of input.files.filter((f) => !ROOT_FILES.includes(f))) {
    const text = 'changed, but only the root package.json and pnpm-lock.yaml may be';
    reasons.push({ condition: 5, about: path, text });
  }
  reasons.push(
    ...manifestReasons(input, declared),
    ...(await lockfileReasons(input, declared, passed, registry)),
  );
  for (const path of ROOT_FILES.filter((f) => !input.files.includes(f))) {
    reasons.push({ condition: 9, about: path, text: 'did not change' });
  }

  reasons.sort((a, b) => a.condition - b.condition);
  return { verdict: reasons.length === 0 ? 'eligible' : 'held', dependencies, reasons };
}

/** First non-empty line, without control characters, at a bounded length. */
function oneLine(text: string): string {
  const line = text.split(/[\r\n]+/).find((l) => l.trim() !== '') ?? '';
  const clean = line.replace(/\p{Cc}\[[0-9;]*m/gu, '').replace(/\p{Cc}/gu, ' ').trim();
  return clean.length > MAX_TEXT_LENGTH ? `${clean.slice(0, MAX_TEXT_LENGTH - 1)}…` : clean;
}

// Names, versions, authors and paths come from the pull request, so they are
// quoted (`q`) before they reach a terminal or a Markdown page.
type Quote = (text: string) => string;
const codeSpan: Quote = (text) => `\`${oneLine(text).replaceAll('`', "'")}\``;

export const renderText = (result: ScopeResult): string =>
  render(result, { q: oneLine, title: '', heading: '' });

export const renderMarkdown = (result: ScopeResult): string =>
  render(result, { q: codeSpan, title: '## ', heading: '### ' });

function render(
  result: ScopeResult,
  style: { q: Quote; title: string; heading: string },
): string {
  const { q } = style;
  const lines = [`${style.title}Dependabot scope: ${result.verdict}`];
  const section = (title: string, items: string[]): void => {
    if (items.length === 0) return;
    lines.push('', `${style.heading}${title}`, '', ...items.map((i) => `- ${i}`));
  };
  const optional = (value: string | undefined): string =>
    value === undefined ? 'missing' : q(value);

  section(
    'Dependencies',
    result.dependencies.map((d) => {
      const age = d.ageDays === null ? `age ${String(d.age)}` : `${d.ageDays} days old`;
      return `${q(d.name)} ${optional(d.version)}, ${optional(d.type)}, ${optional(d.updateType)}, ${age}`;
    }),
  );
  section(
    'Reasons',
    result.reasons.map((r) => {
      const value = r.value === undefined ? '' : `: ${q(r.value)}`;
      return `${q(r.about)}: ${r.text}${value}`;
    }),
  );
  return `${lines.join('\n')}\n`;
}
