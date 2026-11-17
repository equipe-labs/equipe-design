// npm run hub:build — writes dist/hub/ (or --out <dir>) from this repository (or --root <dir>).
// Base URL from HUB_BASE_URL. A failed guard removes the output, so a stale build can't be deployed.
import { rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHub, normalizeBaseUrl, writeHub } from './build.ts';
import { GuardError } from './guards.ts';

const args = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const root = resolve(flag('--root') ?? join(dirname(fileURLToPath(import.meta.url)), '../../..'));
const out = resolve(flag('--out') ?? join(root, 'dist/hub'));

try {
  const baseUrl = normalizeBaseUrl(process.env.HUB_BASE_URL);
  const { files, index } = buildHub({ root, baseUrl });
  writeHub(out, files);
  const count = (k: string) => index.items.filter((i) => i.kind === k).length;
  console.log(`hub: ${files.size} files in ${out} for ${baseUrl}`);
  console.log(`hub: ${count('component') + count('block')} components, ${count('bundle')} bundle, ${count('theme')} style themes, ${count('tokens')} style tokens`);
} catch (e) {
  if (e instanceof GuardError) {
    rmSync(out, { recursive: true, force: true });
    console.error(e.message);
    process.exit(1);
  }
  throw e;
}
