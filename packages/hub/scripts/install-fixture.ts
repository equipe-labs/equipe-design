// TP-3: serve a fresh Hub build on a local static server, then `npx shadcn add <hub>/r/<item>.json`
// into a clean React + Tailwind v4 + Vite fixture, and typecheck and production-build it.
// Usage: node packages/hub/scripts/install-fixture.ts [item ...]   (default: button hush)
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHub, writeHub } from '../src/build.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const fixtureSource = join(root, 'packages/registry/fixture');
const requested = process.argv.slice(2);
const items = requested.length ? requested : ['button', 'hush'];

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  console.log(`$ ${command} ${args.join(' ')}`);
  return new Promise((ok, fail) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
    child.once('error', fail);
    child.once('exit', (code, signal) => (code === 0 ? ok() : fail(new Error(`${command} exited with ${code ?? signal}`))));
  });
}

const hubDir = await mkdtemp(join(tmpdir(), 'equipe-hub-serve-'));
const server = createServer(async (request, response) => {
  try {
    const path = normalize(join(hubDir, new URL(request.url ?? '/', 'http://localhost').pathname));
    if (!path.startsWith(hubDir + sep)) throw new Error('outside');
    const body = await readFile(path);
    response.writeHead(200, { 'content-type': path.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8' });
    response.end(body);
  } catch {
    response.writeHead(404).end('not found');
  }
});
await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('no server address');
const baseUrl = `http://127.0.0.1:${address.port}`;
const scratch = await mkdtemp(join(tmpdir(), 'equipe-hub-fixture-'));

try {
  const { files, index } = buildHub({ root, baseUrl });
  writeHub(hubDir, files);
  await cp(fixtureSource, scratch, { recursive: true });
  await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], scratch);
  for (const name of items) {
    const entry = index.items.find((i) => i.name === name && i.kind !== 'tokens');
    if (!entry) throw new Error(`${name} is not in the hub index`);
    // What a consumer does before trusting a pinned item: fetch it and compare the sha256.
    const fetched = Buffer.from(await (await fetch(entry.url)).arrayBuffer());
    const sum = createHash('sha256').update(fetched).digest('hex');
    if (sum !== entry.sha256) throw new Error(`${name}: sha256 ${sum} does not match the index ${entry.sha256}`);

    console.log(`\n=== clean fixture: ${name} (${entry.kind}) ===`);
    for (const p of ['components', 'hooks', 'lib']) await rm(join(scratch, 'src', p), { recursive: true, force: true });
    for (const f of ['package.json', 'package-lock.json', 'components.json']) await cp(join(fixtureSource, f), join(scratch, f));
    await cp(join(fixtureSource, 'src'), join(scratch, 'src'), { recursive: true, force: true });
    if (entry.kind === 'theme') {
      // Use the theme's utilities so the production build has to resolve them.
      await writeFile(join(scratch, 'src/main.tsx'), [
        'import { StrictMode } from "react"',
        'import { createRoot } from "react-dom/client"',
        'import "./index.css"',
        '',
        'createRoot(document.getElementById("root")!).render(',
        '  <StrictMode><main className="bg-background text-foreground font-sans"><button className="bg-primary text-primary-foreground rounded-md border-border">Theme</button></main></StrictMode>,',
        ')',
        '',
      ].join('\n'));
    }
    await run('npx', ['--no-install', 'shadcn', 'add', entry.url, '--yes', '--overwrite', '--cwd', scratch], root, { ...process.env, npm_config_ignore_scripts: 'true' });
    if (entry.kind === 'theme') {
      const css = await readFile(join(scratch, 'src/index.css'), 'utf8');
      for (const want of ['--primary:', '.dark', '--color-primary', '--font-sans']) {
        if (!css.includes(want)) throw new Error(`${name}: src/index.css has no ${want} after shadcn add:\n${css}`);
      }
    }
    await run('npm', ['run', 'typecheck'], scratch);
    await run('npm', ['run', 'build'], scratch);
    if (entry.kind === 'theme') {
      const built = readdirSync(join(scratch, 'dist/assets')).filter((f) => f.endsWith('.css'));
      const cssOut = (await Promise.all(built.map((f) => readFile(join(scratch, 'dist/assets', f), 'utf8')))).join('\n');
      if (!/\.bg-primary\{/.test(cssOut.replace(/\s/g, ''))) throw new Error(`${name}: the production CSS has no .bg-primary rule`);
    }
  }
  console.log(`\nInstalled from the hub, typechecked and production-built: ${items.join(', ')}.`);
} finally {
  await new Promise<void>((ok, fail) => server.close((e) => (e ? fail(e) : ok())));
  await rm(scratch, { recursive: true, force: true });
  await rm(hubDir, { recursive: true, force: true });
}
