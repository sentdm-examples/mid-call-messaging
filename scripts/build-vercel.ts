/**
 * Bundles `src/vercel.ts` into `dist/vercel.mjs`, the file that the Vercel Function runs.
 *
 * `api/server.js` is the function Vercel finds. It is a two line file in the repo that exports the default of this bundle.
 * Vercel looks for functions before it runs the build command, so the function file has to exist in the repo, and the
 * bundle it imports is made by the build and left out of git.
 *
 * Vercel runs the repo as ES modules, where an import of a file without its extension does not resolve, and the source
 * imports that way. A bundle has no such imports. The bundle also holds the packages that the app needs, so the function
 * starts without a large `node_modules`. Three things stay outside it: `better-sqlite3`, a native module that only a
 * run on SQLite loads, `pg-native`, which `pg` uses when it is installed, and the optional speed ups of `ws`.
 */
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const ROOT = join(import.meta.dirname, '..');
const OUT_DIR = join(ROOT, 'dist');
const OUT = join(OUT_DIR, 'vercel.mjs');

/** Some packages in the bundle are CommonJS and call `require`. This gives the ES module a `require` of its own. */
const REQUIRE_SHIM = "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);";

export async function buildVercel(): Promise<{ file: string; bytes: number }> {
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(join(ROOT, 'dist'), { recursive: true });
  // Vercel wants an output directory with a file in it. The app has no static files of its own, because the function serves
  // every page with its security headers. The one file is a robots.txt that keeps the dashboard out of search results.
  mkdirSync(join(ROOT, 'public'), { recursive: true });
  writeFileSync(join(ROOT, 'public', 'robots.txt'), 'User-agent: *\nDisallow: /\n');
  await build({
    entryPoints: [join(ROOT, 'src', 'vercel.ts')],
    outdir: OUT_DIR,
    entryNames: 'vercel',
    chunkNames: 'chunks/[name]-[hash]',
    outExtension: { '.js': '.mjs' },
    // Splitting puts the SQLite store in a file of its own, so that the start of the function does not load the native module.
    splitting: true,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: false,
    legalComments: 'none',
    external: ['better-sqlite3', 'pg-native', 'bufferutil', 'utf-8-validate'],
    banner: { js: REQUIRE_SHIM },
    logLevel: 'warning',
  });
  return { file: OUT, bytes: statSync(OUT).size };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  buildVercel().then(
    ({ file, bytes }) => console.log(`Wrote ${file} (${(bytes / 1024 / 1024).toFixed(1)} MB).`),
    (error: unknown) => {
      console.error(`The Vercel bundle could not be built: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    },
  );
}
