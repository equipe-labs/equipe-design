// What must never reach the public Hub. Each check returns problems as lines; the build fails on any.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Licenses a published item or style may carry. Anything else is "not a clear open license". */
export const OPEN_LICENSES = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'OFL-1.1', 'CC0-1.0']);

const RASTER_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|tiff?|heic|heif|ico)$/i;
/** A folder that holds references or screenshots of other products. */
const REFERENCE_DIR = /^(refs?|references?|screens?|screenshots?|shots|captures?|mobbin)$|screenshot|reference/i;

const SECRETS: [string, RegExp][] = [
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/],
  ['API secret key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ['Stripe key', /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['secret assignment', /["']?(?:api[_-]?key|api[_-]?secret|client[_-]?secret|secret[_-]?key|access[_-]?token|auth[_-]?token|password|passwd)["']?\s*[:=]\s*["'][^"'\s]{8,}["']/i],
];

/** Files under dir, sorted, as absolute paths. */
export function walk(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    if (n === 'node_modules') return [];
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const isRasterBytes = (b: Uint8Array) =>
  (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) || // PNG
  (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) || // JPEG
  (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) || // GIF
  (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45); // WebP

/** A path (posix or native) that puts a raster image under a reference/screenshot folder. */
export function isReferenceImagePath(path: string, bytes?: Uint8Array): boolean {
  const parts = path.split(/[\\/]/);
  if (!parts.slice(0, -1).some((p) => REFERENCE_DIR.test(p))) return false;
  return RASTER_EXT.test(path) || (!!bytes && isRasterBytes(bytes));
}

export function findSecrets(where: string, text: string): string[] {
  const out: string[] = [];
  for (const [label, re] of SECRETS) if (re.test(text)) out.push(`${where}: looks like a ${label}`);
  return out;
}

/** Raster images under reference/screenshot folders, and secret-looking strings, in the trees the Hub reads. */
export function checkSourceTrees(root: string, trees: string[]): string[] {
  const problems: string[] = [];
  for (const tree of trees) {
    for (const file of walk(join(root, tree))) {
      const rel = relative(root, file).split(sep).join('/');
      const bytes = readFileSync(file);
      if (isReferenceImagePath(rel, bytes)) problems.push(`${rel}: raster image under a reference/screenshot path`);
      else if (!RASTER_EXT.test(rel) && !isRasterBytes(bytes)) problems.push(...findSecrets(rel, bytes.toString('utf8')));
    }
  }
  return problems;
}

/** The output itself: no extracted style, no reference image, no secret. */
export function checkOutput(files: Map<string, string | Uint8Array>): string[] {
  const problems: string[] = [];
  for (const [name, content] of files) {
    const bytes = typeof content === 'string' ? Buffer.from(content) : content;
    if (/(^|\/)ext-[^/]*/.test(name)) problems.push(`${name}: extracted (ext-*) style in the output`);
    if (isReferenceImagePath(name, bytes)) problems.push(`${name}: raster image under a reference/screenshot path`);
    problems.push(...findSecrets(name, Buffer.from(bytes).toString('utf8')));
  }
  return problems;
}

export function checkLicense(what: string, spdx: unknown): string[] {
  if (typeof spdx !== 'string' || !spdx.trim()) return [`${what}: no license`];
  if (!OPEN_LICENSES.has(spdx)) return [`${what}: license "${spdx}" is not on the open-license list (${[...OPEN_LICENSES].join(', ')})`];
  return [];
}

export class GuardError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`hub guard failed (${problems.length}):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.problems = problems;
  }
}
