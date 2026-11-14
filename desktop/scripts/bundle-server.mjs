// Bundles desktop/src/server-host.ts (and through it the whole server) into
// build/server.mjs. esbuild resolves the server's `.js`-suffixed TS imports
// and flattens the @freellmapi/shared workspace symlink. Native better-sqlite3
// and sharp stay external and are packaged from desktop/node_modules.
import { build } from 'esbuild';
import path from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.resolve(__dirname, '../build');
const githubSha = process.env.GITHUB_SHA;
const hasBuildIdentity = /^[0-9a-f]{40}$/i.test(githubSha ?? '');

// Write build-time commit metadata to a file that server-host.ts reads at
// startup. The server's update.ts reads env vars via `env.X` (where
// `env = options.env ?? process.env`), so esbuild's `define` â€” which only
// replaces the exact expression `process.env.FREELLMAPI_COMMIT_SHA` â€” never
// fires for that code path. A file is therefore the reliable injection point.
mkdirSync(buildDir, { recursive: true });
writeFileSync(
  path.join(buildDir, 'commit.json'),
  JSON.stringify({
    sha: hasBuildIdentity ? githubSha : '',
    installMethod: 'desktop',
  }),
);

await build({
  entryPoints: [path.resolve(__dirname, '../src/server-host.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: path.resolve(__dirname, '../build/server.mjs'),
  external: ['better-sqlite3', 'sharp'],
  define: {
    'process.env.FREELLMAPI_COMMIT_SHA': JSON.stringify(hasBuildIdentity ? githubSha : ''),
    'process.env.FREELLMAPI_INSTALL_METHOD': JSON.stringify(hasBuildIdentity ? 'desktop' : ''),
  },
  // Some inlined CJS deps (express internals) reference `require` at runtime;
  // give the ESM bundle a working one.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'info',
});
