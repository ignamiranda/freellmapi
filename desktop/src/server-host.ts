// Bundled by scripts/bundle-server.mjs into build/server.mjs (ESM, only
// better-sqlite3 external). This is the ONLY module allowed to touch server
// internals: the db singleton lives inside this bundle, so anything stateful
// (auth bootstrap, getDb) must be exported from here rather than imported
// from server/src by the main bundle (which would get a second, empty copy).
//
// The server sources live in this same repo (../../server). Keep these
// relative imports in sync with the repo-root default in main.ts.
import '../../server/src/env.js';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Server } from 'node:http';
import { createApp } from '../../server/src/app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../server/src/db/index.js';
import { startHealthChecker } from '../../server/src/services/health.js';
import { startCatalogSync } from '../../server/src/services/catalog-sync.js';
import { userCount, createUser, createSession } from '../../server/src/services/auth.js';
import { NodeScheduler } from '../../server/src/lib/scheduler.js';

export { getDb, getUnifiedApiKey };

export interface StartOptions {
  dbPath: string;
  clientDist: string;
  host: string;
  preferredPort: number;
}

export interface ServerHandle {
  server: Server;
  port: number;
}

// At startup, load build-time commit metadata written by bundle-server.mjs
// into build/commit.json. This is the reliable injection point because
// esbuild's `define` only replaces the exact expression `process.env.X`, but
// the server's update.ts reads env vars through an `env` variable
// (`env = options.env ?? process.env`).
const commitPath = new URL('./commit.json', import.meta.url);
try {
  const meta = JSON.parse(readFileSync(fileURLToPath(commitPath), 'utf8'));
  process.env.FREELLMAPI_INSTALL_METHOD = meta.installMethod ?? 'desktop';
  if (meta.sha) process.env.FREELLMAPI_COMMIT_SHA = meta.sha;
} catch {
  // No commit.json (e.g. running from source via `npm run dev`); the server's
  // git-rev-parse fallback will handle source installs.
  process.env.FREELLMAPI_INSTALL_METHOD = 'desktop';
}

// Set the repository root for git operations. The server is run from
// desktop/build, so the repo root is two levels up.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..', '..');
process.env.FREELLMAPI_REPO_ROOT = repoRoot;

export async function startServer(opts: StartOptions): Promise<ServerHandle> {
  process.env.CLIENT_DIST = opts.clientDist;
  // #786: the desktop build has no user-set password (the machine user's
  // password is random and never shown), so password re-verification for
  // key reveal / export would lock the user out. Mark the process as the
  // desktop embedder; the server then skips re-auth for those two endpoints,
  // and only for requests arriving over loopback — with LAN access on we bind
  // 0.0.0.0, and a remote viewer must still enter the password.
  process.env.FREEAPI_DESKTOP = '1';
  initDb(opts.dbPath);
  const app = createApp();
  const { server, port } = await listenWithScan(app, opts.host, opts.preferredPort);
  // Background timers need a Scheduler since the abstraction landed (4cbb571);
  // mirror server/src/index.ts. Without it both calls receive `undefined` and
  // throw "reading 'every'" on the first scheduler.every() during boot.
  const scheduler = new NodeScheduler();
  startHealthChecker(scheduler);
  startCatalogSync(scheduler);
  return { server, port };
}

// The dashboard window authenticates as a hidden machine user. The password
// is random and never shown — sessions are minted directly against the DB.
export function ensureSessionToken(): string {
  if (userCount() === 0) {
    createUser('desktop@localhost', crypto.randomBytes(24).toString('hex'));
  }
  const first = getDb().prepare('SELECT id FROM users ORDER BY id ASC LIMIT 1').get() as { id: number };
  return createSession(first.id);
}

async function listenWithScan(
  app: ReturnType<typeof createApp>,
  host: string,
  start: number,
  attempts = 50,
): Promise<{ server: Server; port: number }> {
  for (let port = start; port < start + attempts; port++) {
    const server = await tryListen(app, host, port);
    if (server) return { server, port };
  }
  throw new Error(`No free port found in ${start}–${start + attempts - 1}`);
}

function tryListen(app: ReturnType<typeof createApp>, host: string, port: number): Promise<Server | null> {
  return new Promise((resolve) => {
    const server = app.listen(port, host);
    server.once('listening', () => resolve(server));
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') resolve(null);
      else resolve(null);
    });
  });
}
