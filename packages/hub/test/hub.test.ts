import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildHub, DEFAULT_BASE_URL, GuardError, type HubIndex } from '../src/index.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const main = join(root, 'packages/hub/src/main.ts');
const temps: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function files(dir: string): string[] {
  return readdirSync(dir).sort().flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

function build(out: string, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [main, '--out', out], { encoding: 'utf8', env: { ...process.env, HUB_BASE_URL: '', ...env } });
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
}

/** A copy of just the inputs the Hub reads, to plant things in. */
function inputs(): string {
  const d = temp('equipe-hub-inputs-');
  for (const p of ['LICENSE', 'library', 'packages/registry/package.json', 'packages/registry/registry', 'packages/registry/items', 'packages/registry/LICENSES']) {
    cpSync(join(root, p), join(d, p), { recursive: true, filter: (src) => !src.includes('node_modules') });
  }
  return d;
}

function problems(dir: string): string[] {
  try {
    buildHub({ root: dir });
  } catch (e) {
    if (e instanceof GuardError) return e.problems;
    throw e;
  }
  return [];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests poke at arbitrary JSON
const editJson = (path: string, edit: (j: Record<string, any>) => void) => {
  const j = JSON.parse(readFileSync(path, 'utf8'));
  edit(j);
  writeFileSync(path, JSON.stringify(j, null, 2) + '\n');
};
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
// Built at run time so this file never holds anything a secret scanner would flag.
const fakeAws = ['AKIA', 'Q7ZX3K9WT2MNBV5L'].join('');
const fakeGitHub = ['ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('');

describe('hub:build (TP-1)', () => {
  it('writes byte-identical output twice, and every index sha256 matches its file', () => {
    const a = temp('equipe-hub-a-');
    const b = temp('equipe-hub-b-');
    build(a);
    build(b);
    const list = (d: string) => files(d).map((f) => relative(d, f));
    expect(list(a)).toEqual(list(b));
    for (const f of list(a)) expect(readFileSync(join(a, f)).equals(readFileSync(join(b, f))), f).toBe(true);

    const index = JSON.parse(readFileSync(join(a, 'index.json'), 'utf8')) as HubIndex;
    expect(index.version).toBe(1);
    for (const e of index.items) {
      expect(Object.keys(e)).toEqual(['name', 'kind', 'version', 'sha256', 'license', 'url']);
      expect(e.url.startsWith(`${DEFAULT_BASE_URL}/`), e.url).toBe(true);
      const file = join(a, e.url.slice(DEFAULT_BASE_URL.length + 1));
      expect(createHash('sha256').update(readFileSync(file)).digest('hex'), e.url).toBe(e.sha256);
    }
    const count = (k: string) => index.items.filter((i) => i.kind === k).length;
    expect(count('theme')).toBe(30);
    expect(count('tokens')).toBe(30);
    expect(count('component')).toBe(66);
    for (const slug of readdirSync(join(a, 'styles'))) {
      expect(readdirSync(join(a, 'styles', slug)).sort()).toEqual(['LICENSE', 'NOTICE', 'tokens.json']);
    }
    expect(list(a).some((f) => /(^|\/)ext-/.test(f))).toBe(false);
  }, 120_000);

  it('takes its base URL from HUB_BASE_URL', () => {
    const out = temp('equipe-hub-url-');
    build(out, { HUB_BASE_URL: 'http://127.0.0.1:4000/hub/' });
    const index = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8')) as HubIndex;
    expect(index.items[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:4000\/hub\/r\/[a-z0-9-]+\.json$/);
  }, 60_000);

  it('makes a shadcn theme from each original with its light, dark and font variables', () => {
    const { files: out } = buildHub({ root });
    const theme = JSON.parse(out.get('r/hush.json')!);
    expect(theme.type).toBe('registry:theme');
    expect(Object.keys(theme.cssVars.light)).toContain('primary');
    expect(Object.keys(theme.cssVars.dark)).toContain('primary');
    expect(theme.cssVars.theme['font-sans']).toMatch(/sans-serif$/);
    expect(theme.meta.fonts).toMatchObject({ license: 'OFL-1.1', included: false });
  });
});

describe('hub guards (TP-2)', () => {
  it('pass on the inputs as they are', () => {
    expect(problems(inputs())).toEqual([]);
  });

  it('fail on a planted ext-* style folder', () => {
    const d = inputs();
    mkdirSync(join(d, 'library/originals/ext-01'));
    cpSync(join(d, 'library/originals/hush/tokens.json'), join(d, 'library/originals/ext-01/tokens.json'));
    expect(problems(d).join('\n')).toMatch(/ext-01.*extracted \(ext-\*\)/);
  });

  it('fail on an ext-* style given tokens in styles.json', () => {
    const d = inputs();
    editJson(join(d, 'library/styles.json'), (list) => {
      const ext = (list as unknown as { id: string; tokens: string | null }[]).find((s) => s.id.startsWith('ext-'))!;
      ext.tokens = 'originals/hush/tokens.json';
    });
    expect(problems(d).join('\n')).toMatch(/ext-\d\d: (only original styles publish|extracted)/);
  });

  it('fail on a planted PNG under refs/ and on PNG bytes under a screenshots folder', () => {
    const d = inputs();
    mkdirSync(join(d, 'packages/registry/items/button/refs'));
    writeFileSync(join(d, 'packages/registry/items/button/refs/shot.png'), PNG);
    mkdirSync(join(d, 'library/originals/hush/screenshots'));
    writeFileSync(join(d, 'library/originals/hush/screenshots/home.dat'), PNG);
    const found = problems(d).join('\n');
    expect(found).toContain('packages/registry/items/button/refs/shot.png: raster image');
    expect(found).toContain('library/originals/hush/screenshots/home.dat: raster image');
  });

  it('fail on a planted fake key in an item and in a style', () => {
    const d = inputs();
    editJson(join(d, 'packages/registry/registry/button.json'), (j) => { j.description = `key ${fakeAws}`; });
    editJson(join(d, 'library/originals/hush/tokens.json'), (j) => { j.$description = `token ${fakeGitHub}`; });
    const found = problems(d).join('\n');
    expect(found).toMatch(/registry\/button\.json: looks like a AWS access key/);
    expect(found).toMatch(/r\/button\.json: looks like a AWS access key/);
    expect(found).toMatch(/originals\/hush\/tokens\.json: looks like a GitHub token/);
  });

  it('fail on an item or a style without a license, or with one not on the open list', () => {
    const d = inputs();
    editJson(join(d, 'packages/registry/registry/button.json'), (j) => { delete j.meta.provenance.license; });
    editJson(join(d, 'library/originals/hush/tokens.json'), (j) => { delete j.$extensions['equipe.library'].license; });
    editJson(join(d, 'library/originals/gilt/tokens.json'), (j) => { j.$extensions['equipe.library'].fontLicense = 'Proprietary'; });
    const found = problems(d).join('\n');
    expect(found).toContain('packages/registry/registry/button.json: no license');
    expect(found).toContain('library/originals/hush/tokens.json (license): no license');
    expect(found).toMatch(/gilt\/tokens\.json \(fontLicense\): license "Proprietary" is not on the open-license list/);
  });

  it('make `npm run hub:build` exit non-zero and remove any earlier output', () => {
    const d = inputs();
    writeFileSync(join(d, 'library/originals/hush/notes.txt'), `aws ${fakeAws}`);
    const out = join(d, 'out');
    mkdirSync(join(out, 'r'), { recursive: true });
    writeFileSync(join(out, 'r/stale.json'), '{}');
    const r = spawnSync(process.execPath, [main, '--root', d, '--out', out], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/hub guard failed/);
    expect(() => statSync(out)).toThrow();
  });
});
