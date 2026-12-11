import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Same launcher as tests/cli.test.ts: node + the tsx ESM hook by file:// URL,
// so it also works on Windows where .bin/tsx is a .cmd wrapper.
const NODE = process.execPath;
const TSX_ESM = pathToFileURL(
  join(import.meta.dirname, '../node_modules/tsx/dist/esm/index.mjs'),
).href;
const CLI = join(import.meta.dirname, '../src/cli.ts');

function runCli(cwd: string, args: string[]) {
  const r = spawnSync(NODE, [`--import=${TSX_ESM}`, CLI, ...args], {
    cwd,
    encoding: 'utf8',
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('CLI: a directory named like a discovered config file (#237)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'madr-lint-cli-config-dir-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.for(['madr-lint.config.ts', '.madrlintrc.json'])(
    'exits 2 with a one-line directory message for %s',
    (name) => {
      mkdirSync(join(dir, name));
      const r = runCli(dir, []);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
      const lines = r.stderr.trimEnd().split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`"${name}"`);
      expect(lines[0]).toContain('Config path is a directory, not a file:');
      expect(lines[0]).toContain(name);
      expect(r.stderr).not.toContain('Require stack');
    },
  );
});
