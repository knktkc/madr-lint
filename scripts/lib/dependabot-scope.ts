// Pure logic of the Dependabot scope check: is a pull request inside the standing
// auto-merge scope of .claude/skills/dependabot-sweep/SKILL.md? The condition
// numbers below are this file's own. It classifies only. No I/O:
// scripts/dependabot-scope.ts collects the data and supplies the fetch.

export interface RangeCommit {
  sha: string;
  /** Author name. Anyone can forge it: the caller must not rely on it alone. */
  author: string;
  parents: number;
  /** The whole commit message. */
  body: string;
}

export interface ScopeInput {
  /** `merge-base..head`, oldest first. */
  commits: RangeCommit[];
  /** Paths that differ between the merge base and head. */
  files: string[];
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
  condition: 1 | 2 | 3 | 4 | 5 | 6;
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
const ROOT_FILES = new Set(['package.json', 'pnpm-lock.yaml']);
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

/** Days since `version` was published, or null when the registry does not say. */
async function ageInDays(name: string, version: string, lookup: Lookup): Promise<number | null> {
  let packument: unknown;
  try {
    packument = await lookup.fetchJson(registryUrl(name));
  } catch {
    return null;
  }
  if (!isRecord(packument) || !isRecord(packument.time)) return null;
  const time = Object.hasOwn(packument.time, version) ? packument.time[version] : undefined;
  if (typeof time !== 'string') return null;
  const published = Date.parse(time);
  return Number.isNaN(published) ? null : (lookup.now.getTime() - published) / DAY_MS;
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

  const dependencies: DependencyReport[] = [];
  for (const dependency of declared) {
    const failed = declaredReasons(dependency);
    reasons.push(...failed);
    let age: DependencyReport['age'] = 'not checked';
    if (failed.length === 0) {
      const { name, version } = dependency;
      const days = version === undefined ? null : await ageInDays(name, version, lookup);
      age = days ?? 'unknown';
      if (days === null) {
        reasons.push({ condition: 6, about: name, text: 'publish age unknown' });
      } else if (days < MIN_AGE_DAYS) {
        const text = `published less than ${MIN_AGE_DAYS} days ago`;
        reasons.push({ condition: 6, about: name, text });
      }
    }
    const ageDays = typeof age === 'number' ? Math.floor(age) : null;
    dependencies.push({ ...dependency, age, ageDays });
  }

  for (const path of input.files.filter((f) => !ROOT_FILES.has(f))) {
    const text = 'changed, but only the root package.json and pnpm-lock.yaml may be';
    reasons.push({ condition: 5, about: path, text });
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
