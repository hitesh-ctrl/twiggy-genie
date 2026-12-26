// Builds .vercel/output (Vercel's Build Output API v3): the web app as static files, and the
// server bundled into one function that handles /api and /mcp.
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { build as bundle } from 'esbuild';
import { build as buildWeb } from 'vite';

const out = '.vercel/output';
const fn = `${out}/functions/server.func`;

await rm(out, { recursive: true, force: true });
await buildWeb({ root: 'web' });
await cp('web/dist', `${out}/static`, { recursive: true });

// The code finds schema.sql and the dataset relative to src/db, so the bundle keeps that layout.
await bundle({
  entryPoints: ['src/vercel.ts'], outfile: `${fn}/src/db/index.mjs`,
  bundle: true, platform: 'node', target: 'node22', format: 'esm',
  external: ['@electric-sql/pglite', 'pg-native'],
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
await cp('src/db/schema.sql', `${fn}/src/db/schema.sql`);
await mkdir(`${fn}/data`, { recursive: true });
for (const f of ['restaurants.json', 'dishes.json']) await cp(`data/${f}`, `${fn}/data/${f}`);

await writeFile(`${fn}/.vc-config.json`, JSON.stringify({
  runtime: 'nodejs22.x', handler: 'src/db/index.mjs', launcherType: 'Nodejs',
  maxDuration: 120, supportsResponseStreaming: true, regions: ['iad1'],
}));
await writeFile(`${out}/config.json`, JSON.stringify({
  version: 3,
  routes: [
    { src: '/.*', headers: { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' }, continue: true },
    { src: '/(api|mcp)(/.*)?', dest: '/server' },
    { handle: 'filesystem' },
    { src: '/.*', dest: '/index.html' },
  ],
}));
console.log(`Built ${out}`);
