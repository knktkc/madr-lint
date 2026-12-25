// What a `pnpm-lock.yaml` (lockfileVersion 9.0) may change in a patch bump,
// read by line scanning. No I/O: the caller compares `releases` with the registry.
//
// This is a consistency check against Dependabot faults (a message that declares
// another version than the diff, #210) and transitive movement (#243 moved
// `magic-string`). It is NOT a security boundary: a line scanner cannot be made
// to agree with pnpm's YAML parser on every input. Whether the commits are
// Dependabot's is a separate check that comes first: every commit has
// `verification.verified == true` and API `author.login == "dependabot[bot]"`.
//
// Known limits, each fail-closed or bounded:
// - the bumped package's own snapshot dependencies are not compared with its
//   registry manifest (bounded: they can only name packages already locked)
// - an importer whose specifier and version disagree, or an odd key suffix, is
//   left to pnpm, which refuses to install it

export interface Bumped {
  name: string;
  version: string | undefined;
  updateType: string | undefined;
}

export interface LockFinding {
  about: string;
  text: string;
  value?: string;
}

interface Entry {
  key: string;
  /** The key without its peer suffix, and its two halves. */
  id: string;
  name: string;
  version: string;
  lines: string[];
}

interface Importer {
  specifier: string;
  version: string;
}

export interface Lockfile {
  /** Every top-level section but the three below, as text. */
  other: Map<string, string>;
  /** `dependencies`, `devDependencies`, … of the root importer. */
  groups: Map<string, Map<string, Importer>>;
  packages: Entry[];
  snapshots: Entry[];
}

const PARSED = new Set(['importers', 'packages', 'snapshots']);

// Names, versions and ranges, in the forms the real lockfile contains.
const NAME = String.raw`(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*`;
const VERSION = String.raw`\d+\.\d+\.\d+`;
/** A name as a YAML key or item: plain, or in single quotes. */
const YAML_NAME = `(?:'${NAME}'|${NAME})`;
const RANGE = String.raw`(?:'[0-9A-Za-z.<>=^~|* -]+'|[\^~0-9][0-9A-Za-z.<>=^~| -]*)`;
const IS_NAME = new RegExp(`^${NAME}$`);
const IS_RANGE = new RegExp(`^${RANGE}$`);
const ID_START = new RegExp(`^${NAME}@${VERSION}`);
const VERSION_START = new RegExp(`^${VERSION}`);

/** The rest of `text` after the peer suffix `(name@x.y.z(…))…`. */
function afterPeers(text: string): string {
  let rest = text;
  while (rest.startsWith('(')) {
    const id = ID_START.exec(rest.slice(1));
    if (!id) return rest;
    const inner = afterPeers(rest.slice(1 + id[0].length));
    if (!inner.startsWith(')')) return rest;
    rest = inner.slice(1);
  }
  return rest;
}

/** `x.y.z`, with or without a peer suffix. */
function isVersion(text: string): boolean {
  const version = VERSION_START.exec(text);
  return version !== null && afterPeers(text.slice(version[0].length)) === '';
}

// Every line that a new or changed entry may have. Nothing else, so no flow
// collection or quoted string beyond what a shape spells out.
const ENGINE = `(?:iojs|node|npm|pnpm|yarn): ${RANGE}`;
const ITEMS = String.raw`\[[a-z0-9]+(?:, [a-z0-9]+)*\]`;
const RESOLUTION = /^ {4}resolution: \{integrity: (sha512-[A-Za-z0-9+/]+={0,2})\}$/;

interface Shape {
  line: RegExp;
  /** The shapes of the lines under this one. */
  children?: Shape[];
}

const PACKAGE_SHAPES: Shape[] = [
  { line: RESOLUTION },
  { line: new RegExp(`^ {4}engines: \\{${ENGINE}(?:, ${ENGINE})*\\}$`) },
  { line: /^ {4}hasBin: true$/ },
  { line: new RegExp(`^ {4}(?:cpu|os|libc): ${ITEMS}$`) },
  {
    line: /^ {4}peerDependencies:$/,
    children: [{ line: new RegExp(`^ {6}${YAML_NAME}: ${RANGE}$`) }],
  },
  {
    line: /^ {4}peerDependenciesMeta:$/,
    children: [
      {
        line: new RegExp(`^ {6}${YAML_NAME}:$`),
        children: [{ line: /^ {8}optional: true$/ }],
      },
    ],
  },
];

/** `name: x.y.z`, with the name and the version in groups. */
const DEPENDENCY = new RegExp(`^ {6}(?:'(${NAME})'|(${NAME})): (${VERSION}.*)$`);
const SNAPSHOT_SHAPES: Shape[] = [
  { line: /^ {4}(?:dependencies|optionalDependencies):$/, children: [{ line: DEPENDENCY }] },
  {
    line: /^ {4}transitivePeerDependencies:$/,
    children: [{ line: new RegExp(`^ {6}- ${YAML_NAME}$`) }],
  },
  { line: /^ {4}optional: true$/ },
];

/** The first line that no shape allows where it stands. */
function unknownLine(lines: string[], shapes: Shape[]): string | undefined {
  const open: Shape[][] = [shapes];
  for (const line of lines) {
    let depth = open.length - 1;
    let shape: Shape | undefined;
    for (; depth >= 0 && !shape; depth--) shape = open[depth]!.find((s) => s.line.test(line));
    const value = shape?.line === DEPENDENCY ? DEPENDENCY.exec(line)![3]! : undefined;
    if (!shape || (value !== undefined && !isVersion(value))) return line;
    open.length = depth + 2;
    if (shape.children) open.push(shape.children);
  }
  return undefined;
}

/** A plain or single-quoted key at the start of a YAML mapping line. */
const KEY = String.raw`(?:'([^']+)'|([^\s'"?&*!|>{}[\]#%@\x60-][^\s'"]*))`;
const ENTRY_KEY = new RegExp(`^  ${KEY}:( \\{\\})?$`);
const GROUP_KEY = /^ {4}(dependencies|devDependencies|optionalDependencies):$/;
const NAME_KEY = new RegExp(`^ {6}${KEY}:$`);
const FIELD = /^ {8}(specifier|version): (\S.*)$/;
const FAMILIES = new Map([
  ['vitest', '@vitest/'],
  ['oxlint', '@oxlint/'],
]);
const MAX_PACKAGES = 10;

export const withoutPeers = (text: string): string => text.split('(', 1)[0]!;

/** `peers`: whether keys may carry a peer suffix, as under `snapshots:`. */
function readEntries(lines: string[], peers: boolean): Entry[] | null {
  const entries: Entry[] = [];
  const keys = new Set<string>();
  for (const line of lines) {
    if (line === '') continue;
    if (line.startsWith('    ') && entries.length > 0) {
      entries.at(-1)!.lines.push(line);
      continue;
    }
    const match = ENTRY_KEY.exec(line);
    const key = match?.[1] ?? match?.[2];
    if (key === undefined || keys.has(key)) return null;
    keys.add(key);
    const id = withoutPeers(key);
    const at = id.lastIndexOf('@');
    if (at <= 0) return null;
    const [name, version] = [id.slice(0, at), id.slice(at + 1)];
    if (!IS_NAME.test(name) || !isVersion(key.slice(at + 1))) return null;
    if (!peers && key !== id) return null;
    entries.push({ key, id, name, version, lines: [] });
  }
  return entries;
}

function readImporter(lines: string[]): Lockfile['groups'] | null {
  const [first, ...rest] = lines.filter((l) => l !== '');
  if (first !== '  .:') return null;
  const groups: Lockfile['groups'] = new Map();
  let group: Map<string, Importer> | undefined;
  let fields: Map<string, string> | undefined;
  const names: [Map<string, Importer>, string, Map<string, string>][] = [];
  for (const line of rest) {
    const groupName = GROUP_KEY.exec(line)?.[1];
    const nameMatch = NAME_KEY.exec(line);
    const field = FIELD.exec(line);
    if (groupName !== undefined && !groups.has(groupName)) {
      group = new Map();
      fields = undefined;
      groups.set(groupName, group);
    } else if (nameMatch && group) {
      const name = nameMatch[1] ?? nameMatch[2]!;
      if (!IS_NAME.test(name) || names.some(([g, n]) => g === group && n === name)) return null;
      fields = new Map();
      names.push([group, name, fields]);
    } else if (field && fields && !fields.has(field[1]!)) {
      fields.set(field[1]!, field[2]!);
    } else {
      return null;
    }
  }
  for (const [owner, name, found] of names) {
    const specifier = found.get('specifier');
    const version = found.get('version');
    if (specifier === undefined || version === undefined) return null;
    if (!IS_RANGE.test(specifier) || !isVersion(version)) return null;
    owner.set(name, { specifier, version });
  }
  return groups;
}

/** null when the text is not a lockfile in the form pnpm writes. */
export function readLockfile(text: string): Lockfile | null {
  // YAML breaks lines at more than "\n": refuse what would hide one.
  if (/(?!\n)[\p{Cc}\u2028\u2029\uFEFF]/u.test(text)) return null;
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith(' ')) {
      if (current) current.push(line);
      else if (line !== '') return null;
      continue;
    }
    const name = /^([A-Za-z]+):(?: .*)?$/.exec(line)?.[1];
    if (name === undefined || sections.has(name)) return null;
    if (PARSED.has(name) && line !== `${name}:`) return null;
    current = [line];
    sections.set(name, current);
  }
  if (!sections.has('lockfileVersion')) return null;
  const body = (name: string): string[] => sections.get(name)?.slice(1) ?? [];
  const groups = readImporter(body('importers'));
  const packages = readEntries(body('packages'), false);
  const snapshots = readEntries(body('snapshots'), true);
  if (!groups || !packages || !snapshots) return null;
  const other = new Map(
    [...sections]
      .filter(([name]) => !PARSED.has(name))
      .map(([name, lines]) => [name, lines.join('\n').trimEnd()]),
  );
  return { other, groups, packages, snapshots };
}

const PLAIN = /^(\d+)\.(\d+)\.(\d+)$/;

/** Negative, zero or positive; null unless both are `x.y.z`. */
export function compareVersions(a: string, b: string): number | null {
  const [left, right] = [PLAIN.exec(a), PLAIN.exec(b)];
  if (!left || !right) return null;
  for (let i = 1; i <= 3; i++) {
    const difference = Number(left[i]) - Number(right[i]);
    if (difference !== 0) return difference;
  }
  return 0;
}

const sameMinor = (a: string, b: string): boolean =>
  a.split('.').slice(0, 2).join('.') === b.split('.').slice(0, 2).join('.');

/** What is wrong with a declared dependency in the root importer. */
function importerFindings(base: Lockfile, head: Lockfile, bumped: Bumped): LockFinding[] {
  const { name, version, updateType } = bumped;
  const found = (text: string, value?: string): LockFinding[] => [
    { about: name, text, ...(value === undefined ? {} : { value }) },
  ];
  const before = base.groups.get('devDependencies')?.get(name);
  const after = head.groups.get('devDependencies')?.get(name);
  if (!before || !after) return found('not a devDependency in pnpm-lock.yaml');
  const [from, to] = [withoutPeers(before.version), withoutPeers(after.version)];
  if (to !== version) return found('pnpm-lock.yaml locks another version than declared', to);
  if (after.specifier.replace(/^[\^~]/, '') !== version) {
    return found('the specifier in pnpm-lock.yaml is not the declared version', after.specifier);
  }
  const step = compareVersions(to, from);
  if (step === null || step <= 0) return found('not locked at a lower version before', from);
  if (updateType === 'version-update:semver-patch' && !sameMinor(from, to)) {
    return found('more than a patch in pnpm-lock.yaml, from', from);
  }
  return [];
}

/** Root importer entries of everything that is not declared: unchanged. */
function otherImporterFindings(base: Lockfile, head: Lockfile, declared: Set<string>): LockFinding[] {
  const flat = (lock: Lockfile): Map<string, string> =>
    new Map(
      [...lock.groups].flatMap(([group, entries]) =>
        [...entries].map(([name, { specifier, version }]): [string, string] => {
          const own = group === 'devDependencies' && declared.has(name);
          const state = own ? '' : `${specifier} ${withoutPeers(version)}`;
          return [`${group} ${name}`, state];
        }),
      ),
    );
  const [before, after] = [flat(base), flat(head)];
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((key) => before.get(key) !== after.get(key))
    .map((key) => ({
      about: key.slice(key.indexOf(' ') + 1),
      text: 'its entry of the root importer in pnpm-lock.yaml changed',
    }));
}

/** Names that are not allowed to move and whose entries are not the same. */
function changedNames(base: Entry[], head: Entry[], allowed: (name: string) => boolean,
  describe: (entry: Entry) => string): Set<string> {
  const states = (entries: Entry[]): Map<string, Set<string>> => {
    const byName = new Map<string, Set<string>>();
    for (const entry of entries) {
      if (allowed(entry.name)) continue;
      const found = byName.get(entry.name) ?? new Set<string>();
      byName.set(entry.name, found.add(describe(entry)));
    }
    return byName;
  };
  const [before, after] = [states(base), states(head)];
  const differs = (name: string): boolean => {
    const [a, b] = [before.get(name), after.get(name)];
    return a?.size !== b?.size || [...(a ?? [])].some((state) => !b!.has(state));
  };
  return new Set([...new Set([...before.keys(), ...after.keys()])].filter(differs));
}

/** A locked package whose integrity the caller has to compare with the registry. */
export interface Release {
  /** The declared dependency that lets it move. */
  owner: string;
  name: string;
  version: string;
  integrity: string | undefined;
}

export function lockFindings(
  base: Lockfile,
  head: Lockfile,
  declared: readonly Bumped[],
): { findings: LockFinding[]; releases: Release[] } {
  const names = new Set(declared.map((d) => d.name));
  const findings: LockFinding[] = [];

  if (base.other.get('lockfileVersion') !== "lockfileVersion: '9.0'") {
    findings.push({ about: 'pnpm-lock.yaml', text: "lockfileVersion is not '9.0'" });
  }
  for (const section of new Set([...base.other.keys(), ...head.other.keys()])) {
    if (base.other.get(section) !== head.other.get(section)) {
      findings.push({ about: section, text: 'section of pnpm-lock.yaml changed' });
    }
  }
  findings.push(...declared.flatMap((d) => importerFindings(base, head, d)));
  findings.push(...otherImporterFindings(base, head, names));

  // What may move: the declared names, and family members that base already has.
  const inBase = new Set([...base.packages, ...base.snapshots].map((e) => e.name));
  const owners = (name: string): Bumped[] =>
    declared.filter(
      (d) => d.name === name || (inBase.has(name) && name.startsWith(FAMILIES.get(d.name) ?? '\n')),
    );
  const targets = (name: string): (string | undefined)[] => owners(name).map((d) => d.version);
  const allowed = (name: string): boolean => owners(name).length > 0;

  // A snapshot of another package may follow an allowed one, and nothing else.
  const snapshot = ({ id, lines }: Entry): string =>
    [
      id,
      ...lines
        .filter((line) => {
          const dependency = DEPENDENCY.exec(line);
          const name = dependency?.[1] ?? dependency?.[2];
          return !(name !== undefined && allowed(name) && isVersion(dependency![3]!));
        })
        .map((line) => line.replace(/^( {6}[^:]+: [^\s(]+)\(.*\)$/, '$1')),
    ].join('\n');
  const moved = new Set([
    ...changedNames(base.packages, head.packages, allowed, (e) => [e.key, ...e.lines].join('\n')),
    ...changedNames(base.snapshots, head.snapshots, allowed, snapshot),
  ]);
  const listed = [...moved].sort();
  findings.push(
    ...listed
      .slice(0, MAX_PACKAGES)
      .map((about) => ({ about, text: 'another package changed in pnpm-lock.yaml' })),
  );
  if (listed.length > MAX_PACKAGES) {
    const text = `and ${listed.length - MAX_PACKAGES} more packages changed`;
    findings.push({ about: 'pnpm-lock.yaml', text });
  }

  // What the allowed names brought in: the declared version, from the registry.
  const known = new Set([...base.packages, ...base.snapshots].map((e) => e.id));
  const added = [...head.packages, ...head.snapshots].filter(
    (e) => allowed(e.name) && !known.has(e.id) && !targets(e.name).includes(e.version),
  );
  findings.push(
    ...[...new Set(added.map((e) => e.id))].map((about) => ({
      about,
      text: 'not at the declared version',
    })),
  );
  // Every new or changed entry, whoever it is: only the known lines.
  const whole = (e: Entry): string => [e.key, ...e.lines].join('\n');
  const changed = (before: Entry[], after: Entry[]): Entry[] => {
    const unchanged = new Set(before.map(whole));
    return after.filter((e) => !unchanged.has(whole(e)));
  };
  const check = (entries: Entry[], shapes: Shape[]): void => {
    for (const entry of entries) {
      const line = unknownLine(entry.lines, shapes);
      if (line !== undefined) {
        const text = 'its entry in pnpm-lock.yaml has an unknown line';
        findings.push({ about: entry.id, text, value: line });
      }
    }
  };
  const movedPackages = changed(base.packages, head.packages);
  check(movedPackages, PACKAGE_SHAPES);
  check(changed(base.snapshots, head.snapshots), SNAPSHOT_SHAPES);

  const integrities = (entry: Entry | undefined): string[] =>
    (entry?.lines ?? []).flatMap((l) => RESOLUTION.exec(l)?.[1] ?? []);
  for (const entry of movedPackages) {
    if (integrities(entry).length !== 1) {
      findings.push({ about: entry.id, text: 'not resolved by one registry integrity' });
    }
  }

  // The declared packages, moved or not, and the family members that moved.
  const releases = new Map<string, Release>();
  const release = (owner: string, name: string, version: string): void => {
    const entry = head.packages.find((e) => e.name === name && e.version === version);
    const [integrity] = integrities(entry);
    releases.set(`${name}@${version}`, { owner, name, version, integrity });
  };
  for (const { name, version } of declared) {
    if (version !== undefined) release(name, name, version);
  }
  for (const entry of movedPackages) {
    const [owner] = owners(entry.name);
    if (owner) release(owner.name, entry.name, entry.version);
  }
  return { findings, releases: [...releases.values()] };
}
