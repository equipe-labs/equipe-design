// The static equipe Hub (stage 1): open registry items and original styles as plain files.
// Same inputs give the same bytes — no clock, no machine paths, sorted everywhere.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { resolveFiles, shadcnVars, toDtcg } from '@equipe-design/emit';
import { loadSource } from '@equipe-design/remix';
import { registryItemSchema } from 'shadcn/schema';
import { checkLicense, checkOutput, checkSourceTrees, GuardError } from './guards.ts';

export const DEFAULT_BASE_URL = 'https://design.equipe.im';
export const INDEX_VERSION = 1;

/** Trees the build reads; the source guard scans every file in them. */
export const SOURCE_TREES = ['library', 'packages/registry/items', 'packages/registry/registry', 'packages/registry/LICENSES'];

export type Kind = 'component' | 'block' | 'bundle' | 'theme' | 'tokens';

export interface IndexEntry {
  name: string;
  kind: Kind;
  version: string;
  sha256: string;
  license: string;
  url: string;
}

export interface HubIndex {
  version: number;
  items: IndexEntry[];
}

export interface BuildOptions {
  /** Repository root: holds library/ and packages/registry/. */
  root: string;
  baseUrl?: string;
}

type Json = Record<string, unknown>;

const readJson = (p: string): Json => JSON.parse(readFileSync(p, 'utf8')) as Json;
const pretty = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
const sha256 = (c: string | Uint8Array) => createHash('sha256').update(c).digest('hex');
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function normalizeBaseUrl(raw: string | undefined): string {
  const url = (raw ?? '').trim() || DEFAULT_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`HUB_BASE_URL is not a URL: ${url}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`HUB_BASE_URL must be http(s): ${url}`);
  return url.replace(/\/+$/, '');
}

interface Style {
  id: string;
  slug: string;
  name: string;
  origin: string;
  description: string;
  tokens: string | null;
}

interface Built {
  files: Map<string, string>;
  index: HubIndex;
}

function kindOf(item: Json): Kind {
  const meta = item.meta as Json | undefined;
  if (Array.isArray(meta?.components)) return 'bundle';
  if (item.type === 'registry:block') return 'block';
  if (item.type === 'registry:theme' || item.type === 'registry:style') return 'theme';
  return 'component';
}

/** Registry items as `packages/registry` generated them (flattened, URL-installable). */
function registryItems(root: string, problems: string[]): { name: string; text: string; kind: Kind; license: string; licenseFile: string }[] {
  const pkg = join(root, 'packages/registry');
  const version = String(readJson(join(pkg, 'package.json')).version ?? '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push('packages/registry/package.json: no semver version');
  const out = [];
  const dir = join(pkg, 'registry');
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'registry.json').sort(byName)) {
    const text = readFileSync(join(dir, file), 'utf8');
    const item = JSON.parse(text) as Json;
    const name = String(item.name ?? '');
    const where = `packages/registry/registry/${file}`;
    if (`${name}.json` !== file) problems.push(`${where}: item name "${name}" does not match the file`);
    const parsed = registryItemSchema.safeParse(item);
    if (!parsed.success) problems.push(`${where}: not a shadcn registry item: ${parsed.error.message}`);
    const license = ((item.meta as Json | undefined)?.provenance as Json | undefined)?.license as Json | undefined;
    const spdx = license?.spdx;
    const licenseFile = typeof license?.file === 'string' ? license.file : '';
    problems.push(...checkLicense(where, spdx));
    if (!licenseFile || !existsSync(resolve(pkg, licenseFile))) problems.push(`${where}: license file missing (${licenseFile || 'none'})`);
    out.push({ name, text, kind: kindOf(item), license: String(spdx ?? ''), licenseFile });
  }
  return out;
}

/** Original styles from library/: the listed originals, and any folder under originals/ (so a stray one is caught). */
function originalStyles(root: string, problems: string[]): Style[] {
  const lib = join(root, 'library');
  const listed = (JSON.parse(readFileSync(join(lib, 'styles.json'), 'utf8')) as Style[]).filter((s) => s.origin === 'original' || s.tokens);
  const folders = readdirSync(join(lib, 'originals'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  for (const f of folders) if (!listed.some((s) => s.tokens === `originals/${f}/tokens.json`)) problems.push(`library/originals/${f}: not listed as an original in styles.json`);
  for (const s of listed) {
    if (s.origin !== 'original') problems.push(`library/styles.json ${s.id}: only original styles publish (origin "${s.origin}")`);
    if (s.id.startsWith('ext-') || s.slug.startsWith('ext-')) problems.push(`library/styles.json ${s.id}: extracted (ext-*) styles never publish`);
  }
  for (const f of folders) if (f.startsWith('ext-')) problems.push(`library/originals/${f}: extracted (ext-*) styles never publish`);
  return listed.sort((a, b) => byName(a.slug, b.slug));
}

/** One shadcn `registry:theme` item: the same variables `emit shadcn` writes, plus the font stacks. */
function themeItem(style: Style, tokens: Json, meta: { version: string; license: string; fontLicense: string }): Json {
  const source = loadSource(tokens);
  const vars = shadcnVars(resolveFiles(toDtcg(source.model)));
  const family = (path: string): string[] | undefined => {
    const node = path.split('.').reduce<unknown>((n, k) => (n && typeof n === 'object' ? (n as Json)[k] : undefined), tokens) as Json | undefined;
    return Array.isArray(node?.$value) ? (node.$value as string[]) : undefined;
  };
  const stack = (fams: string[]) => fams.map((f) => (/^[a-z-]+$/.test(f) ? f : `"${f}"`)).join(', ');
  const body = family('typography.family.body');
  const display = family('typography.family.display');
  const theme: Record<string, string> = {};
  if (body) theme['font-sans'] = stack(body);
  if (display) theme['font-heading'] = stack(display);
  const fonts = [...new Set([...(display ?? []), ...(body ?? [])])].filter((f) => !/^[a-z-]+$/.test(f));
  return {
    $schema: 'https://ui.shadcn.com/schema/registry-item.json',
    name: style.slug,
    type: 'registry:theme',
    title: style.name,
    description: style.description,
    cssVars: { theme, light: Object.fromEntries(vars.light), dark: Object.fromEntries(vars.dark ?? []) },
    meta: {
      hub: { kind: 'theme', version: meta.version, license: meta.license },
      fonts: { families: fonts, license: meta.fontLicense, included: false },
    },
  };
}

function notice(style: Style, fonts: string[], fontLicense: string): string {
  return [
    `${style.name} — an original style from equipe-design.`,
    'Source: https://github.com/equipe-labs/equipe-design (library/originals/' + style.slug + ')',
    '',
    'The tokens and the shadcn theme are licensed under the Apache License 2.0 (see LICENSE).',
    'They were made for equipe-design; they are not taken from any product or brand.',
    '',
    `Fonts named by this style (${fonts.join(', ')}) are under the SIL Open Font License ${fontLicense.replace(/^OFL-/, '')}.`,
    'No font files are included; get them from Google Fonts or the font\'s own project, which carry the license.',
    '',
  ].join('\n');
}

/** Builds the Hub in memory and runs the guards. Throws GuardError listing every problem. */
export function buildHub(opts: BuildOptions): Built {
  const root = resolve(opts.root);
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const problems = checkSourceTrees(root, SOURCE_TREES);
  const files = new Map<string, string>();
  const entries: IndexEntry[] = [];
  const add = (path: string, text: string, entry?: Omit<IndexEntry, 'sha256' | 'url'>) => {
    if (files.has(path)) problems.push(`${path}: written twice (a style and an item share a name)`);
    files.set(path, text);
    if (entry) entries.push({ name: entry.name, kind: entry.kind, version: entry.version, sha256: sha256(text), license: entry.license, url: `${baseUrl}/${path}` });
  };

  const registryVersion = String(readJson(join(root, 'packages/registry/package.json')).version ?? '');
  const licenseFiles = new Set<string>();
  for (const item of registryItems(root, problems)) {
    add(`r/${item.name}.json`, item.text, { name: item.name, kind: item.kind, version: registryVersion, license: item.license });
    if (item.licenseFile) licenseFiles.add(item.licenseFile);
  }
  for (const rel of [...licenseFiles].sort(byName)) {
    const path = resolve(root, 'packages/registry', rel);
    if (existsSync(path)) add(`licenses/${rel.split('/').pop()}`, readFileSync(path, 'utf8'));
  }

  const apache = readFileSync(join(root, 'LICENSE'), 'utf8');
  for (const style of originalStyles(root, problems)) {
    const where = `library/${style.tokens}`;
    const tokensPath = join(root, 'library', style.tokens ?? '');
    if (!style.tokens || !existsSync(tokensPath)) {
      problems.push(`${where}: tokens missing`);
      continue;
    }
    const text = readFileSync(tokensPath, 'utf8');
    const tokens = JSON.parse(text) as Json;
    const ext = ((tokens.$extensions as Json | undefined)?.['equipe.library'] ?? {}) as Json;
    if (ext.origin !== 'original') problems.push(`${where}: $extensions["equipe.library"].origin is not "original"`);
    const before = problems.length;
    problems.push(...checkLicense(`${where} (license)`, ext.license), ...checkLicense(`${where} (fontLicense)`, ext.fontLicense));
    if (typeof ext.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(ext.version)) problems.push(`${where}: no semver "version" in $extensions["equipe.library"]`);
    if (problems.length > before) continue;
    if (ext.license !== 'Apache-2.0') problems.push(`${where}: only Apache-2.0 originals have a LICENSE text to ship; add one for ${String(ext.license)}`);
    const meta = { version: String(ext.version), license: String(ext.license), fontLicense: String(ext.fontLicense) };
    let theme: Json;
    try {
      theme = themeItem(style, tokens, meta);
    } catch (e) {
      problems.push(`${where}: cannot make a shadcn theme: ${(e as Error).message}`);
      continue;
    }
    const parsed = registryItemSchema.safeParse(theme);
    if (!parsed.success) problems.push(`${where}: theme is not a shadcn registry item: ${parsed.error.message}`);
    add(`r/${style.slug}.json`, pretty(theme), { name: style.slug, kind: 'theme', version: meta.version, license: meta.license });
    add(`styles/${style.slug}/tokens.json`, text, { name: style.slug, kind: 'tokens', version: meta.version, license: meta.license });
    add(`styles/${style.slug}/LICENSE`, apache);
    add(`styles/${style.slug}/NOTICE`, notice(style, ((theme.meta as Json).fonts as Json).families as string[], meta.fontLicense));
  }

  const kindOrder: Kind[] = ['component', 'block', 'bundle', 'theme', 'tokens'];
  entries.sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || byName(a.name, b.name));
  const index: HubIndex = { version: INDEX_VERSION, items: entries };
  files.set('index.json', pretty(index));

  problems.push(...checkOutput(files));
  if (problems.length) throw new GuardError(problems);
  return { files: new Map([...files].sort(([a], [b]) => byName(a, b))), index };
}

/** Replaces outDir with the built files. */
export function writeHub(outDir: string, files: Map<string, string>): void {
  rmSync(outDir, { recursive: true, force: true });
  for (const [name, text] of files) {
    const p = join(outDir, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
}
