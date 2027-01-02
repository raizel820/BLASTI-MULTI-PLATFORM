/**
 * BLASTI Desktop — Electron Main Process
 *
 * @blasti/desktop Electron shell for the BLASTI (بلاصتي) queue management app.
 *
 * Strategy: Remote web app shell
 *   • ALWAYS opens on the agency sign-in page (/agency/login) — the consumer
 *     marketing landing page (SPA root '/') is for the web app only.
 *   • Development: loads http://localhost:3000/agency/login (Next.js dev server)
 *   • Production:  loads /agency/login on the deployed web URL or the bundled
 *                  static files. Falls back to an offline page when unreachable.
 *
 * Features:
 *   - Deep link protocol registration (blasti://)
 *   - System tray with minimize-to-tray on close
 *   - Native OS notifications
 *   - Dock/taskbar badge counts
 *   - Content Security Policy headers
 *   - Single-instance lock
 */

const {
  app,
  BrowserWindow,
  ipcMain,
  shell,
  Notification,
  net,
  Tray,
  Menu,
  session,
  dialog,
} = require('electron');
const path = require('path');
const fs = require('fs');

// ─── 0.6.90 — CAPTCHA root fix for the embedded Chargily checkout ──────────
// Chromium's AutomationControlled blink feature makes navigator.webdriver
// report TRUE inside every Electron renderer, and hCaptcha / Cloudflare
// Turnstile treat that as a hard bot signal — the hosted gateway page kept
// serving failing challenge loops (the "many CAPTCHA problems" report).
// Disabling the feature restores a normal-Chrome environment. Safe: it only
// hides automation markers — the payment window stays sandboxed and isolated
// on its own partition, and the main window only ever loads our own app.
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');

// ─── Persistent File Logger (Task 49) ────────────────────────────────────────
// Mirrors every console line into <userData>/logs/main.log so startup failures
// on end-user machines are ALWAYS diagnosable. The installed app once sat in
// Task Manager with no window and no visible error anywhere — from now on the
// reason is always in the log file (%APPDATA%\BLASTI\logs\main.log).
let logFilePath = null;
function initFileLogger() {
  if (logFilePath) return logFilePath;
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    logFilePath = path.join(dir, 'main.log');
    // Rotate: keep the log small (main.old.log = previous run's log)
    try {
      const st = fs.statSync(logFilePath);
      if (st.size > 2 * 1024 * 1024) {
        fs.renameSync(logFilePath, path.join(dir, 'main.old.log'));
      }
    } catch { /* first run — nothing to rotate */ }
    fs.appendFileSync(
      logFilePath,
      `\n===== LAUNCH ${new Date().toISOString()} — v${app.getVersion()} (${app.isPackaged ? 'packaged' : 'dev'}, electron ${process.versions.electron}) =====\n`
    );
    return logFilePath;
  } catch { return null; }
}
initFileLogger();
// logs-1 — main-process RING BUFFER: the last 300 console lines stay in
// memory so the renderer's remote logger (lib/remote-logger.ts) can merge
// them into every desktop upload — Electron-only failures (updater waiter,
// local API, installer) land in the SAME per-UID vault as the UI logs.
const _mainLogRing = [];
function pushMainLog(level, line) {
  try {
    _mainLogRing.push(`[${new Date().toISOString()}] [${level}] ${line}`);
    if (_mainLogRing.length > 300) _mainLogRing.splice(0, _mainLogRing.length - 300);
  } catch { /* never let logging break the app */ }
}
  (function mirrorConsoleToFile() {
  const fmt = (a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    try { return JSON.stringify(a); } catch { return String(a); }
  };
  // 0.6.127 perf — the old mirror did fs.appendFileSync PER LOG LINE on the
  // main process; a busy sync round (per-row logs × ~700 call sites) stalled
  // the UI thread on every line. A single append-only write stream batches
  // the writes asynchronously; rotation is handled by the same 2MB guard.
  let logStream = null;
  let logStreamPath = null;
  function getLogStream() {
    const file = logFilePath || initFileLogger();
    if (!file) return null;
    if (logStream && logStreamPath === file) return logStream;
    try {
      if (logStream) { try { logStream.end(); } catch { /* ignore */ } }
      logStream = fs.createWriteStream(file, { flags: 'a' });
      logStreamPath = file;
      logStream.on('error', () => { logStream = null; logStreamPath = null; });
      return logStream;
    } catch { return null; }
  }
  for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      try {
        const line = args.map(fmt).join(' ');
        pushMainLog(level, line);
        const stream = getLogStream();
        if (stream) stream.write(`[${new Date().toISOString()}] [${level}] ${line}\n`);
      } catch { /* never let logging break the app */ }
    };
  }
})();

// ─── .env loading (MUST run before anything reads BLASTI_* variables) ──────
// Electron does not read .env files, and OS env vars from the BUILD machine
// do not travel into the packaged installer. loadDesktopEnv() fills
// process.env from (first match wins, OS environment always overrides):
//   1. <resources>\.env   packaged only — editable AFTER install (no rebuild)
//   2. apps/desktop/.env  dev directory; baked into app.asar when packaged
// See load-env.js for the full contract. Without this, the ".env" workflow
// documented in .env.example silently did nothing (cloud URL stayed at the
// http://localhost:3003 default on every installed machine).
// Task 65: remember whether the OS environment ALREADY carried a cloud URL
// BEFORE any .env file is applied — used below to label the source of the
// effective Cloud API URL in the startup banner. (Snapshot FIRST: after the
// loader runs, a .env-filled value is indistinguishable from an OS one.)
const OS_HAD_CLOUD_URL = !!(process.env.BLASTI_CLOUD_URL || process.env.BLASTI_API_URL);
const DESKTOP_ENV_LOAD = require('./load-env').loadDesktopEnv({ isPackaged: app.isPackaged });

// ─── Monorepo Module Resolution ────────────────────────────────────────────
// In bun workspaces, packages are hoisted to the root node_modules.
// Electron uses Node.js require() which may not follow bun's symlink structure.
// Set NODE_PATH to include the monorepo root's node_modules so Electron can
// find hoisted dependencies like @prisma/client, hono, etc.
const MONOREPO_ROOT = path.resolve(__dirname, '../..');
const rootModules = path.join(MONOREPO_ROOT, 'node_modules');

// Build NODE_PATH with all possible module locations
const nodePaths = [
  rootModules,
  // Include the Prisma generated client output dir (avoids bun symlink issues)
  path.join(MONOREPO_ROOT, 'node_modules', '.prisma', 'client'),
];

// Add bun's internal hoisting directory — scan for ALL cached packages
const bunModules = path.join(MONOREPO_ROOT, 'node_modules/.bun');
if (fs.existsSync(bunModules)) {
  try {
    const bunDirs = fs.readdirSync(bunModules);
    for (const dir of bunDirs) {
      // Each bun package is at node_modules/.bun/<pkg-name>@<hash>/node_modules/
      // We want to add ALL of these to NODE_PATH so require() can find them
      const pkgModulesPath = path.join(bunModules, dir, 'node_modules');
      if (fs.existsSync(pkgModulesPath)) {
        nodePaths.push(pkgModulesPath);
      }
    }
    console.log(`[BLASTI Desktop] Added ${nodePaths.length - 1} bun module paths to NODE_PATH`);
  } catch { /* ignore */ }
}

// Set NODE_PATH and reinitialize module resolution
process.env.NODE_PATH = nodePaths.join(path.delimiter);
// Node.js caches NODE_PATH at startup — _initPaths() reloads it
require('module')._initPaths();

// ─── Environment Detection ────────────────────────────────────────────────────
// Bun workspaces pass ELECTRON_DEV=1 via the dev script.
// Also check NODE_ENV, --dev flag, or electron-is-dev package.

const isDev =
  process.env.NODE_ENV === 'development' ||
  !!process.env.ELECTRON_DEV ||
  (process.argv && process.argv.includes('--dev')) ||
  // Task 55: electron-is-dev ≥3 is ESM-only. Under Electron 42 (Node ≥22,
  // where require(esm) is enabled by default) require('electron-is-dev')
  // returns the module NAMESPACE object (null prototype) instead of
  // throwing. That object is truthy, poisoned this `||` chain in every
  // PACKAGED build, and templating `${isDev}` then threw
  // "Cannot convert object to primitive value" — killing the whenReady
  // chain before the window could open (the root cause of the
  // "running in Task Manager but never opens" bug). Dev runs never hit it
  // because ELECTRON_DEV/NODE_ENV short-circuit the chain earlier.
  // electron-is-dev is literally just `!app.isPackaged` — use the native.
  !app.isPackaged;

// ─── LAN mode default (kiosk/desktop discovery on the local network) ────────
// The embedded local API binds 127.0.0.1 by default, which made kiosks and
// TV boards on the office Wi-Fi unable to discover or pair with the desktop
// ("desktop app could not discover kiosk devices"). In PACKAGED builds LAN
// mode is ON by default: the local API binds 0.0.0.0, CORS accepts private
// http origins and the UDP discovery beacon runs (local-api/index.js +
// local-api/lib/lan-origin.js). Dev runs stay loopback-only unless the
// operator opts in with BLASTI_ENABLE_LAN=1 / BLASTI_LAN_BIND=lan.
// Explicit env always wins over the default.
if (!process.env.BLASTI_ENABLE_LAN && !process.env.BLASTI_LAN_BIND) {
  if (!isDev) {
    process.env.BLASTI_ENABLE_LAN = '1';
    console.log('[BLASTI Desktop] LAN mode enabled by default (packaged build) — local API is discoverable on the LAN');
  } else {
    console.log('[BLASTI Desktop] LAN mode off in dev (set BLASTI_ENABLE_LAN=1 to enable kiosk discovery)');
  }
}

// ─── Authoritative Local Database Path (single source of truth) ───────────
// ═══════════════════════════════════════════════════════════════════════════
// EXACTLY ONE local database location exists:
//     <app.getPath('userData')>/blasti-local/local.db
// i.e. %APPDATA%/@blasti/desktop/blasti-local/local.db on Windows.
//
// This MUST be set BEFORE any module under ./local-api is required —
// historically lib/db.js computed its own path (~/.blasti/local) at module
// load while the loading screen set a different one (userData/blasti-local),
// producing two divergent databases depending on require order. lib/db.js
// also self-heals: if the env arrives after client creation it rebinds
// (reconcileClientWithEnv) and migrates any legacy DB (copy + verify).
function setAuthoritativeDbPath() {
  const dbDir = path.join(app.getPath('userData'), 'blasti-local');
  if (!process.env.BLASTI_LOCAL_DB_DIR) {
    process.env.BLASTI_LOCAL_DB_DIR = dbDir;
    console.log('[BLASTI Desktop] Authoritative local DB dir:', dbDir);
  } else if (path.resolve(process.env.BLASTI_LOCAL_DB_DIR) !== path.resolve(dbDir)) {
    console.warn('[BLASTI Desktop] BLASTI_LOCAL_DB_DIR override in effect:', process.env.BLASTI_LOCAL_DB_DIR);
  }
}
try {
  // userData is resolvable at module scope in the Electron main process.
  setAuthoritativeDbPath();
} catch (err) {
  console.warn('[BLASTI Desktop] Could not resolve userData yet — will set when app is ready:', err.message);
}

// ─── Parent-Process Identity (Task 2-b, sub-task 5) ──────────────────────
// Exported for the embedded local API: the module can verify its host is
// alive and self-terminate if it is ever moved OUT of the Electron process
// (a future child-process spawn layout). In the current in-process layout
// the check is a no-op (the parent IS this process) — see the
// BLASTI_LOCAL_API_CHILD watchdog in local-api/index.js.
try { process.env.BLASTI_PARENT_PID = String(process.pid); } catch { /* ignore */ }

// ─── Local FILE store dir (Round 15) ─────────────────────────────────────
// Uploads (avatars, logos, receipts, documents, …) are stored LOCALLY FIRST
// in an organized layout (<bucket>/<yyyy>/<mm>/…) under the Electron
// userData dir — sibling of the local DB — and mirrored to the cloud by the
// file-sync worker (local-api/lib/file-sync.js). Set BEFORE any local-api
// module loads, same contract as BLASTI_LOCAL_DB_DIR.
function setAuthoritativeFilesDir() {
  const filesDir = path.join(app.getPath('userData'), 'blasti-files');
  if (!process.env.BLASTI_LOCAL_FILES_DIR) {
    process.env.BLASTI_LOCAL_FILES_DIR = filesDir;
    console.log('[BLASTI Desktop] Local file store dir:', filesDir);
  } else if (path.resolve(process.env.BLASTI_LOCAL_FILES_DIR) !== path.resolve(filesDir)) {
    console.warn('[BLASTI Desktop] BLASTI_LOCAL_FILES_DIR override in effect:', process.env.BLASTI_LOCAL_FILES_DIR);
  }
}
try {
  setAuthoritativeFilesDir();
} catch (err) {
  console.warn('[BLASTI Desktop] Could not resolve userData for the file store yet — will set when app is ready:', err.message);
}

// ─── Cloud API Base URL (single source of truth) ────────────────────────────
// One resolution used by diagnostics, sync service, local API fallbacks and
// the web shell. Precedence: BLASTI_CLOUD_URL > BLASTI_API_URL > default.
// Self-hosted (VPS) deployments: set BLASTI_CLOUD_URL to the origin that
// serves the Hono API (apps/api, port 3003) — e.g. https://api.your-domain.tld
// — unless the API is served under the same hostname via reverse proxy
// (spec §13).
//
// Task 74 — field report: a packaged build produced on a fresh machine (no
// apps/desktop/.env — it is gitignored — and no OS variable) kept the DEV
// fallback http://localhost:3003 → the cloud probe failed → the launch gate
// blocked with the misleading "first setup needs an internet connection"
// error even though the PC was online. The full resolution order is now:
//   1. OS environment  (BLASTI_CLOUD_URL / BLASTI_API_URL)
//   2. .env files      (load-env.js: resources\.env > apps/desktop/.env)
//   3. build-stamp.json cloudBaseUrl — baked at BUILD time by scripts/prebuild.js
//   4. packaged production fallback (the VPS the release APK is locked to)
//   5. dev fallback localhost:3003   (dev runs only — never packaged apps)
const DEV_CLOUD_FALLBACK = 'http://localhost:3003';
// Same origin as apps/mobile/.env.production. Used ONLY when a PACKAGED build
// finds no configuration anywhere. blastidz.online is the production domain
// (Namecheap) → Oracle VPS 129.151.242.219 with Caddy-managed Let's Encrypt
// TLS. HTTPS-ONLY since 0.6.36: the raw-IP cleartext door is closed and every
// build bakes the domain. To repoint an installed app without rebuilding,
// create <install>\resources\.env with BLASTI_CLOUD_URL="…".
const PRODUCTION_CLOUD_FALLBACK = 'https://blastidz.online';

/** The cloudBaseUrl baked by scripts/prebuild.js into build-stamp.json, if any. */
function readBuildStampCloudUrl() {
  try {
    const stamp = require('./build-stamp.json');
    const url = stamp && typeof stamp.cloudBaseUrl === 'string' ? stamp.cloudBaseUrl : '';
    return /^https?:\/\//i.test(url) ? url.replace(/\/+$/, '') : null;
  } catch { return null; } // no stamp (dev) / unreadable / field absent
}

function resolveCloudBaseUrl() {
  const strip = (u) => String(u || '').replace(/\/+$/, '');
  const key = process.env.BLASTI_CLOUD_URL ? 'BLASTI_CLOUD_URL'
    : (process.env.BLASTI_API_URL ? 'BLASTI_API_URL' : '');
  const raw = key ? process.env[key] : '';
  const base = strip(raw);
  // Task 65 — field report: BLASTI_CLOUD_URL="http://203.0.113.10/api" made
  // diagnostics probe http://…/api/api/health → 404 → "cloud unreachable"
  // → first-run initial sync FATAL. BLASTI always appends /api/* itself
  // (login proxy, sync, realtime and diagnostics all do base + '/api/…'),
  // and the Caddy site serves /api/* at the ORIGIN root, so the value must
  // be the bare origin. Auto-correct this exact mistake and say so loudly.
  if (/\/api$/i.test(base)) {
    const fixed = strip(base.replace(/\/api$/i, ''));
    if (/^https?:\/\//i.test(fixed) && fixed.length > 'http://x'.length) {
      console.warn('[BLASTI Desktop] ' + key + '="' + raw + '" ends with "/api" — auto-corrected to "' + fixed + '"');
      console.warn('[BLASTI Desktop] BLASTI_CLOUD_URL must be the server ORIGIN only (no path) — the app appends /api/* itself.');
      return fixed;
    }
  }
  if (base) return base;
  if (app.isPackaged) {
    // A packaged app must NEVER fall back to the dev-only localhost:3003 —
    // nothing listens there on an end-user machine (Task 74).
    const stamped = readBuildStampCloudUrl();
    if (stamped) return stamped;
    return PRODUCTION_CLOUD_FALLBACK;
  }
  return DEV_CLOUD_FALLBACK;
}
const CLOUD_BASE_URL = resolveCloudBaseUrl();
// Publish for every other module (local API initial-sync route, sync service,
// loading-screen fallbacks) so they can never resolve a different origin.
process.env.BLASTI_CLOUD_URL = CLOUD_BASE_URL;

// Task 65: make the effective cloud URL IMPOSSIBLE to miss at startup.
// The #1 misconfiguration report is "the desktop app is not using my VPS" —
// this banner is the authoritative answer, printed once, in plain sight
// (also mirrored into main.log by the console-mirror above).
const cloudUrlSource = (() => {
  if (OS_HAD_CLOUD_URL) return 'OS environment variable';
  const provider = ((DESKTOP_ENV_LOAD && DESKTOP_ENV_LOAD.loaded) || []).find(
    (l) => l && ((l.filled || []).includes('BLASTI_CLOUD_URL') || (l.filled || []).includes('BLASTI_API_URL'))
  );
  if (provider) return provider.file;
  if (app.isPackaged) {
    // Task 74: packaged builds are never "unconfigured" — the stamp or the
    // production fallback below always applies.
    if (readBuildStampCloudUrl()) return 'baked at build time (build-stamp.json)';
    return 'packaged production default (VPS)';
  }
  return null; // dev run with no configuration — localhost:3003 default
})();
if (cloudUrlSource) {
  console.log('[BLASTI Desktop] Cloud API → ' + CLOUD_BASE_URL + '  [source: ' + cloudUrlSource + ']');
  if (cloudUrlSource === 'packaged production default (VPS)') {
    console.warn('[BLASTI Desktop] No cloud URL was configured on the build machine or at runtime —');
    console.warn('[BLASTI Desktop] using the built-in production VPS. To override, set BLASTI_CLOUD_URL');
    console.warn('[BLASTI Desktop] in <install>\\resources\\.env and restart (no rebuild needed).');
  }
} else {
  console.warn('[BLASTI Desktop] Cloud API → ' + CLOUD_BASE_URL + '  [source: built-in default — NO cloud URL configured]');
  console.warn('[BLASTI Desktop] Login, sync and realtime will target ' + CLOUD_BASE_URL + '.');
  console.warn('[BLASTI Desktop] To use your VPS instead, set one of (first that exists wins):');
  console.warn('[BLASTI Desktop]   1. OS environment variable  BLASTI_CLOUD_URL="https://your-vps-domain"');
  console.warn('[BLASTI Desktop]   2. apps/desktop/.env        BLASTI_CLOUD_URL="https://your-vps-domain"');
  console.warn('[BLASTI Desktop]   3. project root .env        BLASTI_CLOUD_URL="https://your-vps-domain"  (BLASTI_* keys only)');
  console.warn('[BLASTI Desktop] Then restart the app. See apps/desktop/.env.example and DEPLOY-GUIDE.md.');
}

// ─── Constants ────────────────────────────────────────────────────────────────

const DEV_URL = 'http://localhost:3000';
// Task 58: the packaged UI is served by the EMBEDDED local API from the
// bundled static export (app.asar/out). Two broken ideas are now dead:
//   - loading http://localhost:3000 when packaged (no dev server exists on
//     the user's machine → the window sat on a blue screen forever), and
//   - file:// loading of out/index.html (Next's absolute /_next/* asset
//     paths resolve against the filesystem root → blank shell).
// The local API (already running on :3080 before the window loads) serves
// every asset over http instead. NOTE: BLASTI_API_URL is the CLOUD base url
// (see resolveCloudBaseUrl) — it must never be the window URL.
const PROD_URL = 'http://127.0.0.1:3080/';
const PROTOCOL = 'blasti';

// Path to bundled static web files (from Next.js export)
const STATIC_WEB_DIR = path.join(__dirname, 'out');

// ─── Start Page ───────────────────────────────────────────────────────────────
// The desktop console is agency-only: it must ALWAYS open on the agency
// sign-in screen (/agency/login — the dedicated addressable route). The
// consumer marketing landing page is the SPA root '/' and belongs to the web
// app only; the desktop app must never boot onto it.
const START_PATH = '/agency/login';

/** Join START_PATH onto a base origin (tolerates trailing slashes). */
function withStartPath(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '') + START_PATH;
}

/**
 * The bundled static export's copy of the agency login page, if packaged.
 * Next.js writes page-style files (agency/login.html) when trailingSlash is
 * off and directory-style (agency/login/index.html) when on — accept both.
 * Returns null when the bundled export predates the route.
 */
function bundledLoginFile() {
  const candidates = [
    path.join(STATIC_WEB_DIR, 'agency', 'login.html'),
    path.join(STATIC_WEB_DIR, 'agency', 'login', 'index.html'),
  ];
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
  }
  return null;
}

// Task 49: asset resolution that works BOTH in dev and in the packaged app.
// electron-builder ships `assets/` via extraResources (outside the asar), so
// __dirname-based paths point into app.asar and never exist once installed.
function getAssetPath(...segments) {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'assets', ...segments);
  }
  return path.join(__dirname, 'assets', ...segments);
}

// ─── Shell language (0.7.22 i18n audit) ───────────────────────────────────
// Native dialogs (firewall opt-in, save/payment windows) are shown by the
// Electron shell — outside the web UI's i18n system. Derive ar/fr/en from
// the OS locale so non-Arabic users get the shell prompts in their language.
function shellLang() {
  try {
    const loc = String(app.getLocale() || '').toLowerCase();
    if (loc.startsWith('ar')) return 'ar';
    if (loc.startsWith('fr')) return 'fr';
    return 'en';
  } catch { return 'en'; }
}
function shellT(ar, fr, en) {
  const lang = shellLang();
  return lang === 'ar' ? ar : lang === 'fr' ? fr : en;
}

// Keep global references to prevent garbage collection
let mainWindow = null;
let tray = null;
let isQuitting = false;

// ─── Global Error Handling (Task 49 hardening) ───────────────────────────────
// Prevent silent crashes — log all unhandled errors to the file log, and when
// no window is visible yet, SURFACE the error in a dialog. The old behavior
// (console-only, keep process alive) is exactly how "BLASTI sits in Task
// Manager but never opens a window" could happen without any visible clue.
let _fatalBoxAt = 0;
function showFatalErrorBox(title, message) {
  try {
    const now = Date.now();
    if (now - _fatalBoxAt < 15000) return; // rate-limit: max one box per 15s
    _fatalBoxAt = now;
    const file = logFilePath || initFileLogger();
    dialog.showErrorBox(
      title,
      message +
        '\n\nTechnical details were written to:\n' +
        (file || path.join(app.getPath('userData'), 'logs', 'main.log'))
    );
  } catch { /* never throw from the fatal-error path */ }
}

process.on('uncaughtException', (err) => {
  console.error('[BLASTI Desktop] UNCAUGHT EXCEPTION:', err && (err.stack || err.message) || err);
  requestRendererLogFlush(); // STRICT LOGS (0.6.30): main errors reach the vault in seconds
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) {
    showFatalErrorBox(
      'BLASTI — error',
      'The BLASTI process hit an unexpected error before the window opened:\n\n' +
        ((err && (err.message || String(err))) || 'unknown')
    );
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('[BLASTI Desktop] UNHANDLED REJECTION:', reason && (reason.stack || reason.message) || reason);
  requestRendererLogFlush();
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) {
    showFatalErrorBox(
      'BLASTI — error',
      'A startup step failed before the window opened:\n\n' +
        ((reason && (reason.message || String(reason))) || 'unknown')
    );
  }
});

// ─── STRICT LOGS (0.6.30) — main→renderer flush request ────────────────────
// The remote logger lives in the renderer; when the MAIN process hits an
// error (uncaughtException / unhandledRejection / updater / installer) it
// pushes a flush request so the merged ring (which already carries the main
// lines) uploads within seconds instead of the next 30 s tick.
let lastFlushRequestAt = 0;
function requestRendererLogFlush() {
  // Throttle: main errors can burst — one flush request per 10 s is plenty.
  const now = Date.now();
  if (now - lastFlushRequestAt < 10_000) return;
  lastFlushRequestAt = now;
  for (const win of BrowserWindow.getAllWindows()) {
    try { if (!win.isDestroyed()) win.webContents.send('logs:flush-requested'); } catch { /* window gone */ }
  }
}

// ─── 0.6.55 — DIRECT-TO-CLOUD update-failure upload (works with NO account) ─
// requestRendererLogFlush() asks the RENDERER to flush, but the mandate is
// "upload logs immediately when an update fails … EVEN IF NO ACCOUNT IS OPEN".
// The renderer's flush used to 401 without a session and the trail sat on
// disk until someone signed in. This helper POSTs the update-diag tail to the
// cloud vault ANONYMOUSLY (the vault files tokenless batches under
// anon-<deviceId>, trigger 'update') — fire-and-forget, throttled to one
// upload per 20 s, never throws, never blocks the updater.
let lastDirectUpdateUploadAt = 0;
function pushUpdateFailureToCloud(stage, message, extra) {
  try {
    const now = Date.now();
    if (now - lastDirectUpdateUploadAt < 20_000) return; // burst guard
    lastDirectUpdateUploadAt = now;
    const base = String(CLOUD_BASE_URL || '').replace(/\/+$/, '');
    if (!base) return;
    const fsMod = require('fs');
    const pathMod = require('path');
    // Device identity — one folder per machine even with no account.
    let deviceId = '';
    try {
      const identity = JSON.parse(fsMod.readFileSync(pathMod.join(app.getPath('userData'), 'app-device-identity.json'), 'utf8'));
      if (identity && typeof identity.deviceId === 'string') deviceId = identity.deviceId.slice(0, 64);
    } catch { /* identity unavailable — shared anonymous folder still works */ }
    // Tail of the dedicated update pipeline log (the failing stage lines live
    // here) — capped so a huge log file cannot balloon the payload.
    let tail = [];
    try {
      const { updateLogFilePath } = require('./update-log');
      if (updateLogFilePath) {
        tail = fsMod.readFileSync(updateLogFilePath, 'utf8').split('\n').filter(Boolean).slice(-40);
      }
    } catch { /* no update log yet — the event line alone still goes out */ }
    const line = `[${new Date().toISOString()}] [${stage}] ${message}` + (extra ? ' | ' + Object.entries(extra).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}`).join(' ') : '');
    if (!tail.includes(line)) tail.push(line);
    const entries = tail.slice(-60).map((l) => ({
      ts: new Date().toISOString(),
      level: 'warn',
      tag: 'update-diag',
      message: String(l).slice(0, 2000),
      trigger: 'update',
    }));
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* ignore */ } }, 8000);
    void fetch(base + '/api/logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-blasti-client': 'desktop' },
      body: JSON.stringify({
        manual: false,
        reason: 'update',
        trigger: 'update',
        platform: 'desktop',
        appVersion: app.getVersion(),
        ...(deviceId ? { deviceId } : {}),
        device: `electron-main; ${process.platform}`,
        entries,
      }),
      signal: ctrl.signal,
    }).catch(() => { /* best-effort — the renderer flush + local queue retry */ })
      .finally(() => clearTimeout(timer));
    console.log('[BLASTI Desktop] update failure telemetry queued for direct cloud upload (anonymous OK)');
  } catch { /* diagnostics must never break the updater */ }
}

// Task 2-b (sub-task 5): SIGINT/SIGTERM must run the SAME embedded-service
// teardown as a UI quit — a terminal Ctrl+C (dev) or a process-manager stop
// used to leave the :3080 server + timers to the OS's mercy.
for (const _sig of ['SIGINT', 'SIGTERM']) {
  process.on(_sig, () => {
    console.log('[BLASTI Desktop] Received ' + _sig + ' — shutting down embedded services');
    shutdownEmbeddedServices('signal:' + _sig);
    killBlastiChildProcessTree();
    try { app.quit(); } catch { process.exit(0); }
    // Hard backstop if Electron refuses to exit promptly.
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

// ─── Session Purge (Task 2-b, sub-task 3) ─────────────────────────────────────
// The durable session file (userData/blasti-auth.json) exists ONLY for
// remember-me logins. The renderer reports the decision with
// cloud-sync:set-auth { rememberMe }:
//   rememberMe=true  → file persisted (historic behavior).
//   rememberMe=false → file DELETED + _ephemeralSessionActive=true so the
//                      before-quit purge deletes it again even if an older
//                      remember-me login wrote it meanwhile. Closing and
//                      re-opening the app then always requires a fresh login.
let _ephemeralSessionActive = false;

function authFilePath() {
  try { return path.join(app.getPath('userData'), 'blasti-auth.json'); }
  catch { return null; }
}

/** Delete the durable session file (best-effort — never throws). */
function purgeDurableAuthFile(reason) {
  try {
    const p = authFilePath();
    if (p && fs.existsSync(p)) {
      fs.unlinkSync(p);
      console.log('[BLASTI Desktop] Durable session file removed (' + reason + '):', p);
    }
  } catch (err) {
    console.warn('[BLASTI Desktop] Could not remove the session file (' + reason + '):', err && err.message);
  }
}

// ─── Embedded Services Shutdown (Task 2-b, sub-task 5) ────────────────────────
// The local API (Hono on :3080), the realtime socket, the file-sync worker,
// the LAN beacon and the sync engine all run INSIDE this Electron main
// process — they die with the process ONLY if the process actually exits.
// Historically the app stayed alive after the window closed (hide-to-tray +
// the tray/LAN keep-alive in window-all-closed), so the local API kept
// serving after the user "closed the app". shutdownEmbeddedServices() is the
// ONE idempotent teardown called from EVERY exit path (before-quit, quit,
// window-all-closed, SIGINT/SIGTERM, uncaught fatal) — double quits are
// guarded by _embeddedShutdownDone.
let _embeddedShutdownDone = false;

function shutdownEmbeddedServices(reason) {
  if (_embeddedShutdownDone) return;
  _embeddedShutdownDone = true;
  console.log('[BLASTI Desktop] Shutting down embedded services (' + (reason || 'quit') + ')');

  // 1. Tell the renderer to purge non-persisted (non remember-me) session
  //    state while it can still run JS. Best-effort: the window may already
  //    be gone; the boot purge (auth-storage.enforcePersistencePolicyAtBoot)
  //    and the file purge below are the backstops.
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app:quitting', { reason: reason || 'quit' });
    }
  } catch { /* window gone */ }

  // 2. Stop the cloud sync engine (timers, socket, watchdog).
  try {
    const syncService = require('./local-api/sync-service');
    if (typeof syncService.stopSync === 'function') syncService.stopSync();
  } catch (err) {
    console.warn('[BLASTI Desktop] Sync engine stop failed (non-fatal):', err && err.message);
  }

  // 3. Stop the embedded local API: closes the realtime socket server, the
  //    HTTP server (:3080), the file-sync worker and disconnects the DB.
  try {
    const localApi = require('./local-api/index');
    if (typeof localApi.stopLocalApi === 'function') localApi.stopLocalApi();
  } catch (err) {
    console.warn('[BLASTI Desktop] Local API stop failed (non-fatal):', err && err.message);
  }

  // 4. LAN discovery beacon.
  try { stopLanBeacon(); } catch { /* not started */ }

  // 5. Purge non-persisted session material:
  //    - an ephemeral (non remember-me) login must never leave the durable
  //      auth file behind;
  //    - a remember-me login keeps its file BY DESIGN (that is the feature).
  if (_ephemeralSessionActive) {
    purgeDurableAuthFile('ephemeral session purge on shutdown');
  }

  console.log('[BLASTI Desktop] Embedded services stopped');
}

// Windows: belt-and-braces tree-kill for the (in-process) local API. Today
// the API shares this process, so the OS reaping this process kills it; if a
// future build spawns the API as a CHILD process, _blastiChildPids lets the
// same shutdown path taskkill the whole tree (/T) so nothing can outlive the
// app holding :3080.
const _blastiChildPids = [];
function registerBlastiChildPid(pid) {
  if (typeof pid === 'number' && pid > 0 && _blastiChildPids.indexOf(pid) === -1) {
    _blastiChildPids.push(pid);
  }
}
function killBlastiChildProcessTree() {
  if (process.platform !== 'win32') {
    for (const pid of _blastiChildPids) {
      try { process.kill(-pid); } catch { /* not a group leader / already gone */ }
    }
    return;
  }
  for (const pid of _blastiChildPids) {
    try {
      // /T = tree (children too), /F = force. taskkill is always on PATH.
      require('child_process').execSync('taskkill /PID ' + pid + ' /T /F', { stdio: 'ignore' });
      console.log('[BLASTI Desktop] taskkill tree for child pid', pid);
    } catch { /* already exited */ }
    // Task 2-b-1: taskkill needs the process name/enumeration to work; a child
    // spawned with { detached: true } became a PROCESS GROUP LEADER, and
    // process.kill(-pid) signals the whole group directly. Best-effort: if the
    // group is already gone (taskkill above succeeded) this throws and is
    // ignored — both paths together cover normal AND detached children.
    try { process.kill(-pid); } catch { /* not a group leader / already gone */ }
  }
}

// Task 2-b-1: absolute last-resort teardown hook. 'exit' fires on EVERY way
// the process can die (normal quit, process.exit, signal-after-teardown) —
// including the hard-quit backstop below — so the child-tree kill runs even
// on exit paths that bypass the Electron lifecycle events.
process.on('exit', () => {
  try { killBlastiChildProcessTree(); } catch { /* exit must never throw */ }
});

// ─── Process Keep-Alive ─────────────────────────────────────────────────────────
// Prevent premature exit when running through bun run --filter or other process managers.
// Without this, bun may consider the process "done" when the synchronous portion completes,
// even though the Electron event loop (timers, HTTP server, Socket.IO) should keep it alive.
// This timer is a safety net — it should never fire because Electron's own event loop
// keeps the process alive via the HTTP server (port 3080), Socket.IO, and discovery beacon.
const _keepAlive = setInterval(() => {
  // Intentionally empty — keeps the Node.js event loop alive as a safety net
}, 60000);
process.on('before-quit', () => clearInterval(_keepAlive));
process.on('exit', () => clearInterval(_keepAlive));

// ─── LAN Discovery Helpers ────────────────────────────────────────────────────

/**
 * Get the first non-internal IPv4 address of this machine.
 * Used by the UDP beacon and the /api/discover endpoint.
 */
// 0.6.127 perf — os.networkInterfaces() is a slow OS syscall (Windows
// GetAdaptersAddresses especially). The beacon used to call getLocalIP() 2×
// + getBeaconBroadcastAddresses() 1× per 3s tick (≈6 sweeps/3s forever).
// Cache the answers for 60s — adapters do not churn faster than that in
// normal operation, and a stale IP for ≤60s after a network change is
// invisible to discovery (beacons refresh immediately after).
let _lanInterfacesCache = { ip: null, targets: null, at: 0 };
function getLanInterfacesCached() {
  const now = Date.now();
  if (_lanInterfacesCache.targets && (now - _lanInterfacesCache.at) < 60_000) {
    return _lanInterfacesCache;
  }
  const os = require('os');
  const interfaces = os.networkInterfaces();
  let ip = '0.0.0.0';
  const targets = new Set(['255.255.255.255']);
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      if (ip === '0.0.0.0') ip = iface.address;
      if (iface.broadcast) targets.add(iface.broadcast);
    }
  }
  _lanInterfacesCache = { ip, targets: Array.from(targets), at: now };
  return _lanInterfacesCache;
}

function getLocalIP() {
  return getLanInterfacesCached().ip;
}

/**
 * Get a human-friendly display name for this machine.
 * Uses os.hostname() which returns the computer name on all platforms.
 * On Windows: "DESKTOP-ABC123" or a custom PC name.
 * On Mac: "Johns-MacBook-Pro.local".
 * On Linux: the configured hostname.
 *
 * Falls back to "BLASTI Desktop" if hostname is empty or generic.
 */
function getMachineDisplayName() {
  const os = require('os');
  let hostname = os.hostname();

  // Fallback if hostname is empty or just "localhost"
  if (!hostname || hostname === 'localhost' || hostname === '127.0.0.1') {
    hostname = 'BLASTI Desktop';
  }

  // Strip ".local" suffix on macOS for cleaner display
  if (hostname.endsWith('.local')) {
    hostname = hostname.slice(0, -6);
  }

  return hostname;
}

/**
 * Get the network interface name associated with the local IP.
 * E.g., "Wi-Fi", "Ethernet", "en0" — helps users identify which network.
 */
function getNetworkInterfaceName() {
  const os = require('os');
  const interfaces = os.networkInterfaces();
  const localIP = getLocalIP();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal && iface.address === localIP) {
        return name;
      }
    }
  }
  return null;
}

// ─── LAN Discovery Beacon (Task 2-b) ────────────────────────────────────────
// Broadcasts a small JSON payload every 3s on UDP :3081 (255.255.255.255 and
// each interface's subnet broadcast address):
//     { service:'blasti-local', name, hostname, lanIp, httpPort }
// The discovery scanner (apps/desktop/local-api/lib/discovery-scanner.js,
// phase 'beacon') consumes these and surfaces the machine as a high-
// confidence BLASTI device — this is what lets kiosk shells / other desktops
// find this machine without a port scan. Runs ONLY in LAN mode; every step
// is guarded so a UDP failure can never affect the app.
// 0.6.118 — the beacon port comes from the canonical LAN port registry
// (local-api/lib/lan-ports.js — predetermined discovery/communication/listen
// ports for pc-pc and pc-kiosk).
const { BLASTI_LAN_PORTS } = require('./local-api/lib/lan-ports');
const BEACON_PORT = BLASTI_LAN_PORTS.UDP_BEACON;
const BEACON_INTERVAL_MS = 3000;
let beaconSocket = null;
let beaconInterval = null;
// 0.6.96 — the beacon/mDNS identity FOLLOWS the app's display mode. When the
// TV/kiosk window opens, this machine announces itself as a KIOSK (so the
// Device Manager on another device shows a kiosk card and can send a pairing
// request), not as a desktop.
let beaconIdentityMode = 'desktop';
// 0.6.99 — the device surface's SELF-ANNOUNCED fingerprint (the webapp's
// stable uid, pushed over IPC when a kiosk/TV surface mounts). The beacon
// carries it as `uid` so pairing-by-identity matches the row the kiosk
// actually registered with — THE fix for "pairing request never reaches the
// kiosk" (the manager used to pair the instanceId-only orphan instead).
let deviceSurfaceIdentity = null;

ipcMain.on('device-surface:identity', (_event, identity) => {
  try {
    if (!identity || typeof identity !== 'object') {
      deviceSurfaceIdentity = null;
      return;
    }
    const uid = typeof identity.uid === 'string' && identity.uid.trim()
      ? identity.uid.trim().slice(0, 64)
      : '';
    const mode = identity.mode === 'kiosk' || identity.mode === 'tv' ? String(identity.mode) : '';
    deviceSurfaceIdentity = uid ? { uid, mode } : null;
    // 0.6.99 — the mDNS TXT advertises the same uid (_blasti-kiosk/_blasti-desktop
    // answer set) so scan cards from BOTH discovery transports match the row the
    // kiosk registered with.
    try {
      const scannerLib = require('./local-api/lib/discovery-scanner');
      if (typeof scannerLib.setBlastiMdnsIdentity === 'function') {
        scannerLib.setBlastiMdnsIdentity({ uid: uid || undefined, surfaceMode: mode || undefined });
      }
    } catch { /* mDNS identity is best-effort */ }
    console.log(`[BLASTI Desktop] device-surface identity reported (uid=${uid ? uid.slice(0, 8) + '…' : '∅'}, mode=${mode || '∅'})`);
  } catch { /* identity is best-effort */ }
});

function setLanBeaconMode(mode) {
  beaconIdentityMode = mode === 'kiosk' ? 'kiosk' : 'desktop';
  try {
    const scannerLib = require('./local-api/lib/discovery-scanner');
    if (typeof scannerLib.setBlastiMdnsIdentity === 'function') {
      // mDNS TXT now advertises the same mode (_blasti-kiosk/_blasti-desktop).
      scannerLib.setBlastiMdnsIdentity({ mode: beaconIdentityMode, deviceType: beaconIdentityMode });
    }
  } catch { /* mDNS identity is best-effort */ }
  console.log(`[BLASTI Desktop] LAN beacon identity mode → ${beaconIdentityMode}`);
}

// ─── Windows Firewall self-heal (0.6.86) ────────────────────────────────────
// LAN mode binds 0.0.0.0:3080 and broadcasts UDP :3081, but Windows Defender
// Firewall blocks INBOUND connections by default — kiosks, tablets, print
// clients and peer desktops got connection-refused/timeout even though the
// local API was perfectly healthy. That single block was behind most of the
// "kiosk cannot connect via discovery OR branch code", "no printer can be
// linked" and "computers cannot be linked for multi-window" reports. The
// NSIS installer adds a program rule when it runs elevated; this runtime
// pass catches per-user installs (no elevation) with ONE opt-in prompt.
const FIREWALL_RULE_NAME = 'BLASTI Desktop (LAN)';
let firewallCheckDone = false;

function ensureWindowsFirewallRules() {
  if (process.platform !== 'win32' || firewallCheckDone) return;
  firewallCheckDone = true;
  const exePath = String(process.execPath || '');
  // Never firewall-touch the unpackaged electron binary in dev.
  if (!exePath || /electron\.exe$/i.test(exePath)) return;

  const { execFile, spawn } = require('child_process');
  const runNetsh = (args, timeoutMs = 8000) => new Promise((resolve) => {
    try {
      execFile('netsh', args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        resolve({ err, stdout: String(stdout || '') });
      });
    } catch (e) { resolve({ err: e, stdout: '' }); }
  });

  (async () => {
    try {
      // 1) Rule already present? (elevated installer path or a previous run)
      const probe = await runNetsh(['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`]);
      if (!probe.err && /Rule Name:/i.test(probe.stdout)) {
        console.log('[BLASTI Desktop] Windows firewall rule already present — LAN inbound allowed');
        return;
      }
      // 2) Silent add (works when this process already runs elevated).
      const added = await runNetsh(['advfirewall', 'firewall', 'add', 'rule', `name=${FIREWALL_RULE_NAME}`,
        'dir=in', 'action=allow', `program=${exePath}`, 'enable=yes', 'profile=any']);
      if (!added.err && /Ok\./i.test(added.stdout)) {
        console.log('[BLASTI Desktop] Windows firewall rule added silently (elevated context)');
        return;
      }
      // 3) Non-elevated → ONE opt-in dialog, then an elevated batch add.
      //    The command goes through a temp .cmd file to avoid nested-quote
      //    loss between Start-Process ArgumentList and the spaced exe path.
      const { dialog } = require('electron');
      const wantsIt = await dialog.showMessageBox({
        type: 'question',
        buttons: [shellT('نعم', 'Oui', 'Yes'), shellT('لا', 'Non', 'No')],
        defaultId: 0,
        cancelId: 1,
        title: shellT('BLASTI — اتصالات الأجهزة', 'BLASTI — connexions d’appareils', 'BLASTI — device connections'),
        message: shellT('هل تسمح للأجهزة الأخرى على هذه الشبكة بالاتصال بـ BLASTI؟', 'Autoriser les autres appareils de ce réseau à se connecter à BLASTI ?', 'Allow other devices on this network to connect to BLASTI?'),
        detail: shellT('تحتاج الأجهزة اللوحية (الكيوسك) والطابعات وأجهزة BLASTI المرتبطة وصولاً وارداً إلى هذا الحاسوب (منفذ API المحلي 3080 + منارة الاكتشاف 3081). قد يطلب ويندوز موافقة المدير مرة واحدة.', 'Les tablettes kiosques, imprimantes et ordinateurs BLASTI liés ont besoin d’un accès entrant vers ce PC (port API local 3080 + balise de découverte 3081). Windows peut demander une approbation administrateur une seule fois.', 'Kiosk tablets, printers and linked BLASTI computers need inbound access to this PC (local API port 3080 + discovery beacon 3081). Windows may ask for an administrator approval once.'),
      });
      if (wantsIt.response !== 0) {
        console.log('[BLASTI Desktop] Firewall rule declined by the user — LAN devices may stay unreachable');
        return;
      }
      const os = require('os');
      const fs = require('fs');
      const path = require('path');
      const scriptPath = path.join(os.tmpdir(), 'blasti-firewall.cmd');
      fs.writeFileSync(scriptPath,
        `@echo off\r\nnetsh advfirewall firewall add rule name="${FIREWALL_RULE_NAME}" dir=in action=allow program="${exePath}" enable=yes profile=any\r\n`,
        'utf8');
      spawn('powershell.exe', ['-NoProfile', '-Command',
        `Start-Process -FilePath '${scriptPath}' -Verb RunAs -WindowStyle Hidden`],
        { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      console.log('[BLASTI Desktop] Elevated firewall rule add requested (UAC)');
      // Verify once after a grace period — purely informational.
      setTimeout(async () => {
        try {
          const recheck = await runNetsh(['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`]);
          console.log(recheck.err || !/Rule Name:/i.test(recheck.stdout)
            ? '[BLASTI Desktop] Firewall rule still absent after elevation attempt'
            : '[BLASTI Desktop] Firewall rule confirmed — LAN devices can now connect');
        } catch { /* non-fatal */ }
      }, 15000);
    } catch (err) {
      console.warn('[BLASTI Desktop] Firewall self-heal failed (non-fatal):', err && err.message);
    }
  })();
}

/** Build the beacon payload (mirrors the /api/discover beacon identity). */
// 0.6.100 — CASCADE DISCOVERY: the USB peripherals (printers) attached to this
// machine ride EVERY beacon, so a scan launched on ANY branch device (not the
// host, not the master) still discovers the branch's shared printer. The
// enumeration is OS-slow, so it is refreshed on a timer into a module var.
let beaconPeripherals = []
let beaconPeripheralsTimer = null
function refreshBeaconPeripherals() {
  try {
    const scanner = require('./local-api/lib/discovery-scanner')
    if (typeof scanner.getLocalPeripheralsCached === 'function') {
      Promise.resolve(scanner.getLocalPeripheralsCached())
        .then((items) => { if (Array.isArray(items)) beaconPeripherals = items })
        .catch(() => { /* keep last known */ })
    }
  } catch { /* scanner unavailable (loopback dev) — stays empty */ }
}

function buildBeaconPayload() {
  // R-21F: merge the offline-authority fields (role/term/specScore/instance/
  // agency) so peer desktops can run the election off beacons alone. The
  // local-api's lan-authority module fills these once it boots; before that
  // (and on any error) the beacon stays exactly the historic identity payload.
  let extras = {};
  try { extras = require('./local-api/lib/lan-authority').publicBeaconExtras() || {}; } catch { extras = {}; }
  // 0.6.96 — the BLASTI app is RESPONSIBLE for sharing its device information
  // (user requirement): type, name, platform and IP ride on every beacon so
  // receivers TRUST self-announced fields instead of fingerprint-guessing.
  return JSON.stringify({
    service: 'blasti-local',
    name: getMachineDisplayName(),
    hostname: getMachineDisplayName(),
    lanIp: getLocalIP(),
    ip: getLocalIP(),
    httpPort: BLASTI_LAN_PORTS.HTTP_API,
    // 0.6.78 — identity fields the Device Manager surfaces directly
    appVersion: (() => { try { return app.getVersion() } catch { return '' } })(),
    mode: beaconIdentityMode,
    // 0.6.96 — shared device info (type + platform)
    deviceType: beaconIdentityMode === 'kiosk' ? 'kiosk' : 'desktop',
    platform: process.platform,
    // 0.6.100 — shared USB peripherals (cascade discovery / shared printer)
    peripherals: beaconPeripherals,
    ...extras,
    // 0.6.99 — the device surface's self-announced fingerprint LAST so the
    // lan-authority extras cannot shadow it. The kiosk's discover-register
    // uses the exact same id → pairing-by-identity lands on the REGISTERED
    // row and the request finally reaches the waiting kiosk.
    uid: (deviceSurfaceIdentity && deviceSurfaceIdentity.uid) || '',
    surfaceMode: (deviceSurfaceIdentity && deviceSurfaceIdentity.mode) || '',
  });
}

/** All broadcast addresses worth announcing on (subnets + global broadcast). */
function getBeaconBroadcastAddresses() {
  return getLanInterfacesCached().targets;
}

function startLanBeacon() {
  if (beaconSocket || beaconInterval) return; // already running
  let lanMode = false;
  try { lanMode = require('./local-api/lib/lan-origin').resolveLanBind().lan; } catch { lanMode = false; }
  if (!lanMode) {
    console.log('[BLASTI Desktop] Discovery beacon not started (loopback bind — kiosks cannot reach this host)');
    return;
  }
  // 0.6.86 — make sure Windows actually LETS other devices reach this host.
  ensureWindowsFirewallRules();
  try {
    const dgram = require('dgram');
    beaconSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    beaconSocket.on('error', () => { /* best-effort — keep broadcasting */ });
    beaconSocket.bind(() => {
      try { beaconSocket.setBroadcast(true); } catch { /* ignore */ }
    });
    beaconInterval = setInterval(() => {
      try {
        const payload = Buffer.from(buildBeaconPayload());
        for (const target of getBeaconBroadcastAddresses()) {
          try {
            beaconSocket.send(payload, 0, payload.length, BEACON_PORT, target, () => {});
          } catch { /* skip dead broadcast target */ }
        }
      } catch { /* non-fatal */ }
    }, BEACON_INTERVAL_MS);
    // 0.6.100 — keep the shared-peripherals list fresh (OS enumeration is
    // slow; 2min refresh is plenty for a printer being plugged/unplugged).
    refreshBeaconPeripherals();
    if (beaconPeripheralsTimer) clearInterval(beaconPeripheralsTimer);
    beaconPeripheralsTimer = setInterval(refreshBeaconPeripherals, 120_000);
    if (beaconPeripheralsTimer.unref) beaconPeripheralsTimer.unref();
    // Send one immediately so a fresh kiosk finds us within seconds.
    setImmediate(() => {
      try {
        const payload = Buffer.from(buildBeaconPayload());
        beaconSocket.send(payload, 0, payload.length, BEACON_PORT, '255.255.255.255', () => {});
      } catch { /* non-fatal */ }
    });
    console.log(`[BLASTI Desktop] LAN discovery beacon broadcasting on UDP :${BEACON_PORT} every ${BEACON_INTERVAL_MS / 1000}s`);
  } catch (err) {
    console.warn('[BLASTI Desktop] Discovery beacon unavailable (non-fatal):', err && err.message);
    stopLanBeacon();
  }
}

function stopLanBeacon() {
  if (beaconInterval) { clearInterval(beaconInterval); beaconInterval = null; }
  if (beaconPeripheralsTimer) { clearInterval(beaconPeripheralsTimer); beaconPeripheralsTimer = null; }
  if (beaconSocket) {
    try { beaconSocket.close(); } catch { /* already closed */ }
    beaconSocket = null;
  }
}

// ─── TV board snapshot capture (0.6.96) ─────────────────────────────────────
// DLNA / Chromecast / Roku renderers can only display MEDIA — not a web page.
// This provider renders the agency's TV board in a hidden offscreen window,
// captures it as JPEG and hands the buffer to the local API's cast-service,
// which pushes it to the TV (http://<lan-ip>:3080/.../cast/snapshot.jpg).
let snapshotWindow = null;
let snapshotInFlight = null;

async function captureBoardSnapshot(url) {
  const { BrowserWindow } = require('electron');
  if (!BrowserWindow) return null;
  // Serialize: one capture at a time (a second cast request reuses the result).
  if (snapshotInFlight) return snapshotInFlight;
  snapshotInFlight = (async () => {
    try {
      if (!snapshotWindow || snapshotWindow.isDestroyed()) {
        snapshotWindow = new BrowserWindow({
          show: false,
          // 0.6.127 perf — was 1920×1080: the snapshot loop re-renders the
          // ENTIRE TV board every 45s during cast sessions, and a full-HD
          // offscreen render in the SAME process as the visible window stole
          // compositing time → navigation jank. 1280×720 is far more than a
          // compressed JPEG pushed to a TV needs (renderers downscale it to
          // their panel anyway).
          width: 1280,
          height: 720,
          x: -32000,
          y: -32000,
          webPreferences: {
            offscreen: true,
            backgroundThrottling: false,
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
        snapshotWindow.setMenuBarVisibility(false);
      }
      await snapshotWindow.loadURL(String(url || `${DEV_URL}/?mode=device&type=TV`));
      // Let the board register/fetch its first queue-status payload.
      await new Promise((r) => setTimeout(r, 4000));
      const image = await snapshotWindow.webContents.capturePage();
      if (!image || image.isEmpty()) return null;
      const jpeg = image.toJPEG(85);
      return jpeg && jpeg.length > 0 ? jpeg : null;
    } catch (err) {
      console.warn('[BLASTI Desktop] Board snapshot capture failed (non-fatal):', err && err.message);
      return null;
    } finally {
      snapshotInFlight = null;
    }
  })();
  return snapshotInFlight;
}

// Register the provider with the local API's cast service (no-op until the
// first DLNA/Chromecast/Roku cast actually needs a snapshot).
try {
  require('./local-api/lib/cast-service').setSnapshotProvider(captureBoardSnapshot, 'electron-offscreen');
} catch { /* provider registration is best-effort */ }

// ─── Single Instance Lock ─────────────────────────────────────────────────────

// UPDATE-0.6.14 — update-waiter bail-out, BEFORE the single-instance lock.
// The in-app updater spawns a COPY of this executable as a detached "waiter"
// (`blasti.exe --blasti-update-waiter <oldPid> <installer> <appExe> <log>`)
// whose only job is to wait for THIS app to exit, run the NSIS installer
// silently, and relaunch the freshly installed build. The waiter must never
// touch the single-instance lock (the real app may still be running), never
// create windows, and never start the local API — it is pure Node scripting
// inside Electron: no cmd.exe, no PowerShell, nothing an antivirus can
// heuristically block between "app closed" and "installer ran".
const UPDATE_WAITER_ARGS = (() => {
  try {
    const idx = process.argv.indexOf('--blasti-update-waiter');
    if (idx === -1) return null;
    const rest = process.argv.slice(idx + 1);
    const [oldPid, installer, appExe, logFile] = rest;
    if (!installer || !appExe) return null;
    return {
      oldPid: parseInt(oldPid, 10) || 0,
      installer,
      appExe,
      logFile: logFile || '',
    };
  } catch { return null; }
})();

/**
 * UPDATE-0.6.14 — the waiter entry point, dispatched BEFORE the single-
 * instance lock / any window / the local API. Pure Node: wait for the app
 * process to exit → run the NSIS installer with /S → wait for the installer
 * → relaunch the app → log every step to install-log.txt (same file the
 * PowerShell leg used, so field diagnostics stay in one place).
 *
 * MUST live before (outside) the main-app `else` bail-out block — the waiter
 * branch never executes that block.
 */
function runUpdateWaiterMode(w) {
  const cp = require('child_process');
  // UPDATE-0.6.56 — FIRST BREATH: prove the mirrored runtime actually booted.
  // Written before anything else; the launcher polls this file (matching pid +
  // fresh timestamp) instead of trusting a 900ms pid probe, which both an AV
  // kill and a missing-runtime crash defeated silently.
  try {
    const hbDir = w.logFile ? path.dirname(w.logFile) : app.getPath('userData');
    if (hbDir) {
      fs.mkdirSync(hbDir, { recursive: true });
      fs.writeFileSync(path.join(hbDir, 'waiter-heartbeat.json'), JSON.stringify({
        pid: process.pid,
        installer: w.installer,
        startedAt: Date.now(),
        version: app.getVersion(),
      }));
    }
  } catch { /* launcher falls back to pid probing */ }
  const appendLog = (msg) => {
    console.log(`[BLASTI update-waiter] ${msg}`);
    if (!w.logFile) return;
    try { fs.appendFileSync(w.logFile, `['${new Date().toISOString()}'] ${msg}\n`); } catch { /* best effort */ }
  };
  appendLog(`waiter started (pid ${process.pid}) — waiting for app pid ${w.oldPid} to exit before running ${path.basename(w.installer)}`);

  const relaunch = () => {
    try {
      const c = cp.spawn(w.appExe, [], { detached: true, stdio: 'ignore', windowsHide: true });
      c.unref();
      appendLog('app relaunched');
    } catch (err) {
      appendLog('relaunch failed: ' + (err && err.message));
    }
    // Give the log a beat to flush, then leave (the waiter must not hold
    // anything open — the installer may still be finishing its cleanup).
    setTimeout(() => { try { app.exit(0); } catch { process.exit(0); } }, 300);
  };

  // UPDATE-0.6.57 — a spawn failure or a nonzero NSIS exit at install moment
  // is RETRIED (up to 4 attempts, 5s apart) before the waiter gives up and
  // relaunches the OLD app: endpoint AV suites regularly hold the freshly
  // written installer (or the target files) right after the app exits, and
  // the old one-shot flow surfaced that as a silent "update did nothing".
  const runInstaller = (attempt) => {
    const tryNo = attempt || 1;
    if (!fs.existsSync(w.installer)) {
      appendLog('installer file missing — nothing to do');
      setTimeout(() => { try { app.exit(1); } catch { process.exit(1); } }, 300);
      return;
    }
    appendLog(`app exited — running installer /S (attempt ${tryNo}/4)`);
    let child;
    try {
      child = cp.spawn(w.installer, ['/S'], { stdio: 'ignore', windowsHide: true });
    } catch (err) {
      appendLog(`installer spawn failed (attempt ${tryNo}/4): ` + (err && err.message));
      if (tryNo < 4) return setTimeout(() => runInstaller(tryNo + 1), 5000);
      relaunch();
      return;
    }
    // Hard ceiling: a wedged installer must not keep the app closed forever —
    // after 20 minutes relaunch whatever is installed.
    const timer = setTimeout(() => {
      appendLog('installer timeout (20 min) — relaunching');
      relaunch();
    }, 20 * 60 * 1000);
    let decided = false; // 'error' and 'exit' must never both act
    child.on('exit', (code) => {
      if (decided) return;
      decided = true;
      clearTimeout(timer);
      const codeStr = code === null || code === undefined ? 'n/a' : String(code);
      appendLog(`installer finished (exit ${codeStr})`);
      if (code && tryNo < 4) {
        appendLog(`installer exit ${codeStr} nonzero — retrying in 5s (AV/target file lock suspected)`);
        return setTimeout(() => runInstaller(tryNo + 1), 5000);
      }
      relaunch();
    });
    child.on('error', (err) => {
      if (decided) return;
      decided = true;
      clearTimeout(timer);
      appendLog(`installer error (attempt ${tryNo}/4): ` + (err && err.message));
      if (tryNo < 4) return setTimeout(() => runInstaller(tryNo + 1), 5000);
      relaunch();
    });
  };

  // Poll for the old process to fully exit (releases every file lock), up to
  // 30s; proceed anyway afterwards — the NSIS script closes a still-running
  // app in silent mode on its own. `process.kill(pid, 0)` THROWS when the
  // process is gone, so "probe succeeded" ⇔ still alive.
  let waitedMs = 0;
  const probe = () => {
    let alive = false;
    try { process.kill(w.oldPid, 0); alive = true; } catch { alive = false; }
    return alive;
  };
  const pollLoop = () => {
    if (!probe()) {
      runInstaller();
      return;
    }
    if (waitedMs >= 30000) {
      appendLog('app still running after 30s — proceeding (NSIS closes it in silent mode)');
      runInstaller();
      return;
    }
    waitedMs += 500;
    setTimeout(pollLoop, 500);
  };
  if (w.oldPid > 0) pollLoop();
  else runInstaller();
}

if (UPDATE_WAITER_ARGS) {
  runUpdateWaiterMode(UPDATE_WAITER_ARGS);
} else {

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  // Task 42: a second launch usually just means "the app is in the tray —
  // show its window" (the running instance restores its window through its
  // second-instance handler and this process quits silently). BUT when the
  // ALREADY-RUNNING instance is an OLDER BUILD (e.g. left in the tray across
  // an app update), silently quitting makes the user believe they just
  // launched the NEW build while they keep testing the OLD one — the exact
  // "rebuilt but the old bug is still there" loop reported repeatedly for the
  // desktop branch list. Detect the running instance's build identity via its
  // local API health endpoint and warn LOUDLY when it is stale/old.
  // (Node http — Electron's net module is only usable after the ready event;
  // dialog.showErrorBox is explicitly safe before ready.)
  ;(async () => {
    // Task 49: the running instance's local API may still be STARTING (e.g. a
    // double-launch right after install) — probe up to 5 times before
    // concluding that the lock holder is a frozen/zombie process.
    const probeHealth = () => new Promise((resolve) => {
      try {
        const http = require('http');
        const req = http.get('http://127.0.0.1:3080/api/health', { timeout: 1500 }, (res) => {
          let body = '';
          res.on('data', (ch) => { body += ch.toString(); });
          res.on('end', () => {
            try {
              const j = JSON.parse(body);
              // mode:'local' is the cross-version BLASTI local-API fingerprint
              // (older builds return { status, mode, uptime, dbReady } with no
              // service/version — the absence of a version IS the staleness
              // signal, so resolve the parsed body whenever mode==='local').
              resolve(j && j.mode === 'local' ? j : null);
            } catch { resolve(null); }
          });
        });
        req.on('timeout', () => { try { req.destroy(); } catch { /* */ } resolve(null); });
        req.on('error', () => resolve(null));
      } catch { resolve(null); }
    });

    try {
      let running = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        running = await probeHealth();
        if (running) break;
        await new Promise((r) => setTimeout(r, 500));
      }

      const myVersion = app.getVersion();
      const runningVersion = running && typeof running.version === 'string' ? running.version : null;
      const compareVersions = (a, b) => {
        const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
        const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          const d = (pa[i] || 0) - (pb[i] || 0);
          if (d !== 0) return d;
        }
        return 0;
      };
      const staleRunning = !!running && (!runningVersion || compareVersions(runningVersion, myVersion) < 0);

      if (staleRunning) {
        console.warn(`[BLASTI Desktop] Second launch aborted — an ${runningVersion ? 'OLDER (v' + runningVersion + ')' : 'STALE/UNIDENTIFIED'} BLASTI instance still owns the workspace (local API on :3080). The user must exit it fully (tray → Exit / Task Manager) before the new build can run.`);
        try {
          dialog.showErrorBox(
            'BLASTI — a previous instance is still running',
            'An older BLASTI instance is still running in the background and owns the local workspace, so the updated app cannot start.\n\n' +
              'Exit it completely: right-click the BLASTI icon in the system tray (near the clock) → Exit — or open Task Manager and end any running BLASTI process. Then launch the app again.\n\n' +
              '—\nنسخة قديمة من BLASTI لا تزال تعمل في الخلفية وتحجز مساحة العمل المحلية، لذا لا يمكن تشغيل النسخة المحدّثة.\n\n' +
              'أغلقها تمامًا: انقر بزر الفأرة الأيمن على أيقونة BLASTI بجوار الساعة → Exit، أو من مدير المهام أنهِ أي عملية BLASTI، ثم شغّل التطبيق من جديد.'
          );
        } catch { /* dialog unavailable — still quit below */ }
      } else if (!running) {
        // Task 49: the single-instance lock is taken but NO healthy BLASTI
        // local API answered after ~5 probes — a frozen/zombie BLASTI process
        // (hung before its API started) holds the lock. Quitting silently here
        // made the app appear as "running in Task Manager but never opens".
        console.warn('[BLASTI Desktop] Second launch aborted — the lock is held by a FROZEN instance (no healthy local API on :3080).');
        try {
          dialog.showErrorBox(
            'BLASTI — a frozen instance is blocking startup',
            'A BLASTI process is already running but is not responding, so a new window cannot open.\n\n' +
              'Fix: open Task Manager (Ctrl+Shift+Esc) → find every BLASTI process → End task for each one. Then launch BLASTI again.\n\n' +
              '—\nهناك عملية BLASTI مجمدة تعمل حاليًا وتمنع فتح نافذة جديدة.\n' +
              'الحل: افتح مدير المهام (Ctrl+Shift+Esc) → ابحث عن كل عمليات BLASTI → اختر End task لكل منها، ثم شغّل BLASTI من جديد.'
          );
        } catch { /* dialog unavailable — still quit below */ }
      } else {
        console.log('[BLASTI Desktop] Second instance detected — the running instance will show its window (running identity: ' + (running ? (runningVersion ? 'v' + runningVersion : 'old-shape health') : 'not up yet') + ', this launcher: v' + myVersion + ')');
      }
    } finally {
      app.quit();
    }
  })();
} else {
  app.on('second-instance', (_event, commandLine) => {
    // Task 49: the window may be HIDDEN (close → tray) or MINIMIZED.
    // .focus() alone does NOT reveal a hidden window and .restore() alone does
    // not raise it — that combination made the app look like "running in Task
    // Manager but never opens". Always restore → show → focus; recreate the
    // window entirely if it no longer exists.
    if (!mainWindow || mainWindow.isDestroyed()) {
      try { createWindow(); } catch (err) {
        console.error('[BLASTI Desktop] Failed to recreate window on second-instance:', err && err.message);
      }
    } else {
      try {
        if (mainWindow.isMinimized()) mainWindow.restore();
        if (!mainWindow.isVisible()) mainWindow.show();
        mainWindow.focus();
      } catch (err) {
        console.warn('[BLASTI Desktop] Could not reveal window on second-instance:', err && err.message);
      }
    }

    // Parse deep link from second-instance command line
    const url = commandLine.find((arg) => arg.startsWith(`${PROTOCOL}://`));
    if (url && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('deep-link', url);
    }
  });
}

// ─── Offline HTML Fallback ────────────────────────────────────────────────────

const OFFLINE_HTML = `<!DOCTYPE html>
<html lang="en" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>BLASTI — غير متصل</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans Arabic', Roboto, sans-serif;
      background: #f9fafb;
      color: #374151;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 2rem;
      direction: rtl;
    }
    .container { text-align: center; max-width: 420px; }
    .icon { font-size: 4rem; margin-bottom: 1rem; }
    h1 { font-size: 1.5rem; font-weight: 700; margin-bottom: 0.5rem; color: #111827; }
    p { font-size: 0.95rem; line-height: 1.6; color: #6b7280; margin-bottom: 1.5rem; }
    .url { font-size: 0.8rem; color: #9ca3af; word-break: break-all; margin-bottom: 1.5rem; direction: ltr; }
    button {
      background: #48C9B0;
      color: #fff;
      border: none;
      padding: 0.65rem 1.5rem;
      border-radius: 8px;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.2s;
    }
    button:hover { background: #3bae99; }
  </style>
</head>
<body>
  <div class="container">
    <div class="icon">📡</div>
    <h1>غير متصل بالإنترنت</h1>
    <p>لا يمكن الوصول إلى الخادم حالياً. يرجى التحقق من اتصال الإنترنت والمحاولة مرة أخرى.</p>
    <div class="url" id="target-url"></div>
    <button onclick="retry()">إعادة المحاولة</button>
  </div>
  <script>
    // contextIsolation is true — use window.electronAPI exposed by preload
    const targetUrl = '${isDev ? DEV_URL : PROD_URL}';
    document.getElementById('target-url').textContent = targetUrl;
    function retry() {
      if (window.electronAPI && window.electronAPI.retryOffline) {
        window.electronAPI.retryOffline();
      } else {
        window.location.reload();
      }
    }
    // Auto-retry every 15 seconds
    setInterval(retry, 15000);
  </script>
</body>
</html>`;

// ─── Content Security Policy ──────────────────────────────────────────────────

function setCSP() {
  // 0.6.87 — ORIGIN-SCOPED injection (root fix for the "raw-HTML payment
  // page"). The header used to be added to EVERY response on the default
  // session — including the in-app PAYMENT window's hosted Chargily
  // checkout. The gateway's main document received OUR policy
  // (default-src 'self' / style-src 'self' …) instead of (or intersected
  // with) its own, so every stylesheet/script/font it loads from its CDNs
  // was blocked and the checkout painted as RAW UNSTYLED HTML. A
  // response-header policy is only meaningful for pages WE serve, so it is
  // now injected ONLY for the app's own origins below; foreign documents
  // (chargily.*, anything third-party) pass through with their own headers
  // untouched. The payment window additionally runs on its own
  // 'blasti-payment' partition — this origin scoping keeps ANY OTHER window
  // that renders foreign content equally unaffected.
  const appPageOrigins = new Set();
  const addAppOrigin = (candidate) => {
    try {
      if (candidate && /^https?:\/\//i.test(String(candidate))) {
        appPageOrigins.add(new URL(String(candidate)).origin);
      }
    } catch { /* ignore malformed */ }
  };
  addAppOrigin(PROD_URL);           // embedded local API / bundled SPA
  addAppOrigin('http://127.0.0.1:3080');
  addAppOrigin('http://localhost:3080');
  addAppOrigin(DEV_URL);            // dev server
  addAppOrigin('http://localhost:3000');
  addAppOrigin(CLOUD_BASE_URL);     // cloud SPA (cloud mode)
  addAppOrigin(process.env.NEXTAUTH_URL);
  addAppOrigin('https://blastidz.online');

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    // Task 59: Electron applies onHeadersReceived CSP to data: URLs too.
    // The launch gate (and the offline/error pages) are first-party data:
    // pages that RELY on inline scripts — under the production CSP
    // (script-src 'self') Chromium silently refused to execute the whole
    // gate script, so the packaged app sat on the loading screen forever
    // (empirically proven: with CSP → no loading:ready; without → received).
    // data: pages here are always our own generated HTML — skip the CSP.
    if (details.url.startsWith('data:')) {
      return callback({ responseHeaders: details.responseHeaders });
    }
    // 0.6.87 — foreign documents NEVER receive our policy.
    let isOurPage = false;
    try {
      isOurPage = appPageOrigins.has(new URL(details.url).origin);
    } catch { /* malformed URL — treat as foreign and pass through */ }
    if (!isOurPage) {
      return callback({ responseHeaders: details.responseHeaders });
    }
    const csp = [
      "default-src 'self'",
      // Allow scripts from self and eval (Next.js HMR in dev).
      // Task 59: 'unsafe-inline' is REQUIRED in production too — the Next.js
      // static export embeds its hydration payload as INLINE scripts
      // (self.__next_f.push(...) in out/index.html). Blocking them renders
      // the UI but it never becomes interactive. Static exports cannot use
      // nonce-based CSP (no server), so inline is unavoidable (same choice
      // Capacitor makes for the identical web build on mobile).
      isDev ? "script-src 'self' 'unsafe-eval' 'unsafe-inline'" : "script-src 'self' 'unsafe-inline'",
      // Allow styles from self and inline (needed for styled-components / Tailwind)
      "style-src 'self' 'unsafe-inline'",
      // Allow images from self, data URIs, and blob URIs — PLUS the http
      // origins that serve user-uploaded files:
      //   - the embedded local API (http://127.0.0.1:3080 and
      //     http://localhost:3080) serves uploaded avatars/logos in
      //     local-first mode (localizeFileUrl rewrites stored cloud URLs
      //     to these). Without them every uploaded profile image is
      //     CSP-blocked and the UI shows the generic placeholder forever.
      //   - localhost:3000/3003 cover dev-server and cloud-served files.
      "img-src 'self' data: blob: https: http://127.0.0.1:3080 http://localhost:3080 http://localhost:3000 http://localhost:3003 http://localhost:* http://127.0.0.1:*",
      // Allow fonts from self
      "font-src 'self' data:",
      // Allow connections to self, localhost (dev), 127.0.0.1 (local API),
      // LAN IPs (192.168.x, 10.x, 172.16-31.x), and the production API.
      // Using http: and ws: schemes to allow LAN discovery without listing every IP.
      isDev
        ? "connect-src 'self' http: https: ws: wss:"
        : "connect-src 'self' https: http: ws: wss:",
      // Allow media from self and blob URIs (for camera/audio features)
      "media-src 'self' blob:",
      // Block object/embed/applet
      "object-src 'none'",
    ].join('; ');

    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    });
  });
}

// ─── Tray Setup ───────────────────────────────────────────────────────────────

function createTray() {
  // Task 49: resolve via getAssetPath — inside the installed app the tray icon
  // lives in <resources>/assets (extraResources), NOT inside app.asar.
  const iconPath = getAssetPath('tray-icon.png');
  console.log('[BLASTI Desktop] Tray icon path:', iconPath, fs.existsSync(iconPath) ? '(found)' : '(MISSING)');

  try {
    tray = new Tray(iconPath);
  } catch {
    // If the tray icon doesn't exist, we'll skip tray creation
    // The app will just close normally on window-all-closed
    tray = null;
    return;
  }

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'فتح BLASTI',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    { type: 'separator' },
    {
      label: 'خروج',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setToolTip('BLASTI - بلاصتي');
  tray.setContextMenu(contextMenu);

  tray.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.focus();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
    }
  });
}

// ─── Window Creation ──────────────────────────────────────────────────────────

// Flag to track whether diagnostics have completed and the main app should load
let diagnosticsDone = false;
let diagnosticsAllPassed = false; // true only when ALL checks passed (no errors, no warnings)
let loadingScreenActive = false;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: 'BLASTI - بلاصتي',
    backgroundColor: '#ffffff',
    // Always show immediately for loading screen
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      sandbox: false, // Needed for some IPC patterns
      // Task 65: hand the resolved CLOUD base URL to the renderer WITHOUT a
      // sync IPC roundtrip. The preload script parses this flag out of
      // process.argv and exposes it as window.electronAPI.cloudBaseUrl, so
      // the web bundle's few direct-cloud calls (session healing, browser
      // sync fallback) target the SAME server the main process uses.
      additionalArguments: ['--blasti-cloud-url=' + CLOUD_BASE_URL],
    },
  });

  // Show window immediately for loading screen
  mainWindow.show();
  mainWindow.focus();

  // ── Handle page load failures gracefully ────────────────────────────────
  // When loadURL fails (e.g. dev server not running), show an error page.
  // We use did-fail-load instead of .catch() because Electron destroys
  // the webContents before promise rejection fires in some cases.
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDesc, validatedURL) => {
    // Ignore subresource failures (images, scripts, etc.) — only handle main frame
    if (!event.isMainFrame()) return;
    // Ignore aborts (user navigation cancel) and -3 (aborted by loadURL override)
    if (errorCode === -3) return;
    // Ignore our own data: pages (loading screen, error pages)
    if (validatedURL.startsWith('data:')) return;

    // If loading screen is active, don't replace it with error page
    if (loadingScreenActive) return;

    console.warn('[BLASTI Desktop] Page load failed (' + errorCode + '): ' + validatedURL);

    // Show the window even though content failed
    if (!mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }

    // Load error page (window-safe: did-fail-load can fire during teardown)
    const errorHTML = buildErrorPage(errorCode, errorDesc, validatedURL);
    safeLoadURL(mainWindow, 'data:text/html;charset=utf-8,' + encodeURIComponent(errorHTML));
  });

  // Load the loading screen first (not the web app yet)
  loadLoadingScreen();

  // Open DevTools in development mode
  if (isDev) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  // 0.6.166 — PRODUCTION DEVTOOLS LOCKDOWN: the renderer must stay an
  // untrusted display layer for the subscription gate. In packaged builds,
  // DevTools would let a curious operator flip `queueLocked` in memory,
  // inspect the embedded cloud URL/token surface, or poke the local API from
  // a privileged context. The AUTHORITATIVE checks live in the local-api main
  // process (and the cloud API when online) — this only closes the easiest
  // door. Dev (isDev) keeps full DevTools for debugging.
  if (!isDev) {
    mainWindow.webContents.on('devtools-opened', () => {
      try { mainWindow.webContents.closeDevTools(); } catch { /* window gone */ }
      console.warn('[BLASTI Desktop] DevTools opened in packaged build — closed automatically.');
    });
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const code = input.code || '';
      const devtoolsKey =
        code === 'F12' ||
        (input.control && input.shift && (code === 'KeyI' || code === 'KeyJ' || code === 'KeyC'));
      if (devtoolsKey) {
        event.preventDefault();
      }
    });
  }

  // Open external links in system browser (not in Electron window).
  // ── 0.6.84 — EXTERNAL-OPEN DEDUPE (the "two identical gateway tabs" bug) ──
  // The payment flow called window.open(hostedGatewayUrl): the handler below
  // DENIED it and sent the URL to the system browser — and because a denied
  // window.open returns null, the renderer's popup-blocked fallback fired
  // window.location.href = sameUrl, which triggered will-navigate below →
  // shell.openExternal AGAIN. Result: ONE checkout, TWO identical gateway
  // tabs (the "two overlapping gateway pages" report). Both handlers share
  // one 5-second dedupe window per URL.
  // 0.6.87 — the dedupe helper moved to MODULE scope (openExternalOnce right
  // above the payment-window section): the in-app payment window handlers
  // call it too, and a createWindow()-scoped const was a silent
  // ReferenceError for them (their try/catch swallowed it, so unexpected
  // gateway targets were neither opened in a browser nor reported).
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalOnce(url);
    return { action: 'deny' };
  });

  // Handle navigation — prevent the app from navigating away from the web app
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const allowedOrigins = [
      'http://localhost:3000',
      // Task 58: the packaged UI origin is the embedded local API.
      'http://localhost:3080',
      'http://127.0.0.1:3080',
      PROD_URL,
    ];

    // Allow local file:// navigation (bundled static files)
    const isLocalFile = url.startsWith('file://');

    const isAllowed = isLocalFile || allowedOrigins.some(
      (origin) => url.startsWith(origin) || url.startsWith(`${origin}/`)
    );

    // Allow if it's within the app origins or local files
    if (isAllowed) {
      return;
    }

    // Allow same-origin hash navigation (e.g. http://localhost:3000/#/dashboard)
    const currentUrl = mainWindow.webContents.getURL();
    try {
      const currentOrigin = new URL(currentUrl).origin;
      const targetOrigin = new URL(url).origin;
      if (currentOrigin === targetOrigin) {
        return;
      }
    } catch { /* invalid URL, block it */ }

    // Block everything else
    event.preventDefault();
    openExternalOnce(url);
  });

  // ── Window Close → QUIT the app (Task 2-b, sub-task 5) ──────────────────
  // USER BUG FIXED: "desktop app keeps local api running even when the desktop
  // app is closed." The previous behavior hid the window to the tray and kept
  // the whole process — including the embedded local API on :3080, the sync
  // engine and the LAN beacon — running invisibly. Closing the window now
  // means closing the app: the full embedded-service shutdown runs and the
  // process exits. The tray icon remains available WHILE the app is running
  // (open / exit actions); closing the window is the documented exit gesture.
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      isQuitting = true;
      app.quit();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Broadcast maximize state changes to the renderer
  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', true);
  });

  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', false);
  });
}

// ── 0.6.142 — WINDOW-LIFETIME-SAFE LOADS ("null (reading 'loadFile')" fix) ──
// Every load call inside loadApp() runs from an ASYNC continuation — probe
// timers, net.request response/error callbacks, .catch handlers. While one
// is pending the window can already be closed ("close now always quits",
// Task 2-b) and the 'closed' handler above has nulled the module-level
// `mainWindow`. The continuation then dereferenced `null.loadFile` /
// `null.loadURL` → unhandledRejection → the startup "A startup step failed
// before the window opened" dialog. Rule set:
//   1. every continuation captures the window reference LOCALLY,
//   2. re-validates it immediately before each use (winAlive),
//   3. every load promise carries a .catch so a rejection can never reach
//      the unhandledRejection dialog.
function winAlive(win) {
  return !!win && !win.isDestroyed() && !!win.webContents && !win.webContents.isDestroyed();
}
function safeLoadURL(win, url) {
  if (!winAlive(win)) return Promise.resolve(false);
  return win.loadURL(url).then(() => true).catch(() => false);
}
function safeLoadFile(win, file) {
  if (!winAlive(win)) return Promise.resolve(false);
  return win.loadFile(file).then(() => true).catch(() => false);
}

/**
 * Load the app — with offline fallback.
 *
 * Strategy:
 *   Development: loads http://localhost:3000 (Next.js dev server)
 *   Production (bundled): loads from the `out/` directory (bundled static files)
 *   Production (remote): if BLASTI_REMOTE_URL is set, loads from remote URL instead
 *
 * When bundled static files exist, the app works fully offline.
 * API calls still go to the remote server (configured via BLASTI_API_URL).
 */
// ─── Error Page Builder ─────────────────────────────────────────────────────
// Generates a standalone HTML error page to display when URL loading fails.
function buildErrorPage(errorCode, errorDesc, url) {
  const title = isDev ? 'BLASTI Desktop — Development Mode' : 'BLASTI — Connection Error';
  const body = isDev
    ? '<p>The Next.js development server is not running.</p>' +
      '<p>Start it in a separate terminal:</p>' +
      '<code>bun run dev:web</code>' +
      '<p>Then click Retry or press F5 to reload.</p>'
    : '<p>Could not reach the server. Please check your connection and try again.</p>' +
      '<p>URL: <span style="color:#48C9B0;word-break:break-all">' + url + '</span></p>';

  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0"/>' +
    '<title>' + title + '</title>' +
    '<style>*{margin:0;padding:0;box-sizing:border-box}' +
    'body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;' +
    'background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;' +
    'min-height:100vh;padding:2rem}' +
    '.container{text-align:center;max-width:500px}' +
    '.icon{font-size:4rem;margin-bottom:1rem}' +
    'h1{font-size:1.5rem;font-weight:700;margin-bottom:.5rem;color:#f8fafc}' +
    'p{font-size:.95rem;line-height:1.7;color:#94a3b8;margin-bottom:1.5rem}' +
    'code{background:#1e293b;padding:.75rem 1rem;border-radius:8px;display:block;font-size:.9rem;' +
    'color:#48C9B0;margin-bottom:1.5rem;border:1px solid #334155}' +
    'button{background:#48C9B0;color:#fff;border:none;padding:.65rem 1.5rem;border-radius:8px;' +
    'font-size:.95rem;font-weight:600;cursor:pointer;margin:.25rem;transition:background .2s}' +
    'button:hover{background:#3bae99}' +
    'button.secondary{background:#334155}' +
    'button.secondary:hover{background:#475569}' +
    '</style></head><body><div class="container">' +
    '<div class="icon">\u{1F680}</div>' +
    '<h1>' + title + '</h1>' + body +
    '<button onclick="location.reload()">Retry</button>' +
    '<button class="secondary" onclick="window.close()">Close</button>' +
    '</div></body></html>';
}

function loadApp() {
  if (isDev) {
    // Development: probe localhost:3000 first to check if Next.js dev server is running.
    // If it's not running, immediately show an error page with instructions.
    // This avoids the hidden-window problem when loadURL silently fails.
    console.log('[BLASTI Desktop] Checking if dev server is running at ' + DEV_URL + '...');

    const probe = net.request(DEV_URL);
    let settled = false;

    const loadDevPage = () => {
      if (settled) return;
      settled = true;
      try { probe.abort(); } catch { /* ignore */ }
      console.log('[BLASTI Desktop] Loading ' + withStartPath(DEV_URL));
      safeLoadURL(mainWindow, withStartPath(DEV_URL));
    };

    const showErrorPage = () => {
      if (settled) return;
      settled = true;
      try { probe.abort(); } catch { /* ignore */ }
      console.warn('[BLASTI Desktop] Dev server not running at ' + DEV_URL + ' — showing error page');
      const errorHTML = buildErrorPage(-102, 'ERR_CONNECTION_REFUSED', DEV_URL);
      // Capture + re-validate: the window may have closed during the probe
      const win = mainWindow;
      safeLoadURL(win, 'data:text/html;charset=utf-8,' + encodeURIComponent(errorHTML)).then(() => {
        // Last resort: show the window even with blank content
        if (winAlive(win)) {
          win.show();
          win.focus();
        }
      });
    };

    // Quick timeout: 2 seconds is enough to detect connection refused
    const timeout = setTimeout(() => {
      console.warn('[BLASTI Desktop] Dev server probe timed out');
      showErrorPage();
    }, 2000);

    probe.on('response', () => {
      clearTimeout(timeout);
      loadDevPage();
    });

    probe.on('error', () => {
      clearTimeout(timeout);
      showErrorPage();
    });

    try { probe.end(); } catch { showErrorPage(); }
    return;
  }

  // Check if bundled static files exist
  const indexPath = path.join(STATIC_WEB_DIR, 'index.html');
  const hasBundledFiles = fs.existsSync(indexPath);

  // If BLASTI_REMOTE_URL is set, prefer remote loading
  const remoteUrl = process.env.BLASTI_REMOTE_URL;

  if (remoteUrl) {
    // Explicit remote URL mode — probe the START PAGE (agency login), not the
    // bare origin. If the deployed web build predates /agency/login (4xx/5xx),
    // open the remote origin itself instead of a dead 404 screen.
    const startUrl = withStartPath(remoteUrl);
    const request = net.request(startUrl);
    let settled = false;
    const fallback = () => {
      if (settled) return;
      settled = true;
      try { request.abort(); } catch { /* ignore */ }
      // Window-safe: the 5s timer / error callback can fire after close
      const win = mainWindow;
      if (hasBundledFiles) {
        safeLoadFile(win, bundledLoginFile() || indexPath);
      } else {
        safeLoadURL(win,
          `data:text/html;charset=utf-8,${encodeURIComponent(OFFLINE_HTML)}`
        );
      }
    };
    // Electron's net.request does NOT have setTimeout — use a manual timer
    const timeout = setTimeout(fallback, 5000);
    request.on('response', (res) => {
      clearTimeout(timeout);
      if (settled) return;
      settled = true;
      const status = (res && res.statusCode) || 0;
      const win = mainWindow;
      if (status > 0 && status < 400) {
        safeLoadURL(win, startUrl);
      } else {
        console.warn('[BLASTI Desktop] ' + startUrl + ' answered ' + status + ' — loading the remote origin instead');
        safeLoadURL(win, remoteUrl);
      }
    });
    request.on('error', () => {
      clearTimeout(timeout);
      fallback();
    });
    try { request.end(); } catch { fallback(); }
    return;
  }

  // Default production: the embedded local API serves the bundled static
  // export over http (Task 58) — absolute /_next/* paths only work over an
  // http origin. loadFile() is now the last-ditch fallback only.
  if (hasBundledFiles) {
    // Open the agency login page. When the bundled export predates the
    // /agency/login route (loginFile === null), keep the legacy '/' behavior.
    const loginFile = bundledLoginFile();
    const startUrl = loginFile ? withStartPath(PROD_URL) : PROD_URL;
    console.log('[BLASTI Desktop] Bundled UI found — loading ' + startUrl);
    // PRIMARY CRASH SITE (the reported "null (reading 'loadFile')"): the
    // loadURL rejection fired in a .catch AFTER the window was closed and
    // `mainWindow` nulled — the old code called mainWindow.loadFile on null.
    const win = mainWindow;
    mainWindow.loadURL(startUrl).catch((loadErr) => {
      console.warn('[BLASTI Desktop] loadURL(' + startUrl + ') failed:', loadErr && loadErr.message, '— falling back to file://');
      safeLoadFile(win, loginFile || indexPath).then((loaded) => {
        if (!loaded && winAlive(win)) {
          safeLoadURL(win, 'data:text/html;charset=utf-8,' + encodeURIComponent(OFFLINE_HTML));
        }
      });
    });
    return;
  }

  // Fallback: try remote URL
  const request = net.request(PROD_URL);
  let settled = false;
  const fallback = () => {
    if (settled) return;
    settled = true;
    try { request.abort(); } catch { /* ignore */ }
    safeLoadURL(mainWindow,
      `data:text/html;charset=utf-8,${encodeURIComponent(OFFLINE_HTML)}`
    );
  };
  // Electron's net.request does NOT have setTimeout — use a manual timer
  const timeout = setTimeout(fallback, 5000);
  request.on('response', () => {
    clearTimeout(timeout);
    if (settled) return;
    settled = true;
    safeLoadURL(mainWindow, PROD_URL);
  });
  request.on('error', () => {
    clearTimeout(timeout);
    fallback();
  });
  try { request.end(); } catch { fallback(); }
}

// ─── Loading Screen ───────────────────────────────────────────────────────────

// Track which launch gate is currently loaded in the window:
//   'dev'      → the full diagnostics console (DEV MODE ONLY)
//   'consumer' → the branded customer-facing splash (shown on EVERY launch;
//                in production it hosts the same diagnostics invisibly and
//                reveals an error panel ONLY when a fatal check fails)
let launchGateMode = 'dev';
let diagnosticsRunning = false;

/**
 * Build the launch gate HTML for the CURRENT run mode.
 * DEV:      the diagnostics console runs first (existing behavior).
 * PROD:     the consumer gate runs the diagnostics invisibly — errors are
 *           revealed only if they exist when the suite finishes; otherwise
 *           the user sees just the branded animation and a pass.
 */
function buildGateHTML() {
  const { getLoadingHTML, getConsumerGateHTML } = require('./loading-screen');
  if (isDev) {
    launchGateMode = 'dev';
    return getLoadingHTML();
  }
  launchGateMode = 'consumer';
  return getConsumerGateHTML({ mode: 'production' });
}

/**
 * Show the branded loading screen while diagnostics run.
 * This is the FIRST thing the user sees on app launch.
 */
function loadLoadingScreen() {
  loadingScreenActive = true;
  try {
    const html = buildGateHTML();
    // Window-safe (0.6.142): a rejected loadURL promise is NOT caught by the
    // sync try/catch below — route it through safeLoadURL so an early close
    // during the gate can never surface as an unhandledRejection dialog.
    safeLoadURL(mainWindow, 'data:text/html;charset=utf-8,' + encodeURIComponent(html));
    console.log(`[BLASTI Desktop] Launch gate displayed (mode: ${launchGateMode}${isDev ? ', dev' : ''})`);
  } catch (err) {
    console.error('[BLASTI Desktop] Failed to load loading screen:', err.message);
    // Fallback: just load the app directly
    loadingScreenActive = false;
    loadApp();
  }
}

/**
 * DEV-MODE HANDOFF: the dev gate passed → show the consumer gate as a pure
 * animation layer ("passing UI"), then load the app. No diagnostics UI here
 * — the dev gate already enforced every check; this is the same branded
 * splash production users see, so dev launches look like real launches.
 */
function showConsumerHandoff() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const { getConsumerGateHTML } = require('./loading-screen');
    launchGateMode = 'consumer';
    const html = getConsumerGateHTML({ mode: 'dev-handoff' });
    safeLoadURL(mainWindow, 'data:text/html;charset=utf-8,' + encodeURIComponent(html));
    console.log('[BLASTI Desktop] Dev gate passed — consumer gate animation (handoff)');
  } catch (err) {
    console.warn('[BLASTI Desktop] Consumer handoff failed — launching directly:', err.message);
    finishLoadingAndLoadApp();
    return;
  }
  // Main-driven load: the handoff gate is animation-only and never calls
  // finishLoading itself, so this timer is the single launch authority.
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      finishLoadingAndLoadApp();
    }
  }, 2000);
}

/**
 * Called when diagnostics are done (or user clicks "Launch" on error).
 * Dismisses the loading screen and loads the main web app.
 * Task 59: idempotent — the renderer (loading:finish) AND the main-process
 * fallback timer can both call this; only the first call may load the app.
 */
let appLoadStarted = false;
function finishLoadingAndLoadApp() {
  if (appLoadStarted) {
    console.log('[BLASTI Desktop] App load already started — ignoring duplicate launch trigger');
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  appLoadStarted = true;
  loadingScreenActive = false;
  console.log('[BLASTI Desktop] Loading complete — loading main app');
  loadApp();
}

// Task 59: ready-signal latch — the gate script sends 'loading:ready' the
// moment it executes, often BEFORE runStartupDiagnostics registers its
// once() listener (the old code then sat through a pointless 5s timeout on
// every launch). Record the arrival at all times.
let gateReadyReceived = false;
ipcMain.on('loading:ready', () => { gateReadyReceived = true; });

/**
 * Run the startup diagnostics suite (the launch gate's engine).
 * Extracted from app.whenReady so the consumer gate's RETRY can re-run the
 * whole suite with fresh flags — a simple page reload could never do that.
 */
async function runStartupDiagnostics() {
  if (diagnosticsRunning) {
    console.warn('[BLASTI Desktop] Diagnostics already running — retry ignored');
    return;
  }
  diagnosticsRunning = true;
  try {
    // The gate renderer must register its IPC listeners before events flow.
    // Without this, early IPC events may fire before the renderer is ready.
    // Task 59: skip the wait entirely when the latch already caught the
    // signal (typical case — the gate executes its script within ms).
    if (!gateReadyReceived) {
      await new Promise((resolve) => {
        const timeout = setTimeout(() => {
          console.warn('[BLASTI Desktop] Loading screen ready signal timed out — proceeding anyway');
          resolve();
        }, 5000);

        ipcMain.once('loading:ready', () => {
          clearTimeout(timeout);
          console.log('[BLASTI Desktop] Loading screen ready — starting diagnostics');
          resolve();
        });
      });
    } else {
      console.log('[BLASTI Desktop] Loading screen ready already received — starting diagnostics immediately');
    }

    const { runDiagnostics } = require('./loading-screen');
    const userDataPath = app.getPath('userData');
    const cloudBaseUrl = process.env.BLASTI_CLOUD_URL || CLOUD_BASE_URL;

    const diagResult = await runDiagnostics(mainWindow, {
      cloudBaseUrl,
      isDev: isDev,
      userDataPath,
    });

    console.log(`[Diagnostics] All checks done — allPassed: ${diagResult.allPassed}`);

    // Mark diagnostics complete. Allow launch if no errors (warnings are OK — they
    // represent expected skip conditions like no auth before first login).
    diagnosticsDone = true;
    const hasErrors = diagResult.results.some(r => r.status === 'error');
    diagnosticsAllPassed = !hasErrors;
    console.log(`[Diagnostics] allPassed: ${diagnosticsAllPassed} — ${diagResult.results.filter(r => r.status === 'success').length}/${diagResult.results.length} success, ${diagResult.results.filter(r => r.status === 'warning').length} warnings, ${diagResult.results.filter(r => r.status === 'error').length} errors`);

    // ── Task 33-C: AUTH-REJECTED routing (never downgraded, never a dead end) ──
    // A step failure carrying authRejected (the reachable cloud confirmed the
    // stored session is no longer authorized) is a FATAL verdict that is
    // never downgraded to a warning. But blocking the launch gate outright
    // would leave the user on a dead-end error panel with no way to sign in
    // again — the user requirement is a LOGIN SCREEN. When auth-rejection is
    // the ONLY fatal condition (no stale session was restored — it was
    // rejected and the workspace locked), send the auth:revoked IPC and load
    // the app: the renderer starts logged out and its auth-provider routes
    // to the login form. Any OTHER fatal error still blocks the gate below.
    const authRejectedErrors = (diagResult.results || []).filter(r =>
      r && r.status === 'error' &&
      (r.authRejected === true || (r.detail && (r.detail.authRejected === true || r.detail.code === 'AUTHORIZATION_REVOKED'))));
    const otherErrors = (diagResult.results || []).filter(r => r && r.status === 'error' && authRejectedErrors.indexOf(r) === -1);
    if (hasErrors && otherErrors.length === 0 && authRejectedErrors.length > 0) {
      console.warn('[Diagnostics] AUTH-REJECTED verdict — the stale session is blocked; routing to the login screen (auth:revoked IPC + app load) instead of a dead-end gate');
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          const firstDetail = authRejectedErrors[0] && authRejectedErrors[0].detail;
          mainWindow.webContents.send('auth:revoked', {
            reason: (firstDetail && firstDetail.reason) || 'token-rejected',
          });
        }
      } catch (_) { /* window gone */ }
      finishLoadingAndLoadApp();
      return; // finally below resets diagnosticsRunning
    }

    // ── Consumer gate outcome (production) ─────────────────────────────
    // The consumer gate shows NO diagnostics detail while running. Only the
    // END verdict reaches it: errors → compact error panel + blocked launch;
    // otherwise → success animation + auto-launch via loading:finish.
    if (launchGateMode === 'consumer' && mainWindow && !mainWindow.isDestroyed()) {
      if (hasErrors) {
        const errors = diagResult.results
          .filter(r => r.status === 'error')
          .map(r => ({ step: r.step, message: r.message || 'فشل غير معروف' }));
        console.warn(`[BLASTI Desktop] Consumer gate: ${errors.length} fatal error(s) — launch BLOCKED`);
        try {
          mainWindow.webContents.send('consumer-gate:error', { errors });
        } catch (_) { /* window gone */ }
      } else {
        console.log('[BLASTI Desktop] Consumer gate: all checks passed — showing pass animation');
        try {
          mainWindow.webContents.send('consumer-gate:success', {});
        } catch (_) { /* window gone */ }
        // Task 59: renderer-independent safety net. The gate script normally
        // plays the success animation and calls loading:finish — but a single
        // syntax error in the generated gate HTML once killed that whole
        // script (v0.3.3 shipped with `HINTSintIndex]`), leaving the user on
        // the gate FOREVER with a green checkmark. If the app has not loaded
        // 12s after the pass verdict, launch from the main process instead.
        // finishLoadingAndLoadApp is idempotent, so a healthy gate finishing
        // at ~2.5s makes this a no-op.
        setTimeout(() => {
          if (!diagnosticsDone || !diagnosticsAllPassed) return; // state changed (retry etc.)
          if (!mainWindow || mainWindow.isDestroyed()) return;
          console.warn('[BLASTI Desktop] Fallback: app not loaded 12s after pass verdict — launching from main process');
          finishLoadingAndLoadApp();
        }, 12000);
      }
    }
  } catch (err) {
    console.error('[Diagnostics] Failed to run diagnostics:', err.message);
    // Diagnostics themselves crashed — do NOT auto-launch.
    // The loading screen will show whatever steps completed. If the local API
    // step never reported a status, the user will see an incomplete set of
    // steps and can click "Launch" manually if they choose to proceed.
    diagnosticsDone = true;
    diagnosticsAllPassed = false; // crashed = not all passed
    if (launchGateMode === 'dev') {
      // Send the finalized event so the dev gate knows diagnostics are done
      // (even though some steps were skipped due to the crash).
      try {
        mainWindow.webContents.send('diagnostics:update', {
          step: 'local-server',
          status: 'error',
          message: `فشل تشغيل الفحوصات: ${err.message.substring(0, 80)}`,
        });
        mainWindow.webContents.send('diagnostics:finalized', {
          completedSteps: ['local-server', 'cloud-api'],
          totalSteps: 7,
        });
      } catch (_) { /* window may be gone */ }
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      // Consumer gate: reveal the crash as the error it is — launch blocked.
      try {
        mainWindow.webContents.send('consumer-gate:error', {
          errors: [{ step: 'diagnostics', message: `فشل تشغيل الفحوصات: ${err.message.substring(0, 140)}` }],
        });
      } catch (_) { /* window may be gone */ }
    }
  } finally {
    diagnosticsRunning = false;
  }
}

// ─── IPC Handlers ─────────────────────────────────────────────────────────────

// Platform info
ipcMain.handle('get-platform', () => ({
  platform: process.platform,
  arch: process.arch,
  electronVersion: process.versions.electron,
  chromeVersion: process.versions.chrome,
  nodeVersion: process.versions.node,
}));

// ─── Client attestation (Secrecy-0.6.48) ──────────────────────────────────────
// The renderer asks for a signed platform token for its API request pipeline
// (`x-blasti-attest` header — cached ~45s client-side). The HMAC secret lives
// ONLY here in the main process (apps/desktop/client-attestation.js) — never
// in the shared web bundle — so a plain browser cannot forge the desktop
// identity. The cloud verifies the signature, timestamp skew and nonce replay
// before trusting any 'desktop' platform claim (apps/api lib/auth.ts).
const { buildDesktopAttestation } = require('./client-attestation');
ipcMain.handle('blasti:attest', () => buildDesktopAttestation());

// logs-1 — renderer's remote logger merges these main-process lines into its
// periodic /api/logs uploads (see apps/web/src/lib/remote-logger.ts).
ipcMain.handle('get-recent-main-logs', () => _mainLogRing.slice(-120));

// ─── STRICT LOGS (0.6.30) — diagnostic tails for the remote-logger flush ────
// The local API's rolling diag file and the updater's install log hold most
// desktop failures — the renderer merges their tails into every flush so
// LAN-side errors and installer problems reach the SAME cloud vault.
ipcMain.handle('get-recent-diag-logs', () => {
  const out = { diag: [], install: [], update: [] };
  try {
    const diagFile = path.join(app.getPath('userData'), 'logs', 'local-api-diag.log');
    if (fs.existsSync(diagFile)) {
      const raw = fs.readFileSync(diagFile, 'utf8').split('\n');
      out.diag = raw.slice(-120);
    }
  } catch { /* diag log unreadable — skip */ }
  try {
    const installFile = path.join(UPDATES_DIR(), 'install-log.txt');
    if (fs.existsSync(installFile)) {
      const raw = fs.readFileSync(installFile, 'utf8').split('\n');
      out.install = raw.slice(-60);
    }
  } catch { /* install log unreadable — skip */ }
  try {
    // 0.6.52 — the dedicated update-pipeline log: delta decisions, hop
    // verification, installer launcher legs, self-heals. The renderer's
    // remote-logger flush merges this tail into every upload so update
    // failures reach the cloud vault even when they happen at BOOT
    // (self-heal runs before the app was ever visible).
    const updateFile = path.join(app.getPath('userData'), 'logs', 'update-diag.log');
    if (fs.existsSync(updateFile)) {
      const raw = fs.readFileSync(updateFile, 'utf8').split('\n');
      out.update = raw.slice(-160);
    }
  } catch { /* update log unreadable — skip */ }
  return out;
});

// Loading screen: user clicked "Launch App" — only proceed if ALL checks passed
ipcMain.on('loading:finish', () => {
  if (diagnosticsDone && diagnosticsAllPassed) {
    if (isDev && launchGateMode === 'dev') {
      // DEV LAYERING: dev gate passed → show the consumer gate as animation
      // only, then load the app (same launch experience as production).
      showConsumerHandoff();
    } else {
      finishLoadingAndLoadApp();
    }
  } else if (diagnosticsDone && !diagnosticsAllPassed) {
    console.warn('[BLASTI Desktop] Launch blocked — not all diagnostics passed');
  }
});

// Consumer gate error panel: full retry — reload the gate and re-run the
// ENTIRE diagnostics suite with fresh flags (not just a page reload, which
// could never re-run main-process diagnostics).
ipcMain.on('loading:retry', () => {
  if (diagnosticsRunning) {
    console.warn('[BLASTI Desktop] Retry ignored — diagnostics already running');
    return;
  }
  if (!diagnosticsDone) {
    console.warn('[BLASTI Desktop] Retry ignored — diagnostics not finished yet');
    return;
  }
  diagnosticsDone = false;
  diagnosticsAllPassed = false;
  appLoadStarted = false; // Task 59: allow a fresh launch after a retry
  console.log('[BLASTI Desktop] Launch retry requested — reloading gate and re-running diagnostics');
  loadLoadingScreen();
  runStartupDiagnostics().catch((err) => {
    console.error('[BLASTI Desktop] Retry diagnostics crashed:', err.message);
  });
});

// Window controls
ipcMain.on('window:minimize', () => mainWindow?.minimize());
ipcMain.on('window:maximize', () => {
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow?.maximize();
  }
});
ipcMain.on('window:close', () => {
  // Task 2-b (sub-task 5): the renderer's close affordance now performs a
  // REAL quit — the embedded local API must die with the app (same policy as
  // the titlebar X button in createWindow).
  isQuitting = true;
  app.quit();
});
ipcMain.handle('window:is-maximized', () => mainWindow?.isMaximized() ?? false);

// App quit
ipcMain.on('app:quit', () => {
  isQuitting = true;
  app.quit();
});

// Notifications
ipcMain.on('notification:send', (_event, { title, body }) => {
  if (Notification.isSupported()) {
    const notification = new Notification({
      title,
      body,
      icon: getAssetPath('icon.png'),
    });

    notification.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
      mainWindow?.webContents.send('notification:clicked', { title, body });
    });

    notification.show();
  }
});

// Notification click listener
ipcMain.on('notification:on-click', (_event) => {
  // The click is handled per-notification in the notification:send handler above,
  // which forwards the event to the renderer via 'notification:clicked'
});

// Badge (dock/taskbar)
ipcMain.on('badge:set', (_event, count) => {
  if (process.platform === 'darwin') {
    app.dock.setBadge(count > 0 ? String(count) : '');
  } else if (process.platform === 'win32') {
    // Windows: use overlay icon for badge
    // This requires a small badge image; we skip for now unless an asset exists
    if (count > 0) {
      try {
        const badgePath = getAssetPath('badge.png');
        const { nativeImage } = require('electron');
        const badgeImage = nativeImage.createFromPath(badgePath);
        if (!badgeImage.isEmpty()) {
          mainWindow?.setOverlayIcon(badgeImage, String(count));
        }
      } catch {
        // Badge image not available, skip
      }
    } else {
      mainWindow?.setOverlayIcon(null, '');
    }
  }
});

// App version
ipcMain.handle('app:version', () => app.getVersion());

// Offline retry
ipcMain.on('offline:retry', () => {
  if (mainWindow) loadApp();
});

// ─── App Update Delivery (Public App Settings → desktop client) ─────────────
// Full in-app update flow requested by the Public App Settings rebuild:
//   • updates:check         → PUBLIC GET /api/app-versions/check (platform+version)
//   • updates:download      → streams the installer to <userData>/updates/ with
//                             live progress events on 'update:progress' and a
//                             final 'update:downloaded' event (preload exposes both)
//   • updates:install       → runs the downloaded NSIS installer AFTER this app
//                             has fully quit (cmd waits 4s → silent /S install)
//   • updates:network-info  → best-effort Wi-Fi detection for "auto-download
//                             only on Wi-Fi" (unknown → treated as Wi-Fi)
// The legacy 'update:install' channel stays wired: it now prefers a locally
// downloaded installer and only falls back to opening the pushed URL.
const os = require('os');

// 0.6.52 — dedicated update-pipeline diagnostic logger. Every `updates:*`
// handler records its decision points into <userData>/logs/update-diag.log
// (mirrored to main.log) so delta refusals / installer launcher failures are
// diagnosable from the field instead of looking like "nothing happened".
const { updateLog } = require('./update-log');

const UPDATE_PLATFORM = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux';
const UPDATES_DIR = () => path.join(app.getPath('userData'), 'updates');
let activeUpdateDownload = null; // { version, url, dest } while running
let lastDownloadedInstaller = null; // absolute path of the last completed download

// UPDATE-0.6.56 — remove the Mark-of-the-Web zone alternate data stream some
// network stacks attach to downloaded executables. SmartScreen evaluates this
// stream on ShellExecute and can delay/deny a fresh unsigned installer for
// tens of seconds ("Failed to open path" after ~20s). fs addresses NTFS ADS
// directly, so the stream is removable without any external tool.
function stripZoneIdentifier(file) {
  if (process.platform !== 'win32') return false;
  try { fs.unlinkSync(`${file}:Zone.Identifier`); return true; } catch { return false; }
}

// UPDATE-0.6.56 — unlink that survives AV scan locks: two immediate attempts,
// then a rename aside (a rename only needs DELETE access) so a partial or
// corrupt download can never linger as a runnable-looking BLASTI-Setup-*.exe
// that boot-time self-heal would run again (and fail) forever.
function safeUnlinkSync(file) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.unlinkSync(file); return true; } catch (err) {
      if (!err || err.code === 'ENOENT') return true;
    }
  }
  try { fs.renameSync(file, `${file}.stale-${Date.now()}`); return true; } catch { return false; }
}

// UPDATE-0.6.56 — shared streaming sha256 (download verify + self-heal gate).
async function sha256File(filePath) {
  const crypto = require('crypto');
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(filePath);
    s.on('data', (chunk) => h.update(chunk));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

// UPDATE-0.6.57 — LOCK PROBE. shell.openPath collapses sharing violations,
// ACL denials and SmartScreen blocks into one generic "Failed to open path",
// which made the 0.6.55 field logs useless ("which process? what lock?").
// A write handle ('r+') is exactly what an executing image section and an AV
// real-time scan deny, while the owner process (us) can always take it when
// nothing else holds the file — so the probe verdict is definitive evidence
// for the field log and the cloud telemetry.
function probeInstallerLock(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r+');
  } catch (err) {
    return { locked: true, code: (err && err.code) || 'unknown', message: (err && err.message) || String(err) };
  }
  try { fs.closeSync(fd); } catch { /* already closed */ }
  return { locked: false, code: '', message: '' };
}

// UPDATE-0.6.57 — WAIT FOR LOCK RELEASE. The 0.6.55 field log (2026-11-09)
// shows a fresh 162 MB installer staying unopenable for 2+ MINUTES while the
// endpoint AV finished its real-time scan — the old single 2s shell retry
// never had a chance. When the probe says the file is held, poll every 3s up
// to maxMs for release BEFORE spending the launcher legs; every transition is
// logged so the field log shows exactly how long the lock lasted.
async function waitForInstallerUnlock(file, maxMs = 45000) {
  const startedAt = Date.now();
  const first = probeInstallerLock(file);
  if (!first.locked) return { locked: false, waitedMs: 0, code: '' };
  updateLog('INSTALL', 'installer file is LOCKED by another process (sharing violation) — waiting for release before the launcher legs', { file, code: first.code, maxWaitMs: maxMs });
  while (Date.now() - startedAt < maxMs) {
    await new Promise((r) => setTimeout(r, 3000));
    const p = probeInstallerLock(file);
    if (!p.locked) {
      updateLog('INSTALL', 'installer lock RELEASED — continuing with the launcher legs', { file, waitedMs: Date.now() - startedAt });
      return { locked: false, waitedMs: Date.now() - startedAt, code: '' };
    }
  }
  updateLog('INSTALL', 'installer STILL locked after the wait window — attempting legs anyway', { file, waitedMs: Date.now() - startedAt, code: first.code });
  pushUpdateFailureToCloud('INSTALL', 'installer file locked by another process past the wait window (AV real-time scan suspected)', { file, code: first.code, waitedMs: Date.now() - startedAt });
  return { locked: true, waitedMs: Date.now() - startedAt, code: first.code };
}

// UPDATE-0.6.57 — FRESH-COPY LAUNCH. The classic Windows workaround for a
// stubborn installer lock: AV verdicts are cached PER FILE, so a byte-
// identical copy under a new name starts with a clean slate, rescans briefly
// and executes — while the original stays held. If even READING the original
// fails (copyFileSync throws EBUSY/EPERM) that is the definitive "exclusively
// locked" diagnosis for the field log. The copy name is namespaced
// `blasti-update-launch-*` so neither the self-heal regex (`^BLASTI-Setup-`)
// nor the newest-exe fallbacks (which exclude the namespace) can mistake it
// for a pending release artifact.
function makeFreshInstallerCopy(installer) {
  try {
    const dir = UPDATES_DIR();
    const copyPath = path.join(dir, `blasti-update-launch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.exe`);
    fs.copyFileSync(installer, copyPath);
    stripZoneIdentifier(copyPath);
    updateLog('INSTALL-LEG', 'fresh installer copy created (lock-dodge launch candidate)', { copyPath, bytes: fs.statSync(copyPath).size });
    return copyPath;
  } catch (err) {
    updateLog('INSTALL-LEG', 'fresh installer copy FAILED — the original is EXCLUSIVELY locked (even read access denied)', { installer, code: (err && err.code) || '', error: (err && err.message) || String(err) });
    return null;
  }
}

// UPDATE-0.6.57 — housekeeping: fresh-copy launch candidates are one-shot;
// anything older than 24h is swept at download/install time so the updates
// dir never accumulates hundreds of MB of stale launchers.
function sweepStaleLauncherCopies() {
  if (process.platform !== 'win32') return;
  try {
    const dir = UPDATES_DIR();
    if (!fs.existsSync(dir)) return;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(dir)) {
      if (!/^blasti-update-launch-.*\.exe$/i.test(f)) continue;
      const p = path.join(dir, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { /* locked — next sweep */ }
    }
  } catch { /* best effort */ }
}

// UPDATE-0.6.57 — shared ShellExecute launcher with the fresh-copy dodge:
// attempt 1 opens the ORIGINAL installer; on failure a byte-identical copy is
// tried, then up to two settle retries (5s apart) with a probe verdict logged
// before each. Returns { ok, via, target, error } — ok=true means a wizard
// window is up. Used by BOTH the install shell leg and the manual fallback so
// their field behaviour can never drift apart again.
async function openInstallerViaShellWithFallbacks(installer, logStage) {
  const openOnce = async (p) => {
    try { return await shell.openPath(p); } catch (err) { return String(err && err.message || err); }
  };
  let target = installer;
  let err = await openOnce(target);
  if (!err) return { ok: true, via: 'original', target };
  logStage('shell.openPath of the original failed — creating a fresh copy (lock-dodge)', { error: err, target });
  const copyPath = makeFreshInstallerCopy(installer);
  if (copyPath) {
    target = copyPath;
    err = await openOnce(copyPath);
    if (!err) return { ok: true, via: 'fresh-copy', target };
    logStage('shell.openPath of the fresh copy failed too — settle retries follow', { error: err, target });
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    await new Promise((r) => setTimeout(r, 5000));
    const probe = probeInstallerLock(installer);
    logStage(`shell.openPath settle retry ${attempt}/2`, { target, lockProbe: probe.locked ? `locked:${probe.code}` : 'unlocked' });
    err = await openOnce(target);
    if (!err) return { ok: true, via: copyPath ? 'fresh-copy-retry' : 'original-retry', target };
  }
  return { ok: false, target, error: err || 'unknown-shell-error' };
}

function sendUpdateProgress(payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    try { if (!win.isDestroyed()) win.webContents.send('update:progress', payload); } catch { /* window gone */ }
  }
}

function resolveUpdateUrl(url) {
  let u = String(url || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) {
    const base = (process.env.BLASTI_CLOUD_URL || CLOUD_BASE_URL || '').replace(/\/+$/, '');
    if (base) u = base + (u.startsWith('/') ? u : '/' + u);
  }
  return u;
}

ipcMain.handle('updates:check', async (_e, payload) => {
  const checkStartedAt = Date.now();
  try {
    const base = (process.env.BLASTI_CLOUD_URL || CLOUD_BASE_URL || '').replace(/\/+$/, '');
    if (!base) {
      updateLog('CHECK', 'update check skipped — no cloud URL configured');
      return { success: false, error: 'no-cloud-url' };
    }
    // 0.6.52 — the renderer forwards its APP_API_LEVEL so the server's
    // compatibility map evaluates the DESKTOP app accurately (the old URL
    // omitted apiLevel → appApiLevel:null in the compat block).
    const apiLevel = payload && Number.isFinite(Number(payload.apiLevel)) ? Number(payload.apiLevel) : null;
    const url = `${base}/api/app-versions/check?platform=${UPDATE_PLATFORM}&version=${encodeURIComponent(app.getVersion())}${apiLevel != null ? `&apiLevel=${apiLevel}` : ''}`;
    updateLog('CHECK', 'probing release feed', { url, runningVersion: app.getVersion(), apiLevel: apiLevel ?? 'unknown' });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    clearTimeout(timer);
    if (!res.ok) {
      updateLog('CHECK', 'release feed unreachable', { httpStatus: res.status });
      pushUpdateFailureToCloud('CHECK', 'release feed unreachable', { httpStatus: res.status });
      return { success: false, error: `http-${res.status}` };
    }
    const data = await res.json();
    if (data && data.updateAvailable) {
      // 0.6.52 — THE delta-visibility line: exactly what the server offered
      // (or refused) for this client, so "only full installers" is provable
      // from the logs in one glance.
      const d = data.delta && data.delta.supported && Array.isArray(data.delta.hops) ? data.delta : null;
      updateLog('CHECK', data.delta
        ? (d ? 'update offered WITH delta chain' : 'update offered — delta field present but unusable')
        : 'update offered — delta: null (server published no chain for this client)',
      {
        from: data.currentVersion,
        to: data.latestVersion,
        mandatory: data.isMandatory === true,
        installerBytes: data.fileSize || 0,
        installerHash: String(data.fileHash || '').slice(0, 12) || 'none',
        deltaOffered: d ? `${d.hops.length} hop(s)` : 'none',
        deltaBytes: d ? d.totalSize : 0,
        deltaChain: d ? d.hops.map((h) => `${h.fromVersion}→${h.toVersion}@${h.size}B`).join(' + ') : undefined,
        deltaRuntimeKey: d ? d.runtimeKey : undefined,
        // 0.6.56 — the server's own refusal word (no-deltas-published /
        // no-verifiable-chain / …) logged verbatim so field logs answer WHY
        // without a round trip to the server.
        serverReason: d ? undefined : String(data.deltaUnavailableReason || 'none'),
        serverSaysCompatible: data.compat ? data.compat.compatible : 'unknown',
        tookMs: Date.now() - checkStartedAt,
      });
      console.log('[BLASTI Desktop] updates:check →', `v${data.currentVersion} → v${data.latestVersion} (mandatory: ${data.isMandatory}, delta: ${d ? d.hops.length + ' hops' : 'none'})`);
    } else {
      updateLog('CHECK', 'app is up to date', { runningVersion: data && data.currentVersion, tookMs: Date.now() - checkStartedAt });
      console.log('[BLASTI Desktop] updates:check → up to date');
    }
    return data;
  } catch (err) {
    updateLog('CHECK', 'update check failed', { error: (err && err.message) || String(err), tookMs: Date.now() - checkStartedAt });
    pushUpdateFailureToCloud('CHECK', 'update check failed', { error: (err && err.message) || String(err) });
    console.warn('[BLASTI Desktop] updates:check failed:', err && err.message);
    return { success: false, error: (err && err.message) || 'check-failed' };
  }
});

ipcMain.handle('updates:download', async (_e, payload) => {
  const { url, version, fileHash, fileSize } = payload || {};
  const resolved = resolveUpdateUrl(url);
  if (!resolved) {
    updateLog('DOWNLOAD', 'rejected — no download URL', { version });
    return { status: 'error', error: 'missing-url' };
  }
  if (activeUpdateDownload) {
    updateLog('DOWNLOAD', 'rejected — another download is already running', { runningVersion: activeUpdateDownload.version, requestedVersion: version });
    return { status: 'busy', version: activeUpdateDownload.version };
  }

  sweepStaleLauncherCopies(); // 0.6.57 — one-shot launch copies never pile up
  const fileName = path.basename(resolved.split('?')[0]) || `BLASTI-Setup-${version || 'update'}.exe`;
  const dest = path.join(UPDATES_DIR(), /^BLASTI-Setup-.*\.exe$/i.test(fileName) ? fileName : `BLASTI-Setup-${version || 'update'}.exe`);
  try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch { /* exists */ }

  activeUpdateDownload = { version: version || '', url: resolved, dest, fileHash: String(fileHash || ''), fileSize: Number(fileSize || 0) };
  // 0.6.52 — record WHO asked for a full installer and with what integrity
  // metadata; paired with the renderer's [update:decision] line this proves
  // whether the full path was chosen because the server offered no delta.
  updateLog('DOWNLOAD', 'full installer download started', {
    version,
    url: resolved,
    dest,
    expectedBytes: Number(fileSize || 0),
    expectedSha256: String(fileHash || '').slice(0, 12) || 'none',
  });
  console.log('[BLASTI Desktop] updates:download →', resolved, '→', dest);
  const downloadStartedAt = Date.now();
  (async () => {
    let lastSentPercent = -1;
    let lastSentAt = 0;
    const emit = (received, total) => {
      const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
      const now = Date.now();
      if (percent !== lastSentPercent && (now - lastSentAt > 250 || percent === 100)) {
        lastSentPercent = percent;
        lastSentAt = now;
        sendUpdateProgress({ status: 'downloading', percent, receivedBytes: received, totalBytes: total, version: activeUpdateDownload.version });
      }
    };
    try {
      // DOWNLOAD ENGINE (0.7.20) — ONE server-side session id for the whole
      // installer download (3 parallel Range parts or the single-stream
      // fallback) so the cloud fair-share governor counts THIS download as
      // ONE user, not three parallel ones.
      const sessionHeaders = { 'X-Blasti-Dl-Session': `win-${Date.now().toString(36)}-${cryptoRandomId()}` };
      updateLog('DOWNLOAD', 'download session started', { sessionId: sessionHeaders['X-Blasti-Dl-Session'] });
      const received = await downloadUpdateFile(resolved, dest, emit, { sessionHeaders });
      lastDownloadedInstaller = dest;
      updateLog('DOWNLOAD', 'installer fully downloaded', {
        version,
        bytes: received,
        seconds: ((Date.now() - downloadStartedAt) / 1000).toFixed(1),
        avgSpeed: `${Math.round(received / Math.max(1, Date.now() - downloadStartedAt) / 1024)}KB/s`,
      });
      // INSTALL FIX (0.6.30): the field bug "app closes and nothing happens"
      // was a CORRUPTED installer reaching the NSIS run — /S fails instantly and
      // silently, the app had already quit. Verify size + sha256 BEFORE the
      // downloaded state is announced; a bad file is deleted and re-downloadable.
      const verify = await verifyDownloadedInstaller(dest, activeUpdateDownload.fileHash, activeUpdateDownload.fileSize);
      if (!verify.ok) {
        updateLog('VERIFY', 'downloaded installer FAILED the integrity check — deleted', { version, error: verify.error, expectedBytes: Number(fileSize || 0) });
        console.warn('[BLASTI Desktop] update download FAILED INTEGRITY CHECK:', verify.error);
        // 0.6.56 — AV-scan-lock-proof delete (retry + rename aside) and drop
        // any pending-install manifest pointing at the discarded file.
        safeUnlinkSync(dest);
        try { fs.unlinkSync(path.join(UPDATES_DIR(), 'pending-install.json')); } catch { /* absent */ }
        lastDownloadedInstaller = null;
        requestRendererLogFlush();
        pushUpdateFailureToCloud('VERIFY', 'downloaded installer FAILED the integrity check — deleted', { version, error: verify.error });
        sendUpdateProgress({ status: 'error', error: verify.error, version: activeUpdateDownload.version });
        return;
      }
      updateLog('VERIFY', 'downloaded installer integrity OK', { version, bytes: received, sha256: verify.sha256.slice(0, 12), motwRemoved: stripZoneIdentifier(dest) });
      // UPDATE-0.6.56 — pin the verified bytes so boot-time self-heal only
      // ever launches a file whose sha256 PROVABLY matches what we verified
      // here (a partial download from an earlier failed attempt used to be
      // runnable by self-heal: size>0 and 60s old was its entire test).
      try {
        fs.writeFileSync(path.join(UPDATES_DIR(), 'pending-install.json'), JSON.stringify({
          version: version || '',
          fileName: path.basename(dest),
          sha256: verify.sha256,
          size: received,
          verifiedAt: Date.now(),
        }));
      } catch { /* manifest is an optimization — self-heal falls back to legacy rules */ }
      sendUpdateProgress({ status: 'downloaded', percent: 100, receivedBytes: received, totalBytes: received, filePath: dest, version: activeUpdateDownload.version });
      for (const win of BrowserWindow.getAllWindows()) {
        try { if (!win.isDestroyed()) win.webContents.send('update:downloaded', { filePath: dest, version: activeUpdateDownload.version }); } catch { /* window gone */ }
      }
      console.log('[BLASTI Desktop] update downloaded + verified:', dest, `(${received} bytes, sha256 ${verify.sha256.slice(0, 12)}…)`);
    } catch (err) {
      updateLog('DOWNLOAD', 'installer download failed', { version, error: (err && err.message) || String(err) });
      pushUpdateFailureToCloud('DOWNLOAD', 'installer download failed', { version, error: (err && err.message) || String(err) });
      console.warn('[BLASTI Desktop] update download failed:', err && err.message);
      sendUpdateProgress({ status: 'error', error: (err && err.message) || 'download-failed', version: activeUpdateDownload ? activeUpdateDownload.version : '' });
      safeUnlinkSync(dest);
      try { fs.unlinkSync(path.join(UPDATES_DIR(), 'pending-install.json')); } catch { /* absent */ }
    } finally {
      activeUpdateDownload = null;
    }
  })();
  return { status: 'started', dest };
});

/** INSTALL FIX — size + sha256 gate every downloaded installer must pass. */
async function verifyDownloadedInstaller(filePath, expectedHash, expectedSize) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return { ok: false, error: 'empty-download' };
    if (expectedSize && stat.size !== expectedSize) {
      return { ok: false, error: `size-mismatch (${stat.size} != ${expectedSize})` };
    }
    const sha256 = await sha256File(filePath);
    if (expectedHash && expectedHash.length >= 16 && sha256 !== expectedHash) {
      return { ok: false, error: `hash-mismatch (got ${sha256.slice(0, 12)}…, want ${String(expectedHash).slice(0, 12)}…)`, sha256 };
    }
    return { ok: true, sha256 };
  } catch (err) {
    return { ok: false, error: `verify-failed: ${(err && err.message) || err}` };
  }
}

// ─── Fast parallel update downloader ─────────────────────────────────────────────────────
// The old single-connection fetch felt dramatically slower than the browser
// download from the landing page on long-fat links (single TCP stream on a
// high-latency route). This downloader:
//   • uses Electron's net.fetch (system proxy + HTTP/2 aware) when available,
//   • probes Range support and downloads in PARALLEL chunks (multiplies the
//     effective throughput exactly like a browser's parallel-connection
//     behaviour),
//   • falls back to a single resumed stream (Range: bytes=<have>-) when the
//     server ignores ranges or a chunk fails,
//   • never buffers the file in memory (positional fs writes / streaming).
//
// SPEED ROUND (0.6.65) — DELTA PATCHES WERE THE SLOW ONES. Full installers
// (≥ 8 MB) took the parallel-range path and matched browser speed, but delta
// hop patches are usually a few hundred KB … a few MB — ALWAYS below the old
// 8 MB threshold, so every hop downloaded over ONE TCP stream. On a
// long-fat route (client ↔ VPS with high RTT) a small transfer never leaves
// TCP slow-start, so per-hop throughput stayed low no matter how good the
// link was — the exact "delta slow, full installer fast" report.
// Fix: every caller now carries its own parallelism profile:
//   • installers (unchanged): threshold 8 MB, 3 parts, ≥ 1 MB per part,
//   • delta hops: threshold 256 KB, up to 6 parts, ≥ 128 KB per part — a
//     512 KB patch downloads over 4 concurrent streams, a 4 MB patch over 6,
//     so even one-hop patches now fill the pipe like the browser does.
//
// SPEED ROUND 2 (0.6.78) — STILL SLOW IN THE FIELD ("30 s for 2-3 MB while
// the landing-page installer pulls at line speed"). Three compounding costs
// the 0.6.65 profile could not remove:
//   1. every hop paid a full PROBE round trip (Range: bytes=0-0) before the
//      first payload byte — pure latency tax when the size is already known
//      from the /check manifest (hop.size / fileSize),
//   2. a multi-hop chain downloaded its hops ONE AFTER ANOTHER, so total
//      time = Σ(hop) instead of max(hop) — 5 small hops each re-entering
//      TCP slow-start on its own connection is exactly "2-3 MB in 30 s",
//   3. a failed parallel attempt left the file PREALLOCATED to its full
//      size, so the single-stream fallback resumed at Range: bytes=<full>
//      → HTTP 416 → the whole delta hard-failed → 155 MB installer.
// Fixes here: probe is SKIPPED whenever the size is known, the fallback
// resets the partial file, parts carry one inline retry, and the delta
// chain handler (updates:install-delta) downloads all hops CONCURRENTLY.
const UPDATE_PARALLEL_MIN_BYTES = 8 * 1024 * 1024;
const UPDATE_PARTS = 4;
const UPDATE_MIN_PART_BYTES = 1024 * 1024;
const DELTA_PARALLEL_MIN_BYTES = 256 * 1024;
const DELTA_MAX_PARTS = 4;
const DELTA_MIN_PART_BYTES = 128 * 1024;
/** Parallelism profile for delta hop patches (see speed-round note above). */
const DELTA_DOWNLOAD_OPTS = { parallelMinBytes: DELTA_PARALLEL_MIN_BYTES, maxParts: DELTA_MAX_PARTS, minPartBytes: DELTA_MIN_PART_BYTES };

function updateFetch(url, init) {
  // Electron net.fetch honors the OS proxy and TLS stack — prefer it; the
  // global (undici) fetch is the universal fallback (dev + tests).
  try {
    const { net } = require('electron');
    if (net && typeof net.fetch === 'function') return net.fetch(url, init);
  } catch { /* not available — fall through */ }
  return fetch(url, init);
}

// DOWNLOAD ENGINE (0.7.20) — server-busy-aware fetch wrapper.
// The fair-share governor answers 429 + Retry-After ONLY beyond the overload
// ceiling (flash-crowd guard, ~256 streams). Every update transport (parallel
// Range parts, single stream, delta hops) now flows through this wrapper:
// it honors the hint, waits, retries up to 3 times, and never fights the
// governor with an immediate hammer-loop (which would degrade every other
// user's download too).
async function updateFetchWithBusyRetry(url, init, logCtx) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await updateFetch(url, init);
    if (res.status !== 429) return res;
    try { await res.body?.cancel(); } catch { /* drained or gone */ }
    const retryAfter = Math.min(15, Math.max(1, Number(res.headers.get('retry-after') || 4)));
    if (attempt < 3) {
      const waitMs = retryAfter * 1000 + Math.floor(Math.random() * 500);
      console.warn(`[BLASTI Desktop] download server busy (429) — waiting ${waitMs}ms (${logCtx || ''})`);
      updateLog('DOWNLOAD', 'download-server-busy — honoring retry-after', { logCtx: logCtx || '', retryAfter, attempt });
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  // Last response seen was 429 — return it; the caller's normal error path
  // handles it (http-429) exactly like any other HTTP failure.
  return new Response('download-server-busy', { status: 429, headers: { 'retry-after': '5' } });
}

// DOWNLOAD ENGINE (0.7.20) — collision-free session token without a crypto
// import dance: timestamp + 96 bits of OS randomness, base36'd for headers.
function cryptoRandomId() {
  try {
    const buf = require('crypto').randomBytes(12);
    return buf.toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
  } catch {
    return Math.random().toString(36).slice(2, 12);
  }
}

function semverGreaterThan(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

async function downloadUpdateFile(url, dest, emit, opts, knownSize) {
  // Per-caller parallelism profile (0.6.65) — installers keep the proven
  // 8 MB / 3-part defaults; delta hop patches pass a much lower threshold so
  // small patches also download over several concurrent streams.
  // DOWNLOAD ENGINE (0.7.20) — opts.sessionHeaders (X-Blasti-Dl-Session)
  // rides EVERY part request so the server's fair-share governor counts the
  // parallel parts of THIS download as ONE session (the server refuses to
  // let parallelism buy more than the client's fair share).
  const o = opts || {};
  const parallelMinBytes = Number(o.parallelMinBytes) || UPDATE_PARALLEL_MIN_BYTES;
  const maxParts = Math.max(UPDATE_PARTS, Number(o.maxParts) || UPDATE_PARTS);
  const minPartBytes = Math.max(64 * 1024, Number(o.minPartBytes) || UPDATE_MIN_PART_BYTES);
  const sessionHeaders = (o.sessionHeaders && typeof o.sessionHeaders === 'object') ? o.sessionHeaders : {};

  const fallbackToSingleStream = (err) => {
    console.warn('[BLASTI Desktop] parallel download failed — falling back to single stream:', err && err.message);
    // SPEED ROUND 2 (0.6.78) — the parallel path preallocates the file to
    // its FULL size, so a partial attempt must not leak that length into
    // the resuming single stream (it would resume at bytes=<full> → 416 →
    // hard failure). Reset to a clean slate; a 2-3 MB patch re-pulls in a
    // blink compared to the old total-failure → 155 MB installer fallback.
    try { fs.unlinkSync(dest); } catch { /* gone */ }
    return downloadSingleStream(url, dest, emit, sessionHeaders);
  };

  const tryParallel = async (total) => {
    const parts = Math.max(1, Math.min(maxParts, Math.ceil(total / minPartBytes)));
    if (parts <= 1) return null;
    return downloadParallelRanges(url, dest, total, emit, parts, sessionHeaders);
  };

  // SPEED ROUND 2 (0.6.78) — KNOWN SIZE → SKIP THE PROBE ENTIRELY. Every
  // delta hop carries `size` in the /check manifest and installers carry
  // fileSize; probing Range support costs a full round trip per hop before
  // byte one. With the size in hand we fire the ranged parts straight away;
  // a server that ignores Range simply 200s them and we fall back below.
  const size = Number(knownSize) > 0 ? Number(knownSize) : 0;
  if (size >= parallelMinBytes) {
    try {
      const got = await tryParallel(size);
      if (got != null) return got;
    } catch (err) {
      return await fallbackToSingleStream(err);
    }
  }

  // Unknown size → probe (size + Range support in one cheap ranged request).
  let total = 0;
  let ranges = false;
  if (!size) {
    try {
      const probe = await updateFetch(url, { headers: { Range: 'bytes=0-0' }, redirect: 'follow' });
      if (probe.status === 206) {
        ranges = true;
        const cr = probe.headers.get('content-range') || '';
        const m = /\/(\d+)\s*$/.exec(cr);
        if (m) total = parseInt(m[1], 10);
      } else if (probe.ok) {
        total = Number(probe.headers.get('content-length') || 0);
      }
      try { await probe.body?.cancel(); } catch { /* already closed */ }
    } catch { /* probe failure is non-fatal — the real request rechecks */ }

    // File + server-side ranges → parallel chunked download. The part count
    // is ADAPTIVE (0.6.65): never more than maxParts, never fewer than one
    // part per minPartBytes — a 300 KB patch at the 128 KB floor → 3 parts.
    if (ranges && total >= parallelMinBytes) {
      try {
        const got = await tryParallel(total);
        if (got != null) return got;
      } catch (err) {
        return await fallbackToSingleStream(err);
      }
    }
  }

  return downloadSingleStream(url, dest, emit, sessionHeaders);
}

async function downloadParallelRanges(url, dest, total, emit, parts = UPDATE_PARTS, sessionHeaders = {}) {
  const partList = [];
  const boundaries = [];
  for (let i = 0; i <= parts; i++) boundaries.push(Math.round((total * i) / parts));
  for (let i = 0; i < parts; i++) {
    partList.push({ start: boundaries[i], end: boundaries[i + 1] - 1, received: 0 });
  }
  // Preallocate the file to the exact final size so positional writes never
  // race ahead of the file length.
  try {
    const fd0 = fs.openSync(dest, 'w');
    fs.truncateSync(fd0, total);
    fs.closeSync(fd0);
  } catch { /* keep going — writes still create it */ }

  const receivedRef = { value: 0 };
  const throttle = { last: 0 };
  await Promise.all(partList.map(async (part) => {
    // SPEED ROUND 2 (0.6.78) — one inline retry per part: a single dropped
    // range (transient 5xx, proxy hiccup, short read) no longer scraps the
    // whole parallel attempt and demotes the download to one slow stream.
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // 0.7.20 — session header rides every Range part (one governor
        // session per download) + busy-retry wrapper handles a 429 storm
        // politely instead of scrapping the whole parallel attempt.
        const res = await updateFetchWithBusyRetry(url, {
          headers: { Range: `bytes=${part.start}-${part.end}`, ...sessionHeaders },
          redirect: 'follow',
        }, `part ${part.start}-${part.end}`);
        if (res.status !== 206) {
          // 0.6.56 — cancel the undrained body so the socket is released
          // before the retry path opens new ranges.
          try { await res.body?.cancel(); } catch { /* already gone */ }
          throw new Error(`range-http-${res.status}`);
        }
        const nodeStream = require('stream').Readable.fromWeb(res.body);
        await new Promise((resolveP, rejectP) => {
          let fd = -1;
          // SPEED ROUND 2 — fd opens lazily on the first data chunk and is
          // closed on EVERY exit path: a writeSync throw mid-part used to
          // leak the descriptor and keep the file locked on Windows.
          const closeFd = () => { try { if (fd >= 0) fs.closeSync(fd); } catch { /* closed */ } fd = -1; };
          let pos = part.start;
          nodeStream.on('data', (chunk) => {
            try {
              if (fd < 0) fd = fs.openSync(dest, 'r+');
              fs.writeSync(fd, chunk, 0, chunk.length, pos);
            } catch (err) {
              try { nodeStream.destroy(); } catch { /* gone */ }
              closeFd();
              rejectP(err);
              return;
            }
            pos += chunk.length;
            part.received = pos - part.start;
            receivedRef.value += chunk.length;
            const now = Date.now();
            if (now - throttle.last > 250) {
              throttle.last = now;
              emit(Math.min(receivedRef.value, total), total);
            }
          });
          nodeStream.on('error', (e) => { try { nodeStream.destroy(); } catch { /* gone */ } closeFd(); rejectP(e); });
          nodeStream.on('end', () => { closeFd(); resolveP(); });
        });
        if (part.start + part.received !== part.end + 1) throw new Error('range-short-read');
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        part.received = 0;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (lastErr) throw lastErr;
  }));
  return total;
}

async function downloadSingleStream(url, dest, emit, sessionHeaders = {}) {
  // Resume: keep an existing partial file and continue from its length.
  let have = 0;
  try { have = fs.statSync(dest).size; } catch { /* fresh download */ }
  const res = await updateFetchWithBusyRetry(url, have > 0
    ? { headers: { Range: `bytes=${have}-`, ...sessionHeaders }, redirect: 'follow' }
    : { headers: { ...sessionHeaders }, redirect: 'follow' }, 'single-stream');
  if (!res.ok) throw new Error(`http-${res.status}`);
  const resumed = res.status === 206;
  if (!resumed && have > 0) { try { fs.unlinkSync(dest); } catch { /* gone */ } have = 0; }
  const total = resumed
    ? (parseInt((/\/(\d+)\s*$/.exec(res.headers.get('content-range') || '') || [])[1] || '0', 10))
    : Number(res.headers.get('content-length') || 0) + have;
  let received = have;
  emit(received, total);
  const fileStream = fs.createWriteStream(dest, resumed ? { flags: 'r+', start: have } : { flags: 'w' });
  const nodeStream = require('stream').Readable.fromWeb(res.body);
  await new Promise((resolveP, rejectP) => {
    // 0.6.56 — FIELD ROOT CAUSE of installer files left LOCKED on Windows
    // ("this file is being used by another app" on the manual install): on a
    // network/pipe error the write stream was never destroyed — its open fd
    // kept the partial file locked, fs.unlinkSync failed silently and the
    // stale BLASTI-Setup-*.exe lingered for self-heal to trip over. Every
    // failure path now tears BOTH streams down before rejecting.
    const fail = (err) => {
      try { nodeStream.destroy(); } catch { /* gone */ }
      try { fileStream.destroy(); } catch { /* gone */ }
      rejectP(err);
    };
    nodeStream.on('data', (chunk) => {
      received += chunk.length;
      fileStream.write(chunk);
      emit(received, total);
    });
    nodeStream.on('error', fail);
    fileStream.on('error', fail);
    nodeStream.on('end', () => { try { fileStream.end(() => resolveP()); } catch { resolveP(); } });
  });
  return received;
}

/**
 * INSTALL FIX (0.6.30) — the OLD flow quit unconditionally 300 ms after
 * spawning the installer, so every spawn failure looked like "the app just
 * closed". The rewrite:
 *   1. verifies the downloaded installer again before touching it,
 *   2. only schedules app.quit() AFTER the spawned helper process is
 *      CONFIRMED alive (pid + still running 900 ms later),
 *   3. returns { ok:false } instead of quitting when every launcher leg
 *      fails — the renderer keeps running, tells the user, and offers the
 *      manual "open installer file" fallback (updates:open-installer).
 */
async function installDownloadedUpdate() {
  const installer = lastDownloadedInstaller || (() => {
    try {
      // 0.6.57 — exclude the `blasti-update-*` namespace (fresh-copy launch
      // candidates, stray old waiter copies) from the newest-artifact guess.
      const files = fs.readdirSync(UPDATES_DIR()).filter((f) => /\.(exe|dmg|appimage|deb)$/i.test(f) && !/^blasti-update-/i.test(f))
        .map((f) => ({ f, t: fs.statSync(path.join(UPDATES_DIR(), f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      return files.length ? path.join(UPDATES_DIR(), files[0].f) : null;
    } catch { return null; }
  })();
  if (!installer || !fs.existsSync(installer)) {
    updateLog('INSTALL', 'refused — no downloaded installer on disk', { requestedPath: installer || 'none' });
    return { ok: false, error: 'no-download' };
  }

  const stat = fs.statSync(installer);
  if (!stat.isFile() || stat.size === 0) {
    console.warn('[BLASTI Desktop] updates:install → downloaded file is empty/corrupt, refusing to quit:', installer);
    updateLog('INSTALL', 'refused — downloaded file is empty/corrupt, deleted', { installer, bytes: stat.size });
    safeUnlinkSync(installer);
    try { fs.unlinkSync(path.join(UPDATES_DIR(), 'pending-install.json')); } catch { /* absent */ }
    lastDownloadedInstaller = null;
    return { ok: false, error: 'corrupt-download' };
  }
  const perUser = isPerUserWindowsInstall();
  console.log('[BLASTI Desktop] updates:install → installing:', installer, `(${stat.size} bytes)`);
  updateLog('INSTALL', 'install requested — launcher legs follow', {
    installer,
    bytes: stat.size,
    packaged: app.isPackaged,
    installKind: process.platform === 'win32' ? (perUser ? 'per-user (LOCALAPPDATA)' : 'per-machine (Program Files)') : process.platform,
    mtimeAgeSec: Math.round((Date.now() - stat.mtimeMs) / 1000),
  });

  const procAlive = (pid, confirmAfterMs = 900) => new Promise((resolve) => {
    try {
      process.kill(pid, 0); // signal 0 = existence probe
      setTimeout(() => {
        try { process.kill(pid, 0); resolve(true); } catch { resolve(false); }
      }, confirmAfterMs);
    } catch { resolve(false); }
  });

  // UPDATE-0.6.56 — prove the waiter BOOOTED, not merely that the pid exists.
  // A pid alive at 900ms says nothing: Chromium needs ICU data, V8 snapshots,
  // pak bundles and DLLs beside the exe (pre-0.6.56 the lone exe+asar copy
  // CHECK-failed and died instantly), and AV suites can suspend/kill the
  // fresh copy inside that window. runUpdateWaiterMode now writes
  // waiter-heartbeat.json the moment the copied runtime comes up; poll it for
  // up to 6s and fall back to pid aliveness only as a last resort.
  const waiterAlive = (pid) => new Promise((resolve) => {
    const hbPath = path.join(UPDATES_DIR(), 'waiter-heartbeat.json');
    const startedAt = Date.now();
    try { fs.rmSync(hbPath, { force: true }); } catch { /* absent */ }
    const poll = () => {
      try {
        const hb = JSON.parse(fs.readFileSync(hbPath, 'utf8'));
        if (hb && hb.pid === pid && hb.startedAt >= startedAt - 1500) { resolve(true); return; }
      } catch { /* heartbeat not written yet */ }
      if (Date.now() - startedAt >= 6000) {
        try { process.kill(pid, 0); resolve(true); } catch { resolve(false); }
        return;
      }
      setTimeout(poll, 250);
    };
    poll();
  });

  const quitForUpdate = () => {
    setTimeout(() => { try { app.quit(); } catch { /* already quitting */ } }, 300);
  };

  if (process.platform === 'win32') {
    // UPDATE-0.6.14 — per-user installs (the DEFAULT for this app:
    // nsis.perMachine:false) go through the self-contained Electron waiter:
    // copy of our own exe that waits for this process to exit, runs the NSIS
    // installer with /S directly (CreateProcessW — Unicode-safe, no cmd /
    // PowerShell interpreter for an AV to block), waits for it to finish and
    // relaunches the app. FIELD ROOT CAUSE of "app closes and nothing
    // happens": the previous flow depended on `powershell -EncodedCommand`,
    // which endpoint antivirus suites heuristically kill, leaving the
    // installer unlaunched with no visible error.
    if (app.isPackaged && perUser) {
      const pid = spawnUpdateWaiter(installer);
      if (pid && await waiterAlive(pid)) {
        console.log('[BLASTI Desktop] update waiter confirmed booted (heartbeat, pid', pid + ') — quitting for install');
        updateLog('INSTALL-LEG', 'waiter leg CONFIRMED booted (heartbeat) — quitting for install', { pid });
        quitForUpdate();
        return { ok: true };
      }
      console.warn('[BLASTI Desktop] update waiter never booted — trying the shell leg');
      updateLog('INSTALL-LEG', 'waiter leg FAILED (no heartbeat within 6s — boot crash or AV kill) — trying shell leg', { pid: pid || 'none' });
      pushUpdateFailureToCloud('INSTALL-LEG', 'waiter leg FAILED (no heartbeat within 6s — boot crash or AV kill)', { pid: pid || 'none' });
    }
    // UPDATE-0.6.57 — LEG 2: WAIT + DIRECT SPAWN. If the installer is still
    // held by another process (sharing violation — the endpoint AV finishing
    // a real-time scan of a fresh 160+ MB exe is the usual holder; the
    // 0.6.55 field log shows such locks outliving TWO shell attempts AND the
    // manual open), wait up to 45s for release first. Then spawn the NSIS
    // wizard DIRECTLY (CreateProcessW — the same call the waiter uses
    // internally): shell.openPath's ShellExecute layer is where SmartScreen
    // reputation checks and AV shell hooks delay/deny fresh unsigned
    // installers ("Failed to open path" after ~20s in the field log); a
    // direct spawn skips that layer entirely.
    if (app.isPackaged) {
      sweepStaleLauncherCopies();
      const lock = await waitForInstallerUnlock(installer);
      const cpDirect = require('child_process');
      let spawnErr = '';
      let wizardPid = 0;
      try {
        const child = cpDirect.spawn(installer, [], { detached: true, stdio: 'ignore' });
        child.on('error', () => { /* async exec failure — procAlive() below decides */ });
        child.unref();
        wizardPid = child.pid || 0;
      } catch (err) { spawnErr = (err && err.message) || String(err); }
      updateLog('INSTALL-LEG', 'direct spawn leg (CreateProcessW wizard — no ShellExecute)', { installer, wizardPid: wizardPid || 'none', spawnThrow: spawnErr || undefined, wasLocked: lock.locked, lockWaitMs: lock.waitedMs });
      if (wizardPid && await procAlive(wizardPid, 2000)) {
        console.log('[BLASTI Desktop] installer wizard spawned directly (pid', wizardPid + ') — quitting for install');
        updateLog('INSTALL-LEG', 'direct spawn leg CONFIRMED alive — quitting for install', { pid: wizardPid });
        sendUpdateProgress({ status: 'installing', version: '' });
        quitForUpdate();
        return { ok: true, via: 'direct-spawn-wizard' };
      }
      if (!spawnErr) spawnErr = wizardPid ? 'process died within 2s' : 'spawn returned no pid';
      updateLog('INSTALL-LEG', 'direct spawn leg FAILED — trying the shell leg', { wizardPid: wizardPid || 'none', error: spawnErr });
    }
    // Fallbacks: dev runs (not packaged), per-machine (Program Files) installs
    // (the PowerShell leg elevates via UAC — a non-elevated silent install
    // into Program Files ALWAYS fails silently), or a failed waiter copy.
    // 0.6.46 — AV-PROOF MIDDLE LEG: ShellExecute the installer EXACTLY like a
    // user double-click (explorer → CreateProcessW via the shell). Field
    // reports show endpoint AV suites heuristically kill BOTH remaining legs:
    // the freshly-copied waiter exe (unsigned exe appearing in
    // %APPDATA%\BLASTI\updates\) AND powershell.exe -EncodedCommand. Opening
    // the installer through the shell gives the assisted NSIS wizard
    // (oneClick:false) — the user clicks Install, elevation (per-machine) is
    // requested BY THE WIZARD (allowElevation:true), and the finish page
    // relaunches the app. No script, no suspicious process for an AV to shoot.
    if (app.isPackaged) {
      // 0.6.52 — evidence snapshot BEFORE the shell leg: if the file vanished
      // between download and here, endpoint AV quarantined the installer and
      // every leg after this is doomed. Record it explicitly.
      const preStat = (() => { try { const s = fs.statSync(installer); return { exists: true, bytes: s.size }; } catch { return { exists: false, bytes: 0 }; } })();
      // 0.6.56 — strip Mark-of-the-Web before ShellExecute: SmartScreen scans
      // the zone ad and can delay/deny an unsigned fresh installer for tens
      // of seconds ("Failed to open path"). Harmless when the stream is absent.
      const motwStripped = stripZoneIdentifier(installer);
      updateLog('INSTALL-LEG', 'shell.openPath leg starting (visible NSIS wizard)', { installer, preStatExists: preStat.exists, preStatBytes: preStat.bytes, motwStripped });
      // UPDATE-0.6.57 — the shared launcher: original → fresh copy → settle
      // retries, each with a lock-probe verdict in the log (replaces the old
      // single 2s retry that the 2-minute field lock defeated).
      const shellResult = await openInstallerViaShellWithFallbacks(installer, (msg, extra) => updateLog('INSTALL-LEG', msg, extra));
      if (shellResult.ok) {
        console.log('[BLASTI Desktop] installer opened through the shell (' + shellResult.via + ') — quitting for install');
        updateLog('INSTALL-LEG', 'shell.openPath leg SUCCEEDED — quitting for install', { via: shellResult.via, target: shellResult.target });
        sendUpdateProgress({ status: 'installing', version: '' });
        quitForUpdate();
        return { ok: true, via: 'shell-wizard' };
      }
      const postExists = fs.existsSync(installer);
      // AV-QUARANTINE SIGNAL: openPath failed AND the file disappeared while
      // the shell call ran (~seconds of AV scanning) → say so in the log.
      updateLog('INSTALL-LEG', 'shell.openPath leg failed (original + fresh copy + settle retries exhausted)', {
        error: shellResult.error,
        lastTarget: shellResult.target,
        installerStillExists: postExists,
        avQuarantineSuspected: preStat.exists && !postExists,
      });
      console.warn('[BLASTI Desktop] shell.openPath leg failed:', shellResult.error, postExists ? '' : '(installer file VANISHED — AV quarantine suspected)');
    }
    const psPid = spawnSilentWindowsInstall(installer, { elevate: app.isPackaged && !perUser });
    if (psPid && await procAlive(psPid, 2000)) {
      console.log('[BLASTI Desktop] PowerShell installer leg confirmed alive (pid', psPid + ') — quitting for install');
      updateLog('INSTALL-LEG', 'PowerShell leg CONFIRMED alive — quitting for install', { pid: psPid });
      quitForUpdate();
      return { ok: true };
    }
    // 0.6.56 — the PS leg's failure used to be SILENT (no log line between
    // "shell.openPath leg failed" and "ALL launcher legs failed"), so field
    // logs could not tell WHICH leg died. powershell.exe -EncodedCommand is a
    // documented AV heuristic kill target — say so explicitly.
    updateLog('INSTALL-LEG', 'PowerShell leg FAILED (spawn failed or died quickly — AV heuristics suspected)', { pid: psPid || 'none' });
    pushUpdateFailureToCloud('INSTALL-LEG', 'PowerShell leg FAILED (spawn failed or died quickly)', { pid: psPid || 'none' });
    // 0.6.30: NEVER quit on a failed spawn — report the failure instead so
    // the user keeps their session and can run the installer manually.
    console.error('[BLASTI Desktop] every installer launcher failed — the app stays open (manual install available)');
    updateLog('INSTALL', 'ALL launcher legs failed — app stays open, manual install fallback armed', {
      installer,
      legs: 'waiter + shell.openPath + PowerShell',
      hint: 'check INSTALL-LEG lines above for the failing leg and error',
    });
    requestRendererLogFlush();
    pushUpdateFailureToCloud('INSTALL', 'ALL launcher legs failed — app stays open, manual install fallback armed', { installer });
    sendUpdateProgress({ status: 'error', error: 'install-spawn-failed', version: '' });
    return { ok: false, error: 'install-spawn-failed' };
  }

  // macOS / Linux: open the artifact with the OS handler.
  updateLog('INSTALL-LEG', 'non-windows: opening artifact via OS handler', { installer });
  let opened = false;
  try { require('child_process').spawn('xdg-open', [installer], { detached: true, stdio: 'ignore' }).unref(); opened = true; } catch { /* fallthrough */ }
  if (!opened) { try { await shell.openPath(installer); opened = true; } catch { /* last try */ } }
  if (!opened) {
    updateLog('INSTALL', 'non-windows launcher failed', { installer });
    return { ok: false, error: 'install-spawn-failed' };
  }
  quitForUpdate();
  return { ok: true };
}

/** True when the running exe lives under %LOCALAPPDATA% (per-user NSIS install). */
function isPerUserWindowsInstall() {
  if (process.platform !== 'win32') return false;
  try {
    const exe = path.resolve(process.execPath).toLowerCase();
    const lad = process.env.LOCALAPPDATA ? path.resolve(process.env.LOCALAPPDATA).toLowerCase() : '';
    return !!lad && exe.startsWith(lad + path.sep);
  } catch { return false; }
}

/**
 * UPDATE-0.6.14 — spawn the detached update waiter (a COPY of this exe so
 * the NSIS install can freely replace the running app's files; the waiter's
 * image name differs from blasti.exe so the installer's silent close-app
 * step never kills it). Returns false when the copy/spawn fails so the
 * caller can fall back to the PowerShell leg.
 *
 * 0.6.38 — FIELD ROOT CAUSE of "تعذّر بدء المُثبِّت تلقائيًا" on packaged
 * per-user installs: the bare exe copy could never boot — a packaged
 * Electron exe loads its bundle from <exe_dir>\resources\app.asar, and the
 * updates dir had no resources/ beside the copy, so the waiter exited
 * instantly (or lingered as the default-app zombie) and EVERY install fell
 * through to the AV-killed PowerShell leg. The copy now carries its own
 * bundle: <updates>\resources\app.asar is copied next to the waiter exe, so
 * it boots the REAL main.js, dispatches runUpdateWaiterMode (which sits
 * before the single-instance lock) and runs the installer — still pure
 * Electron/Node, no cmd.exe/PowerShell for an AV to heuristically block.
 * 0.6.56 — the copy is now a FULL RUNTIME MIRROR (see the FIELD ROOT CAUSE
 * note inside): a lone exe + asar can never boot Electron on Windows.
 */
function spawnUpdateWaiter(installerPath) {
  const cp = require('child_process');
  try {
    fs.mkdirSync(UPDATES_DIR(), { recursive: true });
  } catch { /* exists */ }
  const logFile = path.join(UPDATES_DIR(), 'install-log.txt');
  // UPDATE-0.6.56 — the waiter lives in a FULL RUNTIME MIRROR of the install
  // dir under <updates>\waiter-runtime\ (the exe is carried under the waiter
  // name so the installer's silent close-app step never kills it).
  const runtimeDir = path.join(UPDATES_DIR(), 'waiter-runtime');
  const waiterPath = path.join(runtimeDir, 'blasti-update-waiter.exe');
  try {
    const appDir = path.dirname(process.execPath);
    const exeStat = fs.statSync(process.execPath);
    const srcAsar = path.join(process.resourcesPath || path.join(appDir, 'resources'), 'app.asar');
    if (!fs.existsSync(srcAsar)) throw new Error('app.asar not found next to the running exe');
    const withNoAsar = (fn) => {
      const prev = process.noAsar;
      process.noAsar = true;
      try { return fn(); } finally { process.noAsar = prev; }
    };
    const asarStat = withNoAsar(() => fs.statSync(srcAsar));

    // Housekeeping: the pre-0.6.56 waiter layout (a lone exe + a lone asar
    // directly in updates\) can never boot — remove its leftovers once.
    try { fs.unlinkSync(path.join(UPDATES_DIR(), 'blasti-update-waiter.exe')); } catch { /* absent or locked by an old waiter */ }
    try { fs.rmSync(path.join(UPDATES_DIR(), 'resources'), { recursive: true, force: true }); } catch { /* absent */ }

    // Fast path: an identical mirror from a previous attempt is reusable —
    // a retried install skips a ~300-500 MB recopy. Match on exe + asar size
    // (the two artifacts that change together on every release).
    const markerPath = path.join(runtimeDir, 'marker.json');
    let reused = false;
    try {
      const m = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      const dstAsarProbe = path.join(runtimeDir, 'resources', 'app.asar');
      reused = !!m && m.exeBytes === exeStat.size && m.asarBytes === asarStat.size
        && fs.existsSync(waiterPath)
        && withNoAsar(() => fs.statSync(dstAsarProbe).size) === asarStat.size;
    } catch { reused = false; }

    if (!reused) {
      try { fs.rmSync(runtimeDir, { recursive: true, force: true }); } catch { /* locked — cpSync overwrites below */ }
      fs.mkdirSync(runtimeDir, { recursive: true });
      // 0.6.56 — FIELD ROOT CAUSE of "waiter leg FAILED (spawn failed or
      // process died within 900ms)" on EVERY packaged install: a lone exe +
      // app.asar copy can never boot Electron. The Windows runtime loads
      // icudtl.dat, v8_context_snapshot.bin, snapshot_blob.bin, *.pak,
      // locales\*.pak and a dozen DLLs from the EXE'S OWN DIRECTORY —
      // Chromium CHECK-fails the instant ICU data is missing and exits before
      // main.js ever runs. Mirror the WHOLE install dir instead.
      fs.cpSync(appDir, runtimeDir, {
        recursive: true,
        force: true,
        filter: (src) => {
          if (src === process.execPath) return false;                // copied under the waiter name below
          if (/^Uninstall /i.test(path.basename(src))) return false; // NSIS uninstaller
          return src !== srcAsar;                                    // app.asar is copied RAW below
        },
      });
      fs.copyFileSync(process.execPath, waiterPath);
      if (fs.statSync(waiterPath).size !== exeStat.size) throw new Error('waiter exe copy truncated');
      // 0.6.52 (kept) — process.noAsar=true is Electron's documented escape
      // hatch: while set, the .asar fs patch is bypassed and the raw file
      // copies. ALL size stats run INSIDE the bypass too — statting through
      // the patch returns the synthetic 0-byte archive root, which made the
      // old truncation check vacuous (logged bytes=0) and let a truncated
      // copy pass silently.
      withNoAsar(() => fs.copyFileSync(srcAsar, path.join(runtimeDir, 'resources', 'app.asar')));
      const dstBytes = withNoAsar(() => fs.statSync(path.join(runtimeDir, 'resources', 'app.asar')).size);
      if (dstBytes !== asarStat.size) throw new Error('app.asar copy truncated');
      try {
        fs.writeFileSync(markerPath, JSON.stringify({ exeBytes: exeStat.size, asarBytes: asarStat.size, at: Date.now() }));
      } catch { /* marker is an optimization only */ }
      updateLog('INSTALL-LEG', 'waiter runtime mirrored (full Electron runtime beside the exe)', { runtimeDir, exeBytes: exeStat.size, asarBytes: asarStat.size, reused: false });
    } else {
      updateLog('INSTALL-LEG', 'waiter runtime REUSED (marker matched — no recopy)', { runtimeDir, exeBytes: exeStat.size, asarBytes: asarStat.size, reused: true });
    }
  } catch (err) {
    console.warn('[BLASTI Desktop] waiter copy failed — falling back to next leg:', err && err.message);
    updateLog('INSTALL-LEG', 'waiter copy FAILED — falling back to next leg', { error: (err && err.message) || String(err) });
    pushUpdateFailureToCloud('INSTALL-LEG', 'waiter copy FAILED — falling back to next leg', { error: (err && err.message) || String(err) });
    return null;
  }
  try {
    const child = cp.spawn(
      waiterPath,
      ['--blasti-update-waiter', String(process.pid), installerPath, process.execPath, logFile],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.on('error', (err) => console.warn('[BLASTI Desktop] waiter spawn error:', err.message));
    child.unref();
    if (!child.pid) {
      updateLog('INSTALL-LEG', 'waiter spawn returned no pid', { waiterPath });
      return null;
    }
    console.log('[BLASTI Desktop] update waiter spawned:', waiterPath, 'pid', child.pid);
    updateLog('INSTALL-LEG', 'waiter spawned (full runtime mirror)', { waiterPath, pid: child.pid });
    return child.pid;
  } catch (err) {
    console.warn('[BLASTI Desktop] waiter spawn failed — falling back to PowerShell leg:', err && err.message);
    updateLog('INSTALL-LEG', 'waiter spawn THREW — falling back to next leg', { error: (err && err.message) || String(err) });
    return null;
  }
}

/**
 * UPDATE-0.6.14 — runUpdateWaiterMode lives near the top of the file (before
 * the single-instance bail-out) because the waiter branch NEVER executes the
 * main-app else block this function used to sit in.
 */

// ─── Windows silent install + relaunch (Unicode-safe) ────────────────────────
// FIELD ROOT CAUSE (updates "succeed" but the old version stays installed):
//   1. The old flow launched the installer through `cmd.exe /c timeout … && "…"`,
//      which is fragile on Windows accounts with non-ASCII names (e.g. Arabic
//      "C:\Users\عماد الدين\…") depending on the system code page, and the
//      fixed 4s head start races the app shutdown — if blasti.exe still holds
//      a file lock, a SILENT (/S) NSIS install fails with NO error dialog and
//      the old files simply remain.
//   2. Nothing relaunched the app after a silent install, so a failed install
//      looked exactly like "nothing happened".
// The new flow runs ONE PowerShell script passed as -EncodedCommand
// (UTF-16LE base64 — immune to every code-page issue):
//   • polls until OUR process has fully exited (up to 30s),
//   • runs the NSIS installer silently (/S) and WAITS for it,
//   • relaunches the freshly installed app,
//   • appends every step to <userData>\updates\install-log.txt so failures
//     are diagnosable from the field.
// UPDATE-0.6.14: `{ elevate: true }` runs the installer via -Verb RunAs (UAC)
// — REQUIRED for per-machine (Program Files) installs, where a non-elevated
// silent install always fails with no visible error. Per-user installs use
// the Electron waiter leg instead; this PowerShell leg remains the fallback
// and the per-machine path.
function spawnSilentWindowsInstall(installerPath, opts = {}) {
  const elevate = opts.elevate === true;
  const cp = require('child_process');
  const pid = process.pid;
  const appExe = process.execPath;
  const logFile = path.join(UPDATES_DIR(), 'install-log.txt');
  const q = (s) => String(s).replace(/'/g, "''"); // PS single-quote escape
  const ps = [
    `$log='${q(logFile)}'`,
    `try{Add-Content -Path $log -Value ("['" + (Get-Date -Format s) + "'] install started: " + '${
      q(installerPath)
    }')}catch{}`,
    `for($i=0;$i -lt 60;$i++){ if(-not (Get-Process -Id ${pid} -ErrorAction SilentlyContinue)){break}; Start-Sleep -Milliseconds 500 }`,
    `try{Add-Content -Path $log -Value ("['" + (Get-Date -Format s) + "'] app exited — running installer /S${elevate ? ' (elevated)' : ''}")}catch{}`,
    `try{ Start-Process -FilePath '${q(installerPath)}' -ArgumentList '/S' -Wait -WindowStyle Hidden${elevate ? ' -Verb RunAs' : ''} | Out-Null; Add-Content -Path $log -Value ("['" + (Get-Date -Format s) + "'] installer finished (exit " + $LASTEXITCODE + ")") }catch{ Add-Content -Path $log -Value ("['" + (Get-Date -Format s) + "'] installer FAILED: " + $_.Exception.Message) }`,
    `try{ if(Test-Path '${q(appExe)}'){ Start-Process -FilePath '${q(appExe)}'; Add-Content -Path $log -Value ("['" + (Get-Date -Format s) + "'] app relaunched") } }catch{}`,
  ].join('; ');
  try {
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    const child = cp.spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.tmpdir() });
    child.on('error', (err) => console.warn('[BLASTI Desktop] installer spawn failed:', err.message));
    child.unref();
    // 0.6.30: the caller confirms the process STAYS alive before quitting —
    // AV-killed PowerShell legs used to leave the app closed with no install.
    return child.pid || null;
  } catch (err) {
    console.warn('[BLASTI Desktop] installer spawn threw:', err && err.message);
    return null;
  }
}

// ─── Boot-time update self-heal (auto-update: download → install → restart) ──
// If a downloaded installer is sitting in <userData>\updates whose version is
// NEWER than the running app, a previous silent install did not complete
// (locked files, power loss, killed installer…). Finish the job right at boot:
// run that installer silently and exit — the relaunch comes back as the new
// version. This closes the "success message but still the old version" loop
// permanently, even when the NSIS run itself failed once.
function selfHealPendingInstaller() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  try {
    const dir = UPDATES_DIR();
    // 0.6.52 — the first boot after a FRESH install has no updates dir; the
    // old unconditional readdirSync sprayed an ENOENT warning into every new
    // user's main.log (visible in the 0.6.49 field log) and looked like a bug.
    if (!fs.existsSync(dir)) return;
    const files = fs.readdirSync(dir).filter((f) => /^BLASTI-Setup-(\d+\.\d+\.\d+[^\s]*)\.exe$/i.test(f));
    if (!files.length) return;
    const current = app.getVersion();
    const pending = files
      .map((f) => ({ f, ver: /^BLASTI-Setup-(\d+\.\d+\.\d+[^\s]*)\.exe$/i.exec(f)[1], t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .filter((e) => semverGreaterThan(e.ver, current))
      .sort((a, b) => b.t - a.t);
    if (!pending.length) return;
    const target = path.join(dir, pending[0].f);
    // Never self-heal on top of a download that is still being written.
    try { fs.accessSync(target); } catch { return; }
    const stat = fs.statSync(target);
    if (Date.now() - stat.mtimeMs < 60_000) return; // still downloading
    // UPDATE-0.6.56 — integrity gate: when a pending-install manifest exists
    // (written right after the sha256 verify at download time), self-heal
    // launches ONLY a file whose bytes provably match. A truncated/AV-tampered
    // leftover used to be runnable here — size>0 and 60s old was the entire
    // qualification, and a corrupt NSIS run fails silently with the app gone.
    const manifestPath = path.join(dir, 'pending-install.json');
    let manifestVerified = false;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest && manifest.fileName === pending[0].f && manifest.sha256) {
        // async gate: quarantine below then bail out before launching.
        void (async () => {
          try {
            const actual = await sha256File(target);
            if (actual !== manifest.sha256) {
              console.warn('[BLASTI Desktop] self-heal: installer FAILED the manifest sha256 gate — quarantining', pending[0].f);
              updateLog('SELF-HEAL', 'pending installer FAILED the manifest sha256 gate — renamed .stale, NOT run', {
                installer: target,
                expectedSha256: String(manifest.sha256).slice(0, 12),
                actualSha256: actual.slice(0, 12),
              });
              try { fs.renameSync(target, `${target}.stale-${Date.now()}`); } catch { /* locked — leave it */ }
              try { fs.unlinkSync(manifestPath); } catch { /* gone */ }
              return;
            }
            updateLog('SELF-HEAL', 'manifest sha256 verified — installer is byte-identical to the verified download', { installer: target });
            selfHealLaunch(target);
          } catch (err) {
            updateLog('SELF-HEAL', 'manifest gate errored — legacy launch path', { error: (err && err.message) || String(err) });
            selfHealLaunch(target);
          }
        })();
        manifestVerified = true;
      }
      // No manifest / different file → legacy rule (pre-0.6.56 downloads carry
      // no manifest; self-heal keeps finishing them the old way).
    } catch { /* no manifest — legacy path */ }
    if (manifestVerified) return;
    selfHealLaunch(target);
  } catch (err) {
    console.warn('[BLASTI Desktop] self-heal check failed:', err && err.message);
    updateLog('SELF-HEAL', 'pending-installer scan failed', { error: (err && err.message) || String(err) });
  }
}

/** UPDATE-0.6.56 — extracted launcher tail of self-heal (waiter → PS → quit). */
function selfHealLaunch(target) {
  try {
    const current = app.getVersion();
    const pending = [/^BLASTI-Setup-(\d+\.\d+\.\d+[^\s]*)\.exe$/i.exec(path.basename(target))?.[1] || 'unknown'];
    console.log(`[BLASTI Desktop] self-heal: finishing pending update ${pending[0]} (running ${current}) →`, target);
    updateLog('SELF-HEAL', 'pending installer found at boot — finishing the interrupted install', {
      installer: target,
      pendingVersion: pending[0],
      runningVersion: current,
      bytes: fs.statSync(target).size,
    });
    // UPDATE-0.6.14 — same launcher decision as updates:install (waiter for
    // per-user installs, elevated PowerShell for per-machine installs).
    if (!spawnUpdateWaiter(target)) {
      spawnSilentWindowsInstall(target, { elevate: !isPerUserWindowsInstall() });
    }
    setTimeout(() => { try { app.quit(); } catch { /* already quitting */ } }, 1500);
  } catch (err) {
    console.warn('[BLASTI Desktop] self-heal launch failed:', err && err.message);
    updateLog('SELF-HEAL', 'self-heal launch failed', { error: (err && err.message) || String(err) });
  }
}

ipcMain.handle('updates:install', async () => {
  const result = await installDownloadedUpdate();
  if (!result.ok) {
    // 0.6.30 — tell the renderer the install did NOT start; it keeps the
    // user's session alive and shows the manual-open-installer fallback.
    for (const win of BrowserWindow.getAllWindows()) {
      try { if (!win.isDestroyed()) win.webContents.send('update:install-failed', { error: result.error }); } catch { /* gone */ }
    }
  }
  updateLog('INSTALL', result.ok ? 'install launcher accepted — app will quit and the installer takes over' : 'install launcher rejected — renderer keeps the session + manual fallback', { result: JSON.stringify(result) });
  return result;
});

/** Manual fallback — open the downloaded installer in Explorer's handler. */
ipcMain.handle('updates:open-installer', async () => {
  const installer = lastDownloadedInstaller || (() => {
    try {
      // 0.6.57 — exclude the `blasti-update-*` namespace (fresh-copy launch
      // candidates, stray old waiter copies) from the newest-artifact guess.
      const files = fs.readdirSync(UPDATES_DIR()).filter((f) => /\.(exe|dmg|appimage|deb)$/i.test(f) && !/^blasti-update-/i.test(f))
        .map((f) => ({ f, t: fs.statSync(path.join(UPDATES_DIR(), f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      return files.length ? path.join(UPDATES_DIR(), files[0].f) : null;
    } catch { return null; }
  })();
  if (!installer || !fs.existsSync(installer)) {
    updateLog('MANUAL', 'manual open refused — no installer on disk', { requestedPath: installer || 'none' });
    return { ok: false, error: 'no-download' };
  }
  // 0.6.56 — strip Mark-of-the-Web (SmartScreen can delay/deny a fresh exe).
  // UPDATE-0.6.57 — full hardening for the manual path too: lock probe → 20s
  // release wait → original → fresh copy → settle retries (the 0.6.55 field
  // log shows the manual open failing against the same 2-minute AV lock).
  const motwStripped = stripZoneIdentifier(installer);
  await waitForInstallerUnlock(installer, 20000);
  const shellResult = await openInstallerViaShellWithFallbacks(installer, (msg, extra) => updateLog('MANUAL', msg, extra));
  if (shellResult.ok) {
    // 0.6.56 — FIELD ROOT CAUSE of the "this file is being used by another
    // app" dialog during manual installs: the wizard opened WHILE this app
    // was still running, so the assisted NSIS run hit blasti.exe's image
    // lock. Schedule our exit right after the wizard is up — the installer
    // takes over cleanly and its finish page relaunches the app.
    updateLog('MANUAL', 'manual open succeeded (' + shellResult.via + ') — quitting so the wizard never hits the running app image lock', { target: shellResult.target, motwStripped });
    sendUpdateProgress({ status: 'installing', version: '' });
    setTimeout(() => { try { app.quit(); } catch { /* already quitting */ } }, 1500);
    return { ok: true, quittingForInstall: true, path: shellResult.target };
  }
  updateLog('MANUAL', 'manual open FAILED (user must run the file from Explorer themselves)', { installer, error: shellResult.error || undefined, motwStripped });
  return { ok: false, error: shellResult.error || undefined, path: installer };
});

/** Relaunch AFTER a successful delta apply — the new asar loads on boot. */
ipcMain.handle('updates:relaunch-after-delta', () => {
  try {
    console.log('[BLASTI Desktop] relaunching after delta update…');
    updateLog('DELTA', 'relaunch requested — the patched asar loads on boot');
    app.relaunch();
    setTimeout(() => { try { app.exit(0); } catch { /* falling */ } }, 250);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

// ─── Delta Updates (0.6.30) — apply the differential chain in place ──────────
// payload: { hops: [{ url, sha256, size, fromVersion, toVersion, fromArtifactHash }],
//            target: { version, asarSha256, runtimeKey, nativeFingerprint } }
// The renderer resolves the URLs to absolute cloud paths; every hop is
// downloaded to <userData>/updates/, sha-verified, then applied IN ORDER:
//   hop patch = BLSTRLS1 { asar delta (→ new app.asar) + out tree patch }
// A failure anywhere keeps the running install intact (asar swap is atomic
// rename; the tree patch is verified per file) and returns { ok:false } so
// the renderer falls back to the full installer download.
ipcMain.handle('updates:install-delta', async (_e, payload) => {
  const hops = Array.isArray(payload && payload.hops) ? payload.hops : [];
  const target = (payload && payload.target) || {};
  if (hops.length === 0) {
    updateLog('DELTA', 'rejected — renderer sent an empty hop chain', { targetVersion: target.version || 'unknown' });
    return { ok: false, error: 'no-hops' };
  }
  // 0.6.85 — RESILIENT DELTA-LIB RESOLUTION (delta-updates root fix).
  // The library used to be loaded with a bare require('@blasti/binary-delta')
  // OUTSIDE this try block. That specifier is a bun WORKSPACE SYMLINK
  // (node_modules/@blasti/binary-delta → ../../../../packages/binary-delta)
  // which electron-builder cannot follow — the exact Task-55 Prisma failure
  // class. In every PACKAGED app the module was missing, so this require
  // threw MODULE_NOT_FOUND (ENOENT inside app.asar), the handler REJECTED,
  // and — because the renderer had no catch around the Electron bridge call —
  // the whole update attempt aborted with NO full-installer fallback. Deltas
  // were dead in production AND the fallback was dead with them.
  //
  // Resolution order (first hit wins), all inside the handler's try so any
  // residual failure degrades to {ok:false} + full-installer fallback:
  //   1. './vendor/binary-delta'  — REAL file vendored into the asar by
  //      prebuild.js (Step 4) + allow-listed in electron-builder.yml
  //      (files: vendor/**/*). Deterministic in dev AND packaged.
  //   2. '@blasti/binary-delta'   — bun workspace link (dev checkouts).
  //   3. <resources>/node_modules/@blasti/binary-delta — after-pack.js
  //      copies the dereferenced package there (mirrors the Prisma client
  //      layout); <resources>/node_modules is on the module path of anything
  //      loaded from app.asar (parent-of-asar resolution).
  let fsDelta = null;
  let fsDeltaSource = '';
  const libAttempt = (fn, label, collector) => {
    try {
      const lib = fn();
      if (lib && typeof lib.parseReleasePatch === 'function' && typeof lib.applyDeltaToFile === 'function' && typeof lib.applyTreePatch === 'function') {
        return { lib, label };
      }
      collector.push(`${label}: resolved but missing the delta API surface`);
    } catch (err) {
      collector.push(`${label}: ${(err && err.message) || err}`);
    }
    return null;
  };
  {
    const libErrors = [];
    const hit = libAttempt(() => require('./vendor/binary-delta'), 'vendor/binary-delta.js', libErrors)
      || libAttempt(() => require('@blasti/binary-delta'), "@blasti/binary-delta (workspace)", libErrors)
      || libAttempt(() => {
        const res = process.resourcesPath || path.join(path.dirname(process.execPath), 'resources');
        return require(path.join(res, 'node_modules', '@blasti', 'binary-delta'));
      }, '<resources>/node_modules/@blasti/binary-delta', libErrors);
    if (!hit) {
      updateLog('DELTA', 'delta library NOT LOADABLE — falling back to full installer', {
        targetVersion: target.version || 'unknown',
        attempts: libErrors,
      });
      pushUpdateFailureToCloud('DELTA', 'delta library not loadable in the packaged app', { attempts: libErrors });
      return { ok: false, error: `delta-lib-missing (${libErrors.join(' | ')})` };
    }
    fsDelta = hit.lib;
    fsDeltaSource = hit.label;
  }
  const resourcesPath = process.resourcesPath || path.join(path.dirname(process.execPath), 'resources');
  const asarPath = path.join(resourcesPath, 'app.asar');
  const unpackedTree = path.join(resourcesPath, 'app.asar.unpacked');
  const sendStage = (percent, stage) => sendUpdateProgress({ status: 'downloading', percent, receivedBytes: percent, totalBytes: 100, version: target.version || '', stage });
  const deltaStartedAt = Date.now();
  updateLog('DELTA', 'delta chain install starting', {
    runningVersion: app.getVersion(),
    targetVersion: target.version || 'unknown',
    hops: hops.length,
    chain: hops.map((h) => `${h.fromVersion}→${h.toVersion}@${h.size}B`).join(' + '),
    chainBytes: hops.reduce((s, h) => s + (h.size || 0), 0),
    anchor: String(hops[0].fromArtifactHash || '').slice(0, 12) || 'none',
    libSource: fsDeltaSource,
  });
  try {
    if (!fs.existsSync(asarPath)) {
      updateLog('DELTA', 'rejected — local app.asar not found', { asarPath });
      return { ok: false, error: 'asar-not-found' };
    }

    // 1) Verify the CURRENT asar against the FIRST hop's anchor.
    const firstAnchor = hops[0].fromArtifactHash || '';
    if (firstAnchor) {
      sendStage(2, 'verify-current');
      const currentSha = await fsDelta.sha256OfFile(asarPath);
      if (currentSha !== firstAnchor) {
        console.warn('[BLASTI Desktop] delta chain anchor mismatch: local asar', currentSha.slice(0, 12), '≠ expected', firstAnchor.slice(0, 12));
        updateLog('DELTA', 'anchor mismatch — local asar is NOT the version the chain diffs against (falling back to full installer)', {
          localAsarSha256: currentSha.slice(0, 12),
          expectedAnchor: firstAnchor.slice(0, 12),
        });
        return { ok: false, error: 'asar-anchor-mismatch' };
      }
      updateLog('DELTA', 'anchor verified — local asar matches the chain base', { asarSha256: currentSha.slice(0, 12) });
    } else {
      updateLog('DELTA', 'anchor skipped — server sent no fromArtifactHash (legacy chain)', {});
    }

    // 2) Download every hop patch + verify sha256.
    // SPEED ROUND 2 (0.6.78) — hops download IN PARALLEL. Chains used to run
    // hop after hop (download → sha-verify → next), so a multi-hop update on
    // a high-RTT route paid Σ(per-hop time) with every hop re-entering TCP
    // slow-start on a fresh connection — the reported "30 s for 2-3 MB".
    // Now total time ≈ max(hop): every hop fetches concurrently with its own
    // parallel-range profile, aggregate progress is emitted as one bar, and
    // APPLY order below is unchanged (patches are byte-independent until
    // applied, and each is sha-verified before anything touches disk state).
    const totalBytes = hops.reduce((s, h) => s + (h.size || 0), 0) || 1;
    const perHopReceived = new Array(hops.length).fill(0);
    const emitAggregate = () => {
      const got = perHopReceived.reduce((s, v) => s + v, 0);
      sendStage(Math.round((Math.min(got, totalBytes) / totalBytes) * 90), 'download');
    };
    sendStage(0, 'download');
    // DOWNLOAD ENGINE (0.7.20) — the WHOLE delta chain downloads under ONE
    // governor session: every hop's parallel Range parts ride the same
    // X-Blasti-Dl-Session header, so the cloud counts this update as one
    // user regardless of hop count × part count (weight 1.5 — delta hops
    // get priority over plain installers and never starve behind one).
    const deltaSessionHeaders = { 'X-Blasti-Dl-Session': `delta-${Date.now().toString(36)}-${cryptoRandomId()}` };
    updateLog('DELTA', 'delta chain download session started', { sessionId: deltaSessionHeaders['X-Blasti-Dl-Session'] });
    const hopResults = await Promise.all(hops.map(async (hop, i) => {
      const url = resolveUpdateUrl(hop.url);
      if (!url) {
        return { i, hop, ok: false, error: 'hop-url-missing' };
      }
      try { fs.mkdirSync(UPDATES_DIR(), { recursive: true }); } catch { /* exists */ }
      const dest = path.join(UPDATES_DIR(), `delta-${hop.fromVersion}-to-${hop.toVersion}-${Date.now()}-${i}.patch`);
      const hopStartedAt = Date.now();
      try {
        // SPEED ROUND 2 — hop.size from the /check manifest skips the probe
        // round trip and starts the ranged parts immediately.
        const size = await downloadUpdateFile(url, dest, (received, total) => {
          perHopReceived[i] = Math.min(received, total);
          emitAggregate();
        }, { ...DELTA_DOWNLOAD_OPTS, sessionHeaders: deltaSessionHeaders }, hop.size);
        const dl = await verifyDownloadedInstaller(dest, hop.sha256, size);
        if (!dl.ok) {
          try { fs.unlinkSync(dest); } catch { /* keep */ }
          return { i, hop, ok: false, error: `hop-verify-failed: ${dl.error}` };
        }
        perHopReceived[i] = size;
        emitAggregate();
        updateLog('DELTA', `hop ${i + 1}/${hops.length} downloaded + verified`, {
          hop: `${hop.fromVersion}→${hop.toVersion}`,
          bytes: size,
          seconds: ((Date.now() - hopStartedAt) / 1000).toFixed(1),
          speedKBps: Math.round(size / Math.max(1, Date.now() - hopStartedAt) / 1.024),
          sha256: String(hop.sha256 || '').slice(0, 12) || 'none',
        });
        return { i, hop, ok: true, dest, size };
      } catch (err) {
        try { fs.unlinkSync(dest); } catch { /* keep */ }
        return { i, hop, ok: false, error: (err && err.message) || 'download-failed' };
      }
    }));

    const failedHop = hopResults.find((r) => !r.ok);
    if (failedHop) {
      // Bail out EXACTLY like a single-hop failure: keep the running install
      // intact, delete every already-downloaded patch, let the renderer fall
      // back to the full installer.
      for (const r of hopResults) {
        if (r.ok && r.dest) { try { fs.unlinkSync(r.dest); } catch { /* keep */ } }
      }
      updateLog('DELTA', `hop ${failedHop.i + 1} FAILED — falling back to full installer`, {
        hop: `${failedHop.hop.fromVersion}→${failedHop.hop.toVersion}`,
        error: failedHop.error,
      });
      return { ok: false, error: failedHop.error };
    }
    const hopFiles = hopResults
      .slice()
      .sort((a, b) => a.i - b.i)
      .map((r) => r.dest);

    // 3) Apply the hops in order. `currentAsar` chains: hop k+1's asar delta
    // applies to hop k's RESULT (that is what the server diffed against).
    let appliedAsar = 0;
    let appliedTree = 0;
    let currentAsar = asarPath;
    const stashedAsars = [];
    for (let i = 0; i < hopFiles.length; i++) {
      const patchBuf = fs.readFileSync(hopFiles[i]);
      const parsed = fsDelta.parseReleasePatch(patchBuf);
      const hop = hops[i];
      if (parsed.header.fromVersion !== hop.fromVersion || parsed.header.toVersion !== hop.toVersion) {
        updateLog('DELTA', `hop ${i + 1} version mismatch inside the patch header`, {
          patchHeader: `${parsed.header.fromVersion}→${parsed.header.toVersion}`,
          chainHeader: `${hop.fromVersion}→${hop.toVersion}`,
        });
        return { ok: false, error: `hop-version-mismatch (${parsed.header.fromVersion}→${parsed.header.toVersion})` };
      }
      if (parsed.header.asar) {
        sendStage(92, `apply-asar-${i + 1}`);
        const applyStartedAt = Date.now();
        const newAsar = path.join(UPDATES_DIR(), `app.asar.hop${i}`);
        // 0.6.89 — ROOT FIX for "delta-corrupt: bad magic" (production log
        // 2026-11-18 08:44: every hop downloaded + sha-verified fine, then
        // EVERY chain failed and every update fell back to the full
        // installer). The hop file is a BLSTRLS1 RELEASE patch whose payload
        // CONCATENATES the BLSTDLT1 asar delta and the BLSTOUT1 tree patch.
        // applyDeltaToFile parses a BLSTDLT1 container, so it must receive
        // the SLICED asar part — feeding the whole release envelope made the
        // magic check fail 100% of the time. The tree part was already
        // sliced correctly via extractTreePart; the asar part was missed.
        const asarDeltaPart = parsed.payload.subarray(0, parsed.header.asar.size);
        await fsDelta.applyDeltaToFile(currentAsar, asarDeltaPart, newAsar); // verify sha256 inside
        appliedAsar++;
        stashedAsars.push(newAsar);
        currentAsar = newAsar;
        updateLog('DELTA', `hop ${i + 1} asar delta applied (sha256 verified inside)`, {
          hop: `${hop.fromVersion}→${hop.toVersion}`,
          asarDeltaBytes: asarDeltaPart.length,
          seconds: ((Date.now() - applyStartedAt) / 1000).toFixed(1),
        });
      }
      if (parsed.header.tree) {
        sendStage(94, `apply-tree-${i + 1}`);
        const treeStartedAt = Date.now();
        const treePart = extractTreePart(patchBuf, parsed);
        const result = fsDelta.applyTreePatch(unpackedTree, treePart);
        if (result.failed.length > 0) {
          console.error('[BLASTI Desktop] tree patch failures:', result.failed.slice(0, 5));
          updateLog('DELTA', `hop ${i + 1} tree patch FAILED on ${result.failed.length} file(s)`, {
            hop: `${hop.fromVersion}→${hop.toVersion}`,
            firstFailures: result.failed.slice(0, 5).map((f) => f.p),
          });
          return { ok: false, error: `tree-patch-failed:${result.failed[0].p}` };
        }
        appliedTree++;
        updateLog('DELTA', `hop ${i + 1} tree patch applied`, {
          hop: `${hop.fromVersion}→${hop.toVersion}`,
          seconds: ((Date.now() - treeStartedAt) / 1000).toFixed(1),
        });
      }
    }

    // 4) Atomic asar swap: only the LAST chained result goes live.
    if (appliedAsar > 0) {
      sendStage(98, 'swap-asar');
      const finalAsar = stashedAsars[stashedAsars.length - 1];
      const backup = path.join(UPDATES_DIR(), 'app.asar.pre-delta');
      try { fs.unlinkSync(backup); } catch { /* absent */ }
      try {
        // 0.6.52 — raw rename (noAsar bypass): rename is NOT asar-patched, but
        // the guard costs nothing and documents the raw-file intent.
        const prevNoAsarSwap = process.noAsar;
        process.noAsar = true;
        try { fs.renameSync(asarPath, backup); } finally { process.noAsar = prevNoAsarSwap; }
      } catch (err) {
        // Windows file lock → schedule the swap for the next boot instead of
        // failing outright (boot-time self-heal finishes the job).
        console.warn('[BLASTI Desktop] asar rename blocked at runtime — scheduling boot swap:', err.message);
        updateLog('DELTA', 'asar rename blocked at runtime (file lock) — boot swap scheduled', {
          targetVersion: target.version || '',
          error: err.message,
        });
        fs.writeFileSync(path.join(UPDATES_DIR(), 'asar-pending.json'), JSON.stringify({
          pendingAsar: finalAsar,
          targetVersion: target.version || '',
          at: new Date().toISOString(),
        }, null, 2));
        return { ok: true, pendingBootSwap: true };
      }
      // 0.6.52 — the copy of the rebuilt asar (app.asar.hopN → app.asar) runs
      // raw too: noAsar guard identical to the waiter copy fix.
      const prevNoAsarCopy = process.noAsar;
      process.noAsar = true;
      try { fs.copyFileSync(finalAsar, asarPath); } finally { process.noAsar = prevNoAsarCopy; }
      try { fs.unlinkSync(finalAsar); } catch { /* cleanup */ }
      try { fs.unlinkSync(backup); } catch { /* keep one generation */ }
    }

    sendStage(100, 'done');
    console.log(`[BLASTI Desktop] delta chain applied: ${hops.map((h) => `${h.fromVersion}→${h.toVersion}`).join(', ')} (asar hops: ${appliedAsar}, tree hops: ${appliedTree})`);
    updateLog('DELTA', 'delta chain applied IN FULL — relaunch loads the new version', {
      chain: hops.map((h) => `${h.fromVersion}→${h.toVersion}`).join(', '),
      asarHops: appliedAsar,
      treeHops: appliedTree,
      targetVersion: target.version || '',
      totalSeconds: ((Date.now() - deltaStartedAt) / 1000).toFixed(1),
    });
    // Clean the downloaded hop files.
    for (const f of hopFiles) { try { fs.unlinkSync(f); } catch { /* best effort */ } }
    return { ok: true, version: target.version || '' };
  } catch (err) {
    console.error('[BLASTI Desktop] delta install failed:', err && (err.stack || err.message));
    updateLog('DELTA', 'delta chain FAILED — falling back to full installer', {
      targetVersion: target.version || 'unknown',
      error: (err && err.message) || String(err),
      stack: (err && err.stack ? String(err.stack).split('\n').slice(0, 4).join(' ⏎ ') : undefined),
    });
    requestRendererLogFlush();
    pushUpdateFailureToCloud('DELTA', 'delta chain FAILED — falling back to full installer', {
      targetVersion: target.version || 'unknown',
      error: (err && err.message) || String(err),
    });
    return { ok: false, error: `delta-failed: ${(err && err.message) || err}` };
  }
});

/** Split a BLSTRLS1 release patch into its TREE part (BLSTOUT1 bytes). */
function extractTreePart(releasePatchBuf, parsed) {
  let offset = 12 + releasePatchBuf.readUInt32BE(8);
  const header = parsed.header;
  if (header.asar) offset += header.asar.size;
  if (header.tree) return releasePatchBuf.subarray(offset, offset + header.tree.size);
  throw new Error('release patch has no tree part');
}

/** Boot-time completion of a delta asar swap the running app could not do. */
function selfHealPendingAsarSwap() {
  try {
    const markerPath = path.join(UPDATES_DIR(), 'asar-pending.json');
    if (!fs.existsSync(markerPath)) return;
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    fs.unlinkSync(markerPath);
    if (!marker.pendingAsar || !fs.existsSync(marker.pendingAsar)) {
      updateLog('SELF-HEAL', 'pending asar swap marker found but the staged asar is gone — skipping', { targetVersion: marker.targetVersion || 'unknown' });
      return;
    }
    const resourcesPath = process.resourcesPath || path.join(path.dirname(process.execPath), 'resources');
    const asarPath = path.join(resourcesPath, 'app.asar');
    try {
      const backup = path.join(UPDATES_DIR(), 'app.asar.pre-delta');
      try { fs.renameSync(asarPath, backup); } catch { /* may still be locked */ }
      // 0.6.52 — raw copy (noAsar bypass, same fix as the waiter asar copy).
      const prevNoAsar = process.noAsar;
      process.noAsar = true;
      try { fs.copyFileSync(marker.pendingAsar, asarPath); } finally { process.noAsar = prevNoAsar; }
      fs.unlinkSync(marker.pendingAsar);
      console.log('[BLASTI Desktop] boot self-heal: pending delta asar swap completed →', marker.targetVersion);
      updateLog('SELF-HEAL', 'pending delta asar swap COMPLETED at boot', { targetVersion: marker.targetVersion || 'unknown' });
      setTimeout(() => { try { app.relaunch(); app.exit(0); } catch { /* fallthrough */ } }, 1200);
    } catch (err) {
      console.warn('[BLASTI Desktop] boot asar swap failed:', err.message);
      updateLog('SELF-HEAL', 'boot asar swap FAILED', { targetVersion: marker.targetVersion || 'unknown', error: err.message });
    }
  } catch { /* marker unreadable — ignore */ }
}

ipcMain.handle('updates:network-info', () => {
  // Best-effort Wi-Fi/metered classification for "auto-download on Wi-Fi only".
  // Uncertainty NEVER blocks a download (isWifi defaults true when unknown).
  try {
    const ifaces = os.networkInterfaces() || {};
    let wifi = false;
    let ethernet = false;
    for (const [name, addrs] of Object.entries(ifaces)) {
      const active = (addrs || []).some((a) => !a.internal && (a.family === 'IPv4' || a.family === 4));
      if (!active) continue;
      const n = String(name).toLowerCase();
      if (/wi-?fi|wlan|wl[pxs]?[0-9]*/.test(n)) wifi = true;
      else if (/eth|en[0-9]|eno|ens/.test(n)) ethernet = true;
    }
    return { isWifi: wifi || (!wifi && !ethernet), connectionType: wifi ? 'wifi' : ethernet ? 'ethernet' : 'unknown', isUnmetered: true };
  } catch {
    return { isWifi: true, connectionType: 'unknown', isUnmetered: true };
  }
});

// Legacy channel (older renderer builds): prefer the local installer; fall
// back to opening the pushed downloadUrl in the browser as before.
ipcMain.on('update:install', () => {
  try {
    const haveLocal = lastDownloadedInstaller && fs.existsSync(lastDownloadedInstaller);
    updateLog('LEGACY', 'legacy update:install channel invoked', { haveLocalInstaller: haveLocal });
    if (haveLocal) {
      void installDownloadedUpdate();
      return;
    }
    const telemetry = require('./device-telemetry');
    const payload = telemetry.getLastUpdatePayload();
    const url = resolveUpdateUrl(payload && payload.downloadUrl);
    if (url) {
      console.log('[BLASTI Desktop] update:install → opening installer download:', url);
      shell.openExternal(url);
    } else {
      console.log('[BLASTI Desktop] update:install — no pushed download URL available');
    }
  } catch (err) {
    console.warn('[BLASTI Desktop] update:install failed:', err && err.message);
  }
});

// LAN server info IPC — returns connection details for the local LAN server.
// 0.6.122 — ports come from the canonical LAN port registry (lib/lan-ports.js)
// instead of literals, per the audit mandate ("pre-set this services ports and
// channels and communication protocols"). WEB_DEV/API port entries document
// the dev-shell companions; the runtime port is BLASTI_LAN_PORTS.HTTP_API.
ipcMain.handle('lan:server-info', () => {
  if (!localServer) return null;
  return {
    ip: getLocalIP(),
    port: BLASTI_LAN_PORTS.HTTP_API,
    webPort: 3000,
    apiPort: 3003,
    printRelayPort: BLASTI_LAN_PORTS.PRINT_RELAY,
    voiceTtsPort: BLASTI_LAN_PORTS.VOICE_TTS,
    printerJetdirectPort: BLASTI_LAN_PORTS.PRINTER_JETDIRECT,
    hostname: require('os').hostname(),
  };
});

// Deep link handling from renderer
ipcMain.on('deep-link:open', (_event, url) => {
  if (mainWindow && url) {
    mainWindow.webContents.send('deep-link', url);
  }
});

// Phase 8c: Silent Print IPC Handlers
// Uses ipcMain.handle (async) so the print dialog never blocks the UI thread.

/**
 * Silent print — prints the current page without showing a dialog.
 * Options can include: deviceName, pageSize, etc. (Electron print options)
 * Returns { success: boolean, error?: string }
 */
ipcMain.handle('printer:print-silent', async (event, options = {}) => {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  if (!win) {
    const result = { success: false, error: 'No window available for printing' };
    event.sender.send('printer:print-result', result);
    return result;
  }

  try {
    // List available printers first to detect "no printer" scenario
    const printers = win.webContents.getPrintersAsync
      ? await win.webContents.getPrintersAsync()
      : [];

    // getPrintersAsync is Electron 22+; fall back gracefully on older versions
    if (Array.isArray(printers) && printers.length === 0) {
      const result = { success: false, error: 'No printers available on this system' };
      event.sender.send('printer:print-result', result);
      return result;
    }

    // If the caller specified a deviceName, verify it exists
    if (options.deviceName && Array.isArray(printers)) {
      // 0.6.123 — FUZZY TARGET RESOLUTION (parity with local-api os-print.js):
      // a saved printer name can drift from the live spooler name ("(Copy 1)"
      // suffix, case/punctuation drift). The old exact-match check refused to
      // print even though the printer WAS attached. Resolve exact →
      // case-insensitive → normalized → unique prefix, then pass the LIVE
      // spooler name to Electron; when nothing matches, fail with the
      // available-printer list instead of a bare printer-name error.
      let printOptions = options;
      try {
        const { resolvePrinterName } = require('./local-api/lib/os-print');
        const resolved = resolvePrinterName(printers, options.deviceName);
        if (!resolved) {
          const available = printers.map((p) => p.name).filter(Boolean).slice(0, 8).join(', ');
          const result = { success: false, error: `Printer "${options.deviceName}" is not connected to this PC — available printers: ${available || 'none'}` };
          event.sender.send('printer:print-result', result);
          return result;
        }
        printOptions = { ...options, deviceName: resolved };
      } catch { /* resolver unavailable — keep the exact-name behavior */ }
      const found = printers.some((p) => p.name === printOptions.deviceName);
      if (!found) {
        const result = { success: false, error: `Printer "${options.deviceName}" is not connected to this PC — available printers: ${printers.map((p) => p.name).filter(Boolean).slice(0, 8).join(', ') || 'none'}` };
        event.sender.send('printer:print-result', result);
        return result;
      }
      options = printOptions;
    }

    return await new Promise((resolve) => {
      win.webContents.print(
        { silent: true, ...options },
        (success, errorType) => {
          if (!success) {
            console.error('[BLASTI Desktop] Silent print failed:', errorType);
            const result = { success: false, error: errorType || 'Unknown print error' };
            event.sender.send('printer:print-result', result);
            resolve(result);
          } else {
            const result = { success: true };
            event.sender.send('printer:print-result', result);
            resolve(result);
          }
        }
      );
    });
  } catch (err) {
    console.error('[BLASTI Desktop] Silent print exception:', err);
    const result = {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
    event.sender.send('printer:print-result', result);
    return result;
  }
});

/**
 * Get printers — returns the list of available printers on the system.
 * Async so it never blocks the UI thread.
 */
ipcMain.handle('get-printers', async () => {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  if (!win) {
    return [];
  }

  try {
    // Electron 22+ provides getPrintersAsync()
    if (typeof win.webContents.getPrintersAsync === 'function') {
      return await win.webContents.getPrintersAsync();
    }
    // Fallback for older Electron versions (synchronous, but still wrapped in handle)
    return win.webContents.getPrinters ? win.webContents.getPrinters() : [];
  } catch (err) {
    console.error('[BLASTI Desktop] Failed to list printers:', err);
    return [];
  }
});

// ─── Invoice / Receipt PDF (native, on-device) ──────────────────────────────
//
// IPC: 'invoice:save-pdf' — payload { html: string, suggestedName: string }
//
// ─── 0.6.87 — module-scope external-open dedupe ────────────────────────────
// Hoisted out of createWindow(): the main window handlers AND the in-app
// payment window handlers below funnel foreign targets through ONE 5-second
// dedupe per URL (the 0.6.84 "two identical gateway tabs" fix — see the
// comment inside createWindow). Scoping the helper inside createWindow made
// every payment-window call a silent ReferenceError (0.6.86 regression).
const recentExternalOpens = new Map();
const openExternalOnce = (url) => {
  try {
    const now = Date.now();
    if (now - (recentExternalOpens.get(url) || 0) < 5000) return;
    recentExternalOpens.set(url, now);
    if (recentExternalOpens.size > 40) {
      for (const [k, v] of recentExternalOpens) {
        if (now - v >= 5000) recentExternalOpens.delete(k);
      }
    }
  } catch { /* dedupe is best-effort */ }
  shell.openExternal(url);
};

// 0.6.87 — hosted-gateway allowlist shared by inspectNavigation and
// will-navigate: any chargily.net / chargily.com / chargily.test host
// (subdomain optional) over http(s). pay.chargily.net serves BOTH live and
// test checkouts today (test mode = /test/api/v2 on the same host); .test
// keeps future sandbox domains working; http covers the bare-domain redirect
// (pay.chargily.net 302s its root to http://biz.chargily.com/pay). A host
// that merely CONTAINS "chargily" (evil-chargily.net) still cannot match —
// the pattern only accepts whole chargily domains.
const GATEWAY_URL_RE = /^https?:\/\/([a-z0-9-]+\.)*chargily\.(net|com|test)([/:?#]|$)/i;

// 0.6.90 — the payment window runs on a PERSISTENT partition: cookies and
// Cloudflare clearance survive app restarts. A fresh incognito-like session
// for EVERY payment (the 0.6.87 in-memory partition) was the main reason the
// hosted checkout kept demanding CAPTCHAs — a brand-new browser with zero
// history is always challenged, and a challenge that fails once can never
// build the trust a returning browser earns automatically.
const PAYMENT_PARTITION = 'persist:blasti-payment';

// 0.6.90 — CAPTCHA challenge providers the hosted checkout may open as
// popups (hCaptcha, Cloudflare Turnstile, Google reCAPTCHA). These must stay
// IN-SHELL on the same partition: the challenge widget posts its result back
// through window.opener, which dies the moment the popup is forced into the
// system browser (the 0.6.84–0.6.89 behavior that broke verification
// mid-loop and surfaced as "CAPTCHA problems" too).
const CAPTCHA_HOST_RE = /^https?:\/\/([a-z0-9-]+\.)*(hcaptcha\.com|cloudflare\.com|recaptcha\.net)([/:?#]|$)/i;
const isCaptchaChallengeUrl = (u) =>
  CAPTCHA_HOST_RE.test(u) || /^https?:\/\/(www\.)?google\.com\/recaptcha/i.test(u);

// 0.6.90 — session hardening for the payment partition (registered ONCE):
//   1. coherent Sec-CH-UA client hints. The 0.6.87 UA strip removes the
//      Electron token from the user-agent STRING, but Chromium still SENDS
//      Sec-CH-UA brand lists containing "Electron" — and gateway bot rules
//      cross-check the two, flagging the mismatch as automation. Rewrite the
//      brand list to a plain-Chrome one derived from the real engine
//      version so hints and UA tell the same story.
//   2. permission handler — grant the benign capabilities a hosted checkout
//      or CAPTCHA widget may legitimately request (clipboard, notifications,
//      fullscreen, pointer lock); everything else stays denied.
let paymentSessionHardened = false;
function hardenPaymentSession() {
  if (paymentSessionHardened) return;
  paymentSessionHardened = true;
  try {
    const paySession = session.fromPartition(PAYMENT_PARTITION);
    paySession.webRequest.onBeforeSendHeaders((details, callback) => {
      try {
        const headers = { ...(details.requestHeaders || {}) };
        // 0.6.90 — session-wide UA strip: EVERY window on the payment
        // partition (the checkout window AND any CAPTCHA challenge popup)
        // sends a normal-Chrome User-Agent header. The per-window
        // setUserAgent below still matters — it also fixes what
        // navigator.userAgent reports INSIDE page JS.
        const ua = String(headers['User-Agent'] || '');
        const stripped = ua
          .replace(/\s+\S*blasti\S*/gi, '')
          .replace(/\s+Electron\/[\w.]+/i, '')
          .trim();
        if (stripped && stripped !== ua) headers['User-Agent'] = stripped;
        const chrome = stripped.match(/Chrome\/(\d+)/);
        if (chrome && /^https:/i.test(details.url)) {
          const v = chrome[1];
          headers['Sec-CH-UA'] = '"Chromium";v="' + v + '", "Google Chrome";v="' + v + '", "Not?A_Brand";v="24"';
          headers['Sec-CH-UA-Full-Version-List'] =
            '"Chromium";v="' + v + '.0.0.0", "Google Chrome";v="' + v + '.0.0.0", "Not?A_Brand";v="24.0.0.0"';
          if (headers['Sec-CH-UA-Mobile'] === undefined) headers['Sec-CH-UA-Mobile'] = '?0';
        }
        callback({ requestHeaders: headers });
      } catch {
        callback({ requestHeaders: details.requestHeaders });
      }
    });
    paySession.setPermissionRequestHandler((_wc, permission, callback) => {
      const granted = [
        'clipboard-read',
        'clipboard-sanitized-write',
        'notifications',
        'fullscreen',
        'pointerLock',
      ].includes(permission);
      callback(granted);
    });
  } catch { /* session not ready — Chromium defaults remain acceptable */ }
}

// 0.6.90 — shared normal-Chrome UA for the payment partition windows (the
// checkout window AND CAPTCHA challenge popups — the challenge page reads
// navigator.userAgent in JS, so the strip must be applied per-window too).
const normalBrowserUA = (wc) => {
  try {
    wc.setUserAgent(
      wc.getUserAgent()
        .replace(/\s+\S*blasti\S*/gi, '')   // e.g. "blasti/0.6.90", "@blasti/desktop/0.6.90"
        .replace(/\s+Electron\/[\w.]+/i, '')
    );
  } catch { /* default UA is acceptable */ }
};

// ─── 0.6.84 — In-app Chargily payment window ───────────────────────────────
// The hosted gateway used to open in the SYSTEM browser (shell.openExternal):
// after paying, the gateway's "return to store" button landed on the cloud
// result page IN THE BROWSER and the payer had to find their way back to the
// desktop app manually ("both gateway tabs lead to the web app instead of the
// desktop app"). This dedicated window keeps the ENTIRE payment inside
// BLASTI: gateway hosted page → cloud result route (detected here) → the
// result query is forwarded to the MAIN window as the STANDARD blasti://
// deep link (same buffered preload consumer as OS-level deep links) → the
// SPA mounts the in-app payment-result view and settles via settle_push /
// verify_poll. Navigation is allowlisted to the gateway + the cloud origin;
// anything else is handed to the system browser.
// 0.6.86 — ROOT FIX for "one page in the browser + one broken in-app page":
// cloudOrigin was computed from PROD_URL (http://127.0.0.1:3080 — the LOCAL
// api), so the real cloud result redirect (https://blastidz.online/#/…)
// never matched `isCloud`. Every return fell into `shell.openExternal`
// (browser tab #1) while the window ALSO navigated there itself, rendering
// the foreign result page sessionless and unstyled (page #2). The origin now
// comes from CLOUD_BASE_URL — the exact origin the renderer sends as
// returnUrl — and the result redirect is INTERCEPTED in will-navigate
// (prevented, never rendered) and converted into the blasti:// deep link.
// 0.6.87 — ROOT FIX for "one embedded page but RAW HTML without styles": the
// window shared the app's DEFAULT session, so the app-wide CSP header
// injection (setCSP) rewrote the gateway's response headers — the hosted
// checkout document received OUR policy (default-src 'self' / style-src
// 'self' …) instead of its own, every stylesheet/script its CDNs served was
// blocked, and the page painted as raw unstyled HTML. The window now runs on
// a PRIVATE partition that the injection never touches (setCSP is
// origin-scoped too, belt + suspenders), with a normal-Chrome user agent so
// gateway CDNs / bot rules treat it like any desktop browser.
// 0.6.90 — "many CAPTCHA problems" ROOT FIX, four layers:
//   (a) the partition is PERSISTENT (persist:blasti-payment) so Cloudflare
//       clearance / hCaptcha trust cookies survive restarts — a returning
//       browser is not re-challenged like a brand-new one;
//   (b) disable-blink-features=AutomationControlled (top of file) so
//       navigator.webdriver stops reporting true;
//   (c) Sec-CH-UA client hints rewritten to a plain-Chrome brand list (see
//       hardenPaymentSession) so hints stop contradicting the stripped UA;
//   (d) CAPTCHA challenge POPUPS stay in-shell on the same partition so the
//       widget can postMessage through window.opener (setWindowOpenHandler).
// AND the "confirmation page opens in the system browser automatically"
// report: Chargily opens its post-payment success/verification page with
// window.open — through 0.6.89 every popup fell into openExternalOnce. Cloud
// targets are now intercepted as TERMINAL in-app results (same conversion as
// top-level navigations); only genuinely foreign popups still go external.
let paymentWindow = null;

function closePaymentWindow() {
  try {
    if (paymentWindow && !paymentWindow.isDestroyed()) paymentWindow.close();
  } catch { /* ignore */ }
  paymentWindow = null;
}

ipcMain.handle('app:open-payment-window', async (_event, { url } = {}) => {
  try {
    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return { ok: false, error: 'Invalid payment URL' };
    }
    // 0.6.86 — cloudOrigin MUST be the CLOUD the renderer will be returned
    // to (returnUrl is built from electronAPI.cloudBaseUrl === CLOUD_BASE_URL
    // in the web app). PROD_URL is the LOCAL api origin and must never be
    // used here — that mismatch was the double-gateway-page root cause.
    const cloudOrigins = new Set();
    const addCloudOrigin = (candidate) => {
      try {
        if (candidate && /^https?:\/\//i.test(String(candidate))) {
          cloudOrigins.add(new URL(String(candidate)).origin);
        }
      } catch { /* ignore malformed */ }
    };
    addCloudOrigin(CLOUD_BASE_URL);
    addCloudOrigin(process.env.NEXTAUTH_URL);
    addCloudOrigin('https://blastidz.online');
    if (cloudOrigins.size === 0) cloudOrigins.add('https://blastidz.online');
    const isCloudOrigin = (origin) => cloudOrigins.has(origin);

    // One payment at a time — a new checkout replaces the previous window.
    closePaymentWindow();

    paymentWindow = new BrowserWindow({
      width: 520,
      height: 760,
      minWidth: 420,
      minHeight: 560,
      show: false,
      title: shellT('BLASTI — الدفع', 'BLASTI — Paiement', 'BLASTI — Payment'),
      autoHideMenuBar: true,
      parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
      modal: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        javascript: true, // the hosted gateway page needs its own JS
        // 0.6.87 — PRIVATE session for the gateway pages. Sharing the app's
        // default session is what broke the hosted page: the app-wide CSP
        // injection is registered per-session and rewrote the gateway's own
        // headers (raw unstyled HTML). A dedicated partition gives the
        // checkout a clean, unmodified Chrome environment — no app
        // cookies/service workers leaked into the gateway, and nothing the
        // gateway sets leaks back into the app session.
        // 0.6.90 — PERSISTENT (see PAYMENT_PARTITION): CAPTCHA providers
        // (Cloudflare/hCaptcha) challenge a browser with zero history on
        // every payment; keeping cookies between payments lets a passed
        // challenge clear the following ones automatically.
        partition: PAYMENT_PARTITION,
      },
    });
    paymentWindow.setMenuBarVisibility(false);
    // 0.6.87 — normal-browser user agent for the gateway. The Electron and
    // app-name tokens in the default UA make some payment CDNs / Cloudflare
    // bot rules serve degraded or challenge pages to embedded webviews.
    // Strip both tokens and keep the exact Chromium engine version the page
    // actually runs on (must happen BEFORE the first loadURL).
    normalBrowserUA(paymentWindow.webContents);
    // 0.6.90 — coherent client hints + benign permissions for THIS window's
    // session (idempotent — registered once per app run).
    hardenPaymentSession();

    // Result detection — fires for full navigations AND in-page (hash) ones.
    const finishWithResult = (deepUrl) => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('deep-link', deepUrl);
          // If the app was minimized while paying, bring it back to front.
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.focus();
        }
      } catch { /* best-effort — the poll fallback still settles */ }
      closePaymentWindow();
    };

    const inspectNavigation = (u, opts = {}) => {
      try {
        if (!u || typeof u !== 'string') return;
        // 0.6.87 — did-navigate passes alreadyRendered:true: the page is ON
        // SCREEN (a server-redirect chain committed it — will-navigate never
        // fires for server redirects). For unexpected targets the browser
        // fallback must NOT run there, or the payer gets the same page TWICE
        // (in-app + system browser) — the exact duplicate-page class of bug
        // this window exists to prevent.
        const alreadyRendered = opts.alreadyRendered === true;
        // The SPA's own blasti:// bounce inside this window is ALSO a result
        // signal (the hosted page returned and the result view fired it).
        if (u.toLowerCase().startsWith('blasti://')) {
          finishWithResult(u);
          return;
        }
        const target = new URL(u);
        // 0.6.92 — the SPA result ROUTE is terminal on EVERY origin. Through
        // 0.6.91 only CLOUD origins were recognized here; the returnUrl the
        // API bakes into the checkout is normally the cloud origin, but a
        // shell resolved against a device-local base (offline-first mode, a
        // LAN-only deployment) produces a LOCAL result redirect — which fell
        // through to openExternalOnce and opened the "تمت العملية بنجاح" page
        // in the system browser again. The result route is OUR route: any
        // http(s) URL whose hash carries it is converted into the in-app deep
        // link, no matter which origin serves it.
        if ((target.hash || '').toLowerCase().startsWith('#/payment/result')) {
          const qIndex = (target.hash || '').indexOf('?');
          const query = qIndex >= 0 ? target.hash.slice(qIndex + 1) : '';
          finishWithResult('blasti://payment/result' + (query ? '?' + query : ''));
          return;
        }
        const isGateway = GATEWAY_URL_RE.test(u);
        const isCloud = isCloudOrigin(target.origin);
        if (!isGateway && !isCloud) {
          // Unexpected target — hand it to the system browser (deduped) when
          // the navigation was still PREVENTED (will-navigate path); keep it
          // in the window when it already committed (did-navigate path).
          if (!alreadyRendered) openExternalOnce(u);
          return;
        }
        if (isCloud && (target.hash || '').startsWith('#/payment/result')) {
          // The gateway returned to the cloud result route. Rebuild the SAME
          // deep link the hosted flow would have issued and route the main
          // window's SPA to the in-app payment result (query rides along —
          // PaymentResult.readReturnQuery picks it up from the stash).
          const qIndex = (target.hash || '').indexOf('?');
          const query = qIndex >= 0 ? target.hash.slice(qIndex + 1) : '';
          finishWithResult('blasti://payment/result' + (query ? '?' + query : ''));
        }
      } catch { /* ignore malformed URLs */ }
    };

    paymentWindow.webContents.on('did-navigate', (_e, u) => inspectNavigation(u, { alreadyRendered: true }));
    paymentWindow.webContents.on('did-navigate-in-page', (_e, u) => inspectNavigation(u, { alreadyRendered: true }));
    paymentWindow.webContents.on('will-navigate', (event, u) => {
      // 0.6.86 — the payment window renders ONLY the hosted gateway pages.
      // Everything else is intercepted BEFORE it can paint: blasti:// bounces
      // are swallowed (already handled above), and the cloud RESULT redirect
      // is prevented + converted into the deep link. This is what kills the
      // "second, broken, unstyled in-app payment page" for good.
      try {
        const low = typeof u === 'string' ? u.toLowerCase() : '';
        if (low.startsWith('blasti://')) {
          event.preventDefault();
          inspectNavigation(u);
          return;
        }
        const isGateway = GATEWAY_URL_RE.test(u);
        if (!isGateway) {
          event.preventDefault();
          inspectNavigation(u);
        }
      } catch { /* ignore */ }
    });
    paymentWindow.webContents.setWindowOpenHandler(({ url: childUrl }) => {
      // 0.6.90 — ROOT FIX for "the confirmation page opens in the browser":
      // the gateway detours its post-payment success/verification page into a
      // window.open popup, and through 0.6.89 EVERY popup was handed to
      // openExternalOnce — an automatic system-browser tab over the app.
      // Cloud targets are now TERMINAL here: the result route is converted
      // into the blasti:// deep link (same as a top-level navigation) and any
      // other cloud URL is dropped silently — the settlement watcher already
      // owns the confirmation UX. NEVER open a cloud page externally from the
      // payment window.
      try {
        if (childUrl && String(childUrl).toLowerCase().startsWith('blasti://')) {
          finishWithResult(childUrl);
          return { action: 'deny' };
        }
        const t = new URL(childUrl);
        // 0.6.92 — the result route is terminal on EVERY origin (same rule as
        // inspectNavigation): a popup-detoured success redirect whose origin
        // is device-local (offline/LAN deployment) used to fall through to
        // openExternalOnce below — the automatic browser tab the payer kept
        // reporting. OUR route never opens externally.
        if ((t.hash || '').toLowerCase().startsWith('#/payment/result')) {
          const qIndex92 = (t.hash || '').indexOf('?');
          const query92 = qIndex92 >= 0 ? t.hash.slice(qIndex92 + 1) : '';
          finishWithResult('blasti://payment/result' + (query92 ? '?' + query92 : ''));
          return { action: 'deny' };
        }
        if (isCloudOrigin(t.origin)) {
          if ((t.hash || '').startsWith('#/payment/result')) {
            const qIndex = (t.hash || '').indexOf('?');
            const query = qIndex >= 0 ? t.hash.slice(qIndex + 1) : '';
            finishWithResult('blasti://payment/result' + (query ? '?' + query : ''));
          }
          return { action: 'deny' };
        }
      } catch { /* malformed — fall through to the provider checks */ }
      // 0.6.90 — CAPTCHA/gateway challenge popups stay IN-SHELL on the same
      // persistent partition. action:'allow' (NOT a hand-built window) keeps
      // the window.opener relationship alive — hCaptcha/Turnstile postMessage
      // the verification result back to the checkout page. Forcing these to
      // the system browser is what broke the CAPTCHA loop.
      if (GATEWAY_URL_RE.test(childUrl) || isCaptchaChallengeUrl(childUrl)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 480,
            height: 660,
            autoHideMenuBar: true,
            webPreferences: {
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
              partition: PAYMENT_PARTITION,
            },
          },
        };
      }
      // Genuinely foreign popups (help pages, OAuth, ads) still go to the
      // system browser (deduped) — never replace the payment window.
      try { openExternalOnce(childUrl); } catch { /* ignore */ }
      return { action: 'deny' };
    });
    paymentWindow.once('ready-to-show', () => {
      try { if (paymentWindow && !paymentWindow.isDestroyed()) paymentWindow.show(); } catch { /* ignore */ }
    });
    // 0.6.90 — CAPTCHA challenge popups (allowed in-shell above) get the
    // same normal-Chrome UA: the challenge page reads navigator.userAgent in
    // JS, and an Electron token there re-triggers the bot detection this
    // whole fix removes. The session-level header rewrite (onBeforeSendHeaders)
    // covers the HTTP layer; this covers the JS layer.
    paymentWindow.webContents.on('did-create-window', (childWindow) => {
      try { normalBrowserUA(childWindow.webContents); } catch { /* ignore */ }
    });
    paymentWindow.on('closed', () => { paymentWindow = null; });

    await paymentWindow.loadURL(url);
    return { ok: true };
  } catch (err) {
    console.error('[BLASTI Desktop] Payment window failed:', err && err.message);
    closePaymentWindow();
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
});

// ─── 0.6.89 — renderer-driven payment-window close ────────────────────────
// The web app's settlement watcher (payment-settle-watcher.ts) polls the
// checkout the moment it is created; when the checkout settles — webhook OR
// the poll fallback inside GET /payment/checkout/:id — the renderer asks for
// the payment window to be closed. This closes it on EVERY return route,
// including the gateway diverting its success/verification page into the
// system browser (popup detour) while the in-app window stayed open on the
// gateway page — the payer no longer closes it by hand.
ipcMain.handle('app:close-payment-window', () => {
  closePaymentWindow();
  return { ok: true };
});

// ─── Invoice PDF (printToPDF, fully on-device) ─────────────────────────────
// ipcMain.handle('invoice:save-pdf', …) — renders the standalone invoice HTML
// in a hidden window (print headers/footers off) and saves it through the
// system save dialog.
// Nothing is generated or stored server-side — billing documents are always
// produced locally on the user's machine.
ipcMain.handle('invoice:save-pdf', async (_event, { html, suggestedName } = {}) => {
  if (!html || typeof html !== 'string') {
    return { ok: false, error: 'Missing invoice HTML payload' };
  }

  let pdfWindow = null;
  try {
    pdfWindow = new BrowserWindow({
      show: false, // hidden render surface — never flashes on screen
      webPreferences: {
        offscreen: true,
        javascriptEnabled: false, // the document is fully static markup
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    // Load the standalone invoice document. data: URLs keep the document
    // fully self-contained (embedded base64 logo + QR code render fine).
    const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
    await pdfWindow.loadURL(dataUrl);

    // Give the embedded images (logo/QR data URLs) a beat to decode.
    await new Promise((resolve) => setTimeout(resolve, 300));

    const pdfBuffer = await pdfWindow.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      printSelectionOnly: false,
      margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
      preferCSSPageSize: true,
    });

    const safeName = typeof suggestedName === 'string' && suggestedName.trim()
      ? suggestedName.trim()
      : `BLASTI-invoice-${Date.now()}.pdf`;

    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: shellT('حفظ فاتورة PDF', 'Enregistrer la facture PDF', 'Save invoice PDF'),
      defaultPath: safeName,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });

    if (canceled || !filePath) {
      return { ok: false, canceled: true };
    }

    await require('fs').promises.writeFile(filePath, pdfBuffer);
    console.log('[BLASTI Desktop] Invoice PDF saved:', filePath, `(${pdfBuffer.length} bytes)`);
    return { ok: true, path: filePath };
  } catch (err) {
    console.error('[BLASTI Desktop] Invoice PDF generation failed:', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (pdfWindow && !pdfWindow.isDestroyed()) {
      pdfWindow.destroy();
    }
  }
});

// ─── TV Screen / Second Monitor ─────────────────────────────────────────────
let tvWindow = null;

/**
 * Open a fullscreen TV display board on a second monitor (HDMI).
 * Falls back to the primary display if no second monitor is detected.
 *
 * IPC: 'tv-screen:open' — accepts { url: string }
 */
ipcMain.handle('tv-screen:open', async (event, { url } = {}) => {
  const { screen } = require('electron');
  const displays = screen.getAllDisplays();

  // Pick the external/second display, or fall back to primary
  let targetDisplay = displays.find((d) => d.bounds.x !== 0 || d.bounds.y !== 0);
  if (!targetDisplay && displays.length > 0) {
    targetDisplay = displays[0];
  }
  if (!targetDisplay) {
    console.error('[BLASTI Desktop] No displays found');
    return { success: false, error: 'No displays available' };
  }

  // Close existing TV window if open
  if (tvWindow && !tvWindow.isDestroyed()) {
    tvWindow.close();
    tvWindow = null;
  }

  const tvUrl = url || `${DEV_URL}/?mode=device&type=TV`;

  tvWindow = new BrowserWindow({
    x: targetDisplay.bounds.x,
    y: targetDisplay.bounds.y,
    width: targetDisplay.bounds.width || 1920,
    height: targetDisplay.bounds.height || 1080,
    fullscreen: true,
    kiosk: true, // Prevents user from exiting (Esc won't work — Ctrl+Alt+Del to exit)
    title: 'BLASTI TV Display — بلاصتي',
    backgroundColor: '#000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  tvWindow.loadURL(tvUrl);
  tvWindow.setMenuBarVisibility(false);

  // 0.6.96 — this machine now ANNOUNCES ITSELF as a kiosk while the TV/kiosk
  // window is open (beacon mode + mDNS TXT), so other BLASTI apps' scans show
  // a kiosk card and can send pairing requests to it.
  try { setLanBeaconMode('kiosk'); } catch { /* identity switch is best-effort */ }

  // 0.6.91 — device event stream: kiosk/TV window opened (kiosk mode entered).
  try {
    require('./local-api/lib/device-event').deviceEvent(
      'kiosk_enter',
      `TV/kiosk window opened (${targetDisplay.bounds.width}x${targetDisplay.bounds.height} @ x=${targetDisplay.bounds.x},y=${targetDisplay.bounds.y})`,
      { deviceType: 'TV', url: String(tvUrl).slice(0, 200) },
    );
  } catch { /* logging must never break the open path */ }

  // Reopen on second display if display config changes
  screen.on('display-added', () => {
    if (tvWindow && !tvWindow.isDestroyed()) {
      const newDisplays = screen.getAllDisplays();
      const ext = newDisplays.find((d) => d.bounds.x !== 0 || d.bounds.y !== 0);
      if (ext) {
        tvWindow.setBounds(ext.bounds);
        tvWindow.setFullScreen(true);
      }
    }
  });

  console.log(`[BLASTI Desktop] TV screen opened on display: x=${targetDisplay.bounds.x}, y=${targetDisplay.bounds.y}, ${targetDisplay.bounds.width}x${targetDisplay.bounds.height}`);

  return { success: true, display: { x: targetDisplay.bounds.x, y: targetDisplay.bounds.y, width: targetDisplay.bounds.width, height: targetDisplay.bounds.height } };
});

/**
 * Close the TV screen window.
 * IPC: 'tv-screen:close'
 */
ipcMain.handle('tv-screen:close', () => {
  if (tvWindow && !tvWindow.isDestroyed()) {
    tvWindow.close();
    tvWindow = null;
    // 0.6.96 — identity back to desktop when the kiosk window closes.
    try { setLanBeaconMode('desktop'); } catch { /* identity switch is best-effort */ }
    // 0.6.99 — the device surface is gone: stop advertising its uid.
    deviceSurfaceIdentity = null;
    // 0.6.91 — device event stream: kiosk/TV window closed (kiosk mode exited).
    try {
      require('./local-api/lib/device-event').deviceEvent('kiosk_exit', 'TV/kiosk window closed', { deviceType: 'TV' });
    } catch { /* logging must never break the close path */ }
    return { success: true };
  }
  return { success: false, error: 'No TV window open' };
});

/**
 * Check if a TV screen window is currently open.
 * IPC: 'tv-screen:status'
 */
ipcMain.handle('tv-screen:status', () => {
  return {
    isOpen: !!tvWindow && !tvWindow.isDestroyed(),
  };
});

// ─── Protocol Registration ────────────────────────────────────────────────────

app.setAsDefaultProtocolClient(PROTOCOL);

// macOS: handle open-url event
// 0.6.82 — guard against a destroyed window (URL used to be dropped
// silently); early sends are safe anyway since the preload now buffers
// 'deep-link' events until the SPA registers its onDeepLink consumer.
app.on('open-url', (_event, url) => {
  if (url && url.startsWith(`${PROTOCOL}://`)) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      mainWindow.webContents.send('deep-link', url);
    }
  }
});

// ─── App Lifecycle ────────────────────────────────────────────────────────────

// Phase 8d: Local-First Node Server for LAN Kiosk tablets
// Serves a minimal Express + Socket.IO server alongside Electron
// When external internet drops, LAN tablets can still connect to this local server
let localServer = null;

// ─── Sync Transformers (module-scope so all routes can use them) ────────────
// Convert between local SQLite format (snake_case, epoch ms, 0/1 booleans)
// and WatermelonDB client format (snake_case, epoch ms, 0/1 booleans).
// They're nearly identical, but we normalize timestamps and booleans.

function _transformLocalChangesForClient(localChanges) {
  // Local DB already stores data in WDB-compatible format (snake_case, epoch ms, 0/1)
  // Just pass through — the client expects this exact shape.
  return localChanges;
}

function _transformClientChangesToLocal(clientChanges) {
  // Client (WDB) sends snake_case table names with snake_case fields.
  // Local DB uses the same format. Just pass through.
  // Exception: convert ISO date strings to epoch ms if present.
  const result = {};

  for (const [table, modelChanges] of Object.entries(clientChanges)) {
    result[table] = {
      created: (modelChanges.created || []).map(_normalizeClientRecord),
      updated: (modelChanges.updated || []).map(_normalizeClientRecord),
      deleted: modelChanges.deleted || [],
    };
  }

  return result;
}

function _normalizeClientRecord(record) {
  const result = { ...record };

  // Convert ISO date strings to epoch ms for date columns
  const dateFields = ['joined_at', 'called_at', 'completed_at', 'cancelled_at', 'paused_at',
                      'created_at', 'updated_at'];
  for (const field of dateFields) {
    if (typeof result[field] === 'string' && result[field].match(/^\d{4}-\d{2}-\d{2}T/)) {
      result[field] = new Date(result[field]).getTime();
    }
  }

  return result;
}

// ─── Task 33-C: authorization-revoked bridge (sync engine → renderer) ────────
// When the sync engine CONFIRMS the cloud has rejected the session (401/403
// verified through the refresh-session discriminator — a network failure
// never revokes), the workspace locks and the renderer must force a logout →
// login screen. Direct module subscription (same pattern as the mutation
// listener self-wiring): events fire even before a window exists (guarded).
try {
  const syncServiceForEvents = require('./local-api/sync-service');
  syncServiceForEvents.onSyncEvent((evt) => {
    if (!evt || evt.type !== 'authorization-revoked') return;
    console.warn('[Main] Authorization revoked by cloud — notifying renderer:', evt.reason || 'unknown');
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('auth:revoked', { reason: evt.reason || 'token-rejected' });
      }
    } catch (_) { /* window gone */ }
  });
  console.log('[Main] Sync event bridge wired (authorization-revoked → auth:revoked IPC)');
} catch (bridgeErr) {
  console.warn('[Main] Could not wire the authorization-revoked bridge:', bridgeErr.message);
}

// ─── IPC: Auth bridge for cloud sync ────────────────────────────────────────
// The renderer process (which has access to NextAuth cookies) sends the JWT
// token to the main process so the cloud sync loop can authenticate.

/**
 * v2: Run the stage-based initial sync (local-api/initial-sync.js) using the
 * current session, then initialize the sync engine's pull cursor from the
 * snapshot sequence and start the background engine. Shared by the
 * cloud-sync:set-auth login flow and the cloud-sync:initial-sync IPC bridge
 * (used by the loading screen).
 */
// Single-flight guard (spec §29): the login form, auth-provider reload,
// fetch-with-retry and store rehydration can all call set-auth within seconds.
// One authoritative initial-sync job per session — concurrent callers join
// the in-flight promise instead of starting duplicate imports.
let _initialSyncInFlight = null;

async function _runInitialSyncFromSession() {
  if (_initialSyncInFlight) {
    console.log('[IPC] Initial sync already in flight — coalescing');
    return _initialSyncInFlight;
  }
  _initialSyncInFlight = _runInitialSyncFromSessionInner().finally(() => {
    _initialSyncInFlight = null;
  });
  return _initialSyncInFlight;
}

async function _runInitialSyncFromSessionInner() {
  const localApi = require('./local-api/index');
  let session = localApi.getSession();
  if (!session || !session.token || !session.user) {
    // Fall back to the persisted auth file (loading-screen flow).
    try {
      const authPath = path.join(app.getPath('userData'), 'blasti-auth.json');
      if (fs.existsSync(authPath)) {
        session = JSON.parse(fs.readFileSync(authPath, 'utf-8'));
      }
    } catch { /* ignore malformed auth file */ }
  }
  if (!session || !session.token || !session.user) {
    return { success: false, error: 'No active session — login first' };
  }

  const { localDb } = require('./local-api/lib/db');
  const cloudUrl = process.env.BLASTI_CLOUD_URL || CLOUD_BASE_URL;

  // Readiness gate: an already-READY workspace must NEVER re-import.
  // (Prevents the historic "Auth set — triggering immediate initial sync"
  // spam and pointless re-downloads on every session restore.)
  try {
    const { checkInitialSyncStatus } = require('./local-api/initial-sync');
    const status = await checkInitialSyncStatus(localDb, session.user.agencyId);
    if (status && status.status === 'READY') {
      console.log('[IPC] Workspace already READY — skipping initial sync');
      const syncServiceReady = require('./local-api/sync-service');
      try {
        if (localDb && !syncServiceReady.getStatus()?.isStarted) {
          syncServiceReady.startSync({
            localDb,
            cloudBaseUrl: cloudUrl,
            agencyId: session.user.agencyId || '',
          });
          console.log('[IPC] Sync service started (already-READY path) — cloud:', cloudUrl);
        }
      } catch (startErr) {
        console.warn('[IPC] Failed to start sync service (READY path):', startErr.message);
      }
      return { success: true, totalRecords: 0, duration: 0, alreadyInitialized: true };
    }
  } catch (statusErr) {
    console.warn('[IPC] Could not read initialization status (continuing):', statusErr.message);
  }

  const { runInitialSync } = require('./local-api/initial-sync');
  // "data loading failed" investigation — the initial sync runs concurrently
  // with the renderer's first dashboard load; its duration and outcome go
  // into the SAME rolling diag file the local API writes to.
  const { diagLog } = require('./local-api/lib/diag-log');
  const initialSyncStartedAt = Date.now();
  diagLog('INITIAL-SYNC start (user=' + (session.user.username || session.user.id) + ', agency=' + (session.user.agencyId || 'none') + ', cloud=' + cloudUrl + ')');
  const result = await runInitialSync({
    agencyId: session.user.agencyId,
    cloudAuthToken: session.token,
    cloudUrl: cloudUrl,
    db: localDb,
    // Task 48: session identity → stale-generation pre-flight (Step 0b) —
    // detects the re-seeded cloud (same email, new user id) and rebuilds the
    // local mirror BEFORE the staged import instead of crashing on P2002.
    sessionUserId: session.user.id || null,
    sessionUserEmail: session.user.email || null,
    sessionUserUsername: session.user.username || null,
    emitFn: (evt) => console.log('[InitialSync evt]', evt.type, evt.stage || ''),
  });
  diagLog('INITIAL-SYNC finished in ' + ((Date.now() - initialSyncStartedAt) / 1000).toFixed(1) + 's — success=' + (result ? !!result.success : 'null') +
    (result && result.success ? ' totalRecords=' + (result.totalRecords ?? '?') : ' error=' + (result && result.error ? result.error : 'unknown')));

  const syncService = require('./local-api/sync-service');
  if (result && result.success && typeof result.snapshotSequence === 'number') {
    // CURSOR INVARIANT (field round 6): prefer the BRIDGE's final sequence —
    // it proves ledger coverage up to F; the raw snapshotSequence (S) would
    // re-pull S..F (harmless but wasteful) and never explains a jump.
    const adoptedSeq = (typeof result.bridgeFinalSequence === 'number' && result.bridgeFinalSequence >= result.snapshotSequence)
      ? result.bridgeFinalSequence
      : result.snapshotSequence;
    await syncService.setInitialCursor(adoptedSeq, { source: 'ipc-post-init', snapshotSequence: result.snapshotSequence, bridgeFinalSequence: result.bridgeFinalSequence ?? null }).catch(() => {});
  }

  // Start the background engine after the initializer finishes (success OR
  // failure — an offline failure recovers via the pull-from-0 path once
  // connectivity returns). Starting after completion avoids racing the
  // staged import.
  try {
    if (localDb && !syncService.getStatus()?.isStarted) {
      syncService.startSync({
        localDb,
        cloudBaseUrl: cloudUrl,
        agencyId: session.user.agencyId || '',
      });
      console.log('[IPC] Sync service started after initial sync — cloud:', cloudUrl);
    }
  } catch (startErr) {
    console.warn('[IPC] Failed to start sync service after initial sync:', startErr.message);
  }

  return result;
}

ipcMain.handle('cloud-sync:set-auth', async (_event, { token, user, rememberMe, freshSignup }) => {
  try {
    const syncService = require('./local-api/sync-service');
    syncService.setAuth(token, user);

    // ── v2 initial sync: stage-based initializer ────────────────────────
    // Replaces the old syncService.initialSync() (deleted). Runs the
    // per-stage import, sets the engine cursor from the snapshot sequence,
    // then starts the background engine.
    try {
      // Import the session into the local API first so the initializer and
      // any local business calls during import have a session available.
      const localApi = require('./local-api/index');
      localApi.setSession(token, user);
      // Task 33-C: the renderer just completed a REAL cloud login (the cloud
      // validated the credentials) — this is fresh proof of authorization.
      // Record AUTHORIZED and lift any previous workspace lock.
      try {
        if (typeof localApi.markAuthorizationAuthorized === 'function') {
          await localApi.markAuthorizationAuthorized();
        }
      } catch (authzErr) {
        console.warn('[IPC] Could not mark authorization AUTHORIZED:', authzErr.message);
      }
    } catch (sessionErr) {
      console.warn('[IPC] Failed to import session to local API (early):', sessionErr.message);
    }
    try {
      if (freshSignup === true) {
        // 0.6.20 fresh-signup fix — the account was JUST created from this
        // very device: there is no agency (and no server data) to import.
        // Running the staged workspace import here played a fake "importing
        // your data" process and left the post-login gate on UNKNOWN → 75s
        // timeout → "failed". The REAL import is triggered by the
        // create-agency flow's setSessionToken call once the agency (and its
        // agencyId) exists — normal login paths are unaffected.
        console.log('[IPC] Fresh signup — skipping workspace initial import (no agency exists yet; the create-agency flow triggers the real import)');
      } else {
        _runInitialSyncFromSession().then((result) => {
          if (result && result.success) {
            if (result.alreadyInitialized) {
              console.log('[IPC] Initial sync skipped — workspace already READY');
            } else {
              console.log('[IPC] Initial sync after login: imported', result.totalRecords, 'records in', Math.round((result.duration || 0) / 1000) + 's');
            }
          } else {
            console.warn('[IPC] Initial sync after login failed:', result && result.error);
          }
        }).catch((err) => {
          console.warn('[IPC] Initial sync after login error:', err.message);
        });
      }
    } catch (initErr) {
      console.warn('[IPC] Failed to launch initial sync:', initErr.message);
    }

    // Persist auth to file so the loading screen can import agency data on next launch.
    // Task 2-b (sub-task 3) — REMEMBER-ME ENFORCEMENT (main-process side):
    //   rememberMe=true  → the durable file is written (session survives restarts).
    //   rememberMe=false → NO durable copy; any PREVIOUS durable copy is deleted
    //                      (a fresh non-remember login must not revive an older
    //                      remembered session) and the before-quit purge deletes
    //                      it again in case anything re-wrote it meanwhile.
    // Callers that do not send rememberMe keep the historic durable behavior.
    try {
      const authPath = authFilePath();
      const isRememberLogin = rememberMe === true;
      _ephemeralSessionActive = !isRememberLogin;
      if (isRememberLogin) {
        fs.writeFileSync(authPath, JSON.stringify({ token, user }, null, 2));
        console.log('[IPC] Cloud sync auth saved to', authPath, '(remember-me session)');
      } else {
        purgeDurableAuthFile('non remember-me login');
        console.log('[IPC] Non remember-me login — session kept in memory only (no auth file will survive this run)');
      }
    } catch (saveErr) {
      console.warn('[IPC] Failed to apply auth file policy:', saveErr.message);
    }

    return { success: true };
  } catch (err) {
    console.error('[IPC] cloud-sync:set-auth failed:', err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('cloud-sync:clear-auth', async () => {
  try {
    const syncService = require('./local-api/sync-service');
    syncService.clearAuth();

    // Remove persisted auth file
    try {
      purgeDurableAuthFile('logout / clear-auth');
    } catch { /* ignore */ }

    // Clear local API session
    try {
      const localApi = require('./local-api/index');
      localApi.clearSession();
    } catch { /* ignore */ }

    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ─── 0.6.20 — Full local reset ("fresh install") ─────────────────────────
// Backs the sidebar "Reset app data" action (desktop only). Wipes EVERYTHING
// the app stored on this device and relaunches as if freshly installed:
//   renderer side → cookies, localStorage, sessionStorage, IndexedDB
//                   (WatermelonDB), service workers, HTTP cache
//   main side    → the local SQLite workspace DB (blasti-local/), the local
//                  file store (blasti-files/), the durable auth file
//                  (blasti-auth.json), the local API session and the logs
// The CLOUD account and its data are never touched — after the relaunch the
// user logs in again and everything re-syncs from scratch.
ipcMain.handle('app:clear-all-data', async () => {
  try {
    console.log('[IPC] app:clear-all-data — wiping all local data (fresh-install reset)');

    // 1) Stop the engines FIRST: the background sync must not rewrite the
    //    auth file or the DB while we delete them, and the SQLite handle
    //    must be released before the files are removed.
    try {
      const syncService = require('./local-api/sync-service');
      if (typeof syncService.stopSync === 'function') syncService.stopSync();
      syncService.clearAuth();
    } catch (err) { console.warn('[Reset] sync engine stop failed (non-fatal):', err.message); }
    try {
      const localApi = require('./local-api/index');
      localApi.clearSession();
      if (typeof localApi.stopLocalApi === 'function') localApi.stopLocalApi();
    } catch (err) { console.warn('[Reset] local API stop failed (non-fatal):', err.message); }
    try { stopLanBeacon(); } catch { /* not started */ }

    // 2) Delete the main-process data directories + durable auth file.
    //    rmSync with retry — a just-closed SQLite handle can take a beat to
    //    release on Windows (EBUSY/EPERM).
    const rmWithRetry = (target, attempts = 3) => {
      for (let i = 1; i <= attempts; i++) {
        try {
          fs.rmSync(target, { recursive: true, force: true });
          console.log('[Reset] removed', target);
          return true;
        } catch (err) {
          if (i === attempts) { console.warn('[Reset] could not remove', target, ':', err.message); return false; }
          const wait = 250 * i;
          const until = Date.now() + wait;
          while (Date.now() < until) { /* sync spin — process is exiting anyway */ }
        }
      }
      return false;
    };
    const userData = app.getPath('userData');
    rmWithRetry(path.join(userData, 'blasti-local'));   // local SQLite workspace DB
    rmWithRetry(path.join(userData, 'blasti-files'));   // local file store (cloud keeps the mirrored copies)
    rmWithRetry(path.join(userData, 'logs'));           // diagnostic logs
    try { purgeDurableAuthFile('fresh-install reset'); } catch { /* already gone */ }

    // 3) Wipe the renderer session storage (cookies, localStorage,
    //    sessionStorage, IndexedDB, service workers, caches).
    try {
      const ses = (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.session)
        || session.defaultSession;
      await ses.clearStorageData({
        storages: [
          'cookies', 'localstorage', 'sessionstorage', 'indexdb',
          'serviceworkers', 'cachestoragedata', 'shadercache', 'websql',
        ],
      });
      await ses.clearCache();
      await ses.clearHostResolverCache();
      console.log('[Reset] renderer session storage wiped');
    } catch (err) { console.warn('[Reset] session wipe failed (non-fatal):', err.message); }

    // 4) Relaunch as a fresh install (same args — dev flags preserved).
    console.log('[Reset] relaunching app fresh');
    app.relaunch({ args: process.argv.slice(1) });
    app.exit(0);
    return { success: true };
  } catch (err) {
    console.error('[IPC] app:clear-all-data failed:', err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('cloud-sync:status', async () => {
  try {
    const syncService = require('./local-api/sync-service');
    return await syncService.getStatus();
  } catch {
    return null;
  }
});

ipcMain.handle('cloud-sync:trigger', async () => {
  try {
    const syncService = require('./local-api/sync-service');
    await syncService.triggerSyncNow();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ─── Task 2-b (sub-task 4): FULL data sync on demand ──────────────────────────
// Backs the post-login consent dialog ("Full data sync recommended — sync
// now?"). Runs the engine's FULL reconciliation path:
//   1. _runInitialSyncFromSession() — the staged workspace import; a no-op
//      (fast return) when the workspace is already READY, otherwise it owns
//      first-import recovery,
//   2. syncService.fullSyncNow() — outbox replay (push) + pull from sequence 0
//      (LWW) + record-level reconcile push.
// "Not now" never calls this — the incremental 30s cycle keeps running.
ipcMain.handle('sync:full-now', async () => {
  try {
    const startedAt = Date.now();
    let initResult = null;
    try {
      initResult = await _runInitialSyncFromSession();
    } catch (initErr) {
      console.warn('[IPC] sync:full-now initial-sync stage failed (continuing):', initErr.message);
    }
    let fullResult = null;
    try {
      const syncService = require('./local-api/sync-service');
      if (typeof syncService.fullSyncNow === 'function') {
        fullResult = await syncService.fullSyncNow();
      } else {
        // Older sync-service without fullSyncNow — the incremental trigger is
        // the best available approximation.
        await syncService.triggerSyncNow();
      }
    } catch (fullErr) {
      console.warn('[IPC] sync:full-now full pull failed:', fullErr.message);
      return { success: false, error: fullErr.message, init: initResult || null };
    }
    console.log('[IPC] sync:full-now completed in ' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's');
    return { success: true, init: initResult || null, full: fullResult || null };
  } catch (err) {
    console.error('[IPC] sync:full-now failed:', err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('cloud-sync:initial-sync', async () => {
  try {
    // v2: runs the stage-based initializer (local-api/initial-sync.js) with
    // the current session, sets the engine cursor and starts the engine.
    // Returns { success, totalRecords, duration, error?, alreadyInitialized? }
    // — the shape the loading-screen IPC bridge expects.
    return await _runInitialSyncFromSession();
  } catch (err) {
    console.error('[IPC] cloud-sync:initial-sync failed:', err.message);
    return { success: false, error: err.message };
  }
});

// ─── IPC: Network status from renderer (triggers immediate cloud sync) ──
ipcMain.on('network:online', () => {
  console.log('[Main] Renderer reports network is ONLINE — triggering cloud sync');
  try {
    const syncService = require('./local-api/sync-service');
    syncService.triggerSyncNow && syncService.triggerSyncNow().catch(() => {});
  } catch { /* sync service not loaded yet */ }
});

ipcMain.on('network:offline', () => {
  console.log('[Main] Renderer reports network is OFFLINE — LAN-only mode');
});

// ─── IPC: Local API Session (for embedded Hono server on port 3080) ──
ipcMain.handle('local-api:get-session', async () => {
  try {
    const localApi = require('./local-api/index');
    return localApi.getSession();
  } catch {
    return null;
  }
});

ipcMain.handle('local-api:set-session', async (_event, { token, user }) => {
  try {
    const localApi = require('./local-api/index');
    localApi.setSession(token, user);

    // Also set auth for the background sync service
    try {
      const syncService = require('./local-api/sync-service');
      syncService.setAuth(token, user);
    } catch { /* sync service not loaded yet */ }

    return { success: true };
  } catch (err) {
    console.error('[IPC] local-api:set-session failed:', err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('local-api:clear-session', async () => {
  try {
    const localApi = require('./local-api/index');
    localApi.clearSession();

    // Also clear sync service auth
    try {
      const syncService = require('./local-api/sync-service');
      syncService.clearAuth();
    } catch { /* sync service not loaded yet */ }

    return { success: true };
  } catch (err) {
    console.error('[IPC] local-api:clear-session failed:', err.message);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('local-api:status', async () => {
  try {
    const localApi = require('./local-api/index');
    return localApi.getStatus();
  } catch {
    return { port: null, dbReady: false, sessionActive: false };
  }
});

// ─── IPC: Background Sync Service ──
ipcMain.handle('sync:status', async () => {
  try {
    const syncService = require('./local-api/sync-service');
    return await syncService.getStatus();
  } catch {
    return { isSyncing: false, lastSyncAt: null };
  }
});

// ─── IPC: Renderer Error Reporting ──
// Uncaught renderer errors (window.onerror / unhandledrejection / React
// boundaries) surface HERE with their full stack — in the same terminal that
// runs `bun run electron:dev`. Standing directive: never hide a failure; make
// every crash isolatable from the user's log alone (round 7: the
// "Cannot read properties of null (reading 'split')" report had no stack).
ipcMain.on('renderer:error', (_event, payload) => {
  try {
    const p = payload && typeof payload === 'object' ? payload : { message: String(payload) };
    console.error(`[RendererError] ${p.kind || 'error'}: ${p.message}`);
    if (p.href) console.error(`[RendererError]   at: ${p.href}`);
    if (p.source) console.error(`[RendererError]   source: ${p.source}:${p.line ?? '?'}:${p.column ?? '?'}`);
    if (p.stack) console.error(`[RendererError] stack:\n${p.stack}`);
  } catch (logErr) {
    console.error('[RendererError] (failed to format payload)', logErr && logErr.message);
  }
});

ipcMain.handle('sync:trigger', async () => {
  try {
    const syncService = require('./local-api/sync-service');
    await syncService.triggerSyncNow();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('sync:conflicts', async () => {
  try {
    const syncService = require('./local-api/sync-service');
    return await syncService.getConflicts();
  } catch {
    return [];
  }
});

ipcMain.handle('sync:resolve-conflict', async (_event, { conflictId, resolution }) => {
  try {
    const syncService = require('./local-api/sync-service');
    await syncService.resolveConflict(conflictId, resolution);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ─── IPC: Local DB query bridge (for desktop renderer to read SQLite cache) ──
// The desktop renderer can query the local API's Prisma database via IPC.

ipcMain.handle('local-db:query', async (_event, { table, options }) => {
  try {
    const localApi = require('./local-api/index');
    const status = localApi.getStatus();
    if (!status.dbReady) return { success: false, error: 'Local database not ready', data: [] };
    const { localDb } = require('./local-api/lib/db');
    const model = localDb[table];
    if (!model) return { success: false, error: `Unknown model: ${table}`, data: [] };
    // 0.6.127 perf — this IPC fallback becomes the hot path for list pages
    // when the cloud is unreachable: an unpaginated findMany serialized a
    // WHOLE table over IPC on the main process (multi-second stalls exactly
    // when the app is offline/stressed). Cap every query and forbid
    // unbounded selects.
    const safeOptions = { ...(options || {}) };
    const take = Number(safeOptions.take);
    safeOptions.take = Number.isFinite(take) && take > 0 ? Math.min(Math.floor(take), 500) : 500;
    if (safeOptions.include) delete safeOptions.include; // relation fan-out not allowed over this bridge
    const data = await model.findMany(safeOptions);
    return { success: true, data };
  } catch (err) {
    return { success: false, error: err.message, data: [] };
  }
});

ipcMain.handle('local-db:get-by-id', async (_event, { table, id }) => {
  try {
    const localApi = require('./local-api/index');
    const status = localApi.getStatus();
    if (!status.dbReady) return { success: false, error: 'Local database not ready', data: null };
    const { localDb } = require('./local-api/lib/db');
    const model = localDb[table];
    if (!model) return { success: false, error: `Unknown model: ${table}`, data: null };
    const data = await model.findUnique({ where: { id } });
    return { success: true, data };
  } catch (err) {
    return { success: false, error: err.message, data: null };
  }
});

ipcMain.handle('local-db:count', async (_event, { table, options }) => {
  try {
    const localApi = require('./local-api/index');
    const status = localApi.getStatus();
    if (!status.dbReady) return { success: false, error: 'Local database not ready', count: 0 };
    const { localDb } = require('./local-api/lib/db');
    const model = localDb[table];
    if (!model) return { success: false, error: `Unknown model: ${table}`, count: 0 };
    const count = await model.count(options || {});
    return { success: true, count };
  } catch (err) {
    return { success: false, error: err.message, count: 0 };
  }
});

ipcMain.handle('local-db:status', async () => {
  try {
    const localApi = require('./local-api/index');
    const status = localApi.getStatus();
    return {
      ready: status.dbReady,
      port: status.port,
      sessionActive: status.sessionActive,
    };
  } catch {
    return { ready: false };
  }
});

app.whenReady().then(async () => {
  console.log(`[BLASTI Desktop] App ready — isDev: ${isDev}, platform: ${process.platform}`);
  console.log(`[BLASTI Desktop] Dev URL: ${DEV_URL}, Prod URL: ${PROD_URL}`);
  console.log(`[BLASTI Desktop] Electron version: ${process.versions.electron}, Node: ${process.versions.node}`);

  // ── Update self-heal (auto-update: download → install → restart) ──────
  // Must run BEFORE anything else: if a newer downloaded installer is still
  // pending, the previous silent install failed — finish it now and let the
  // PowerShell wrapper relaunch the freshly installed build.
  try { selfHealPendingInstaller(); } catch (healErr) {
    console.warn('[BLASTI Desktop] update self-heal failed (non-fatal):', healErr && healErr.message);
  }

  // DELTA UPDATES (0.6.30): finish an asar swap the previous session could
  // not perform (Windows file lock) — BEFORE anything else reads the asar.
  try { selfHealPendingAsarSwap(); } catch (healErr) {
    console.warn('[BLASTI Desktop] asar self-heal failed (non-fatal):', healErr && healErr.message);
  }

  // Task 40: stale-bundle guard — the build stamp is written by prebuild.js on
  // every package. An installed app whose stamp predates the latest fixes is
  // STALE: rebuild (bun run build:desktop) instead of debugging old code.
  let buildStamp = null;
  try { buildStamp = require('./build-stamp.json'); } catch { buildStamp = null; }
  console.log(`[BLASTI Desktop] Build: ${buildStamp && buildStamp.builtAt ? buildStamp.builtAt + (buildStamp.git ? ' (git ' + buildStamp.git + ')' : '') : 'SOURCE (no stamp — dev run)'}${buildStamp && buildStamp.builtAt && new Date(buildStamp.builtAt) < new Date(Date.now() - 30 * 24 * 3600 * 1000) ? ' — WARNING: build is over 30 days old' : ''}`);

  // ── DETERMINISTIC STARTUP ORDER (spec §28) ────────────────────────────
  // 1. resolve authoritative DB path (idempotent)
  // 2. open/init + migrate local DB (inside local API startup)
  // 3. start local API (diagnostics, loading-screen)
  // 4. determine initialization state → launch OR initialization screen
  try { setAuthoritativeDbPath(); } catch (err) {
    console.error('[BLASTI Desktop] FATAL — cannot resolve authoritative DB path:', err.message);
  }
  try { setAuthoritativeFilesDir(); } catch (err) {
    console.warn('[BLASTI Desktop] Could not resolve the local file store dir:', err.message);
  }

  // Set Content Security Policy
  setCSP();

  // ── Wire local→cloud immediacy (v2) ─────────────────────────────────
  // Every pending mutation logged by the local API triggers a debounced
  // (400ms) outbox replay in the sync service. No-op when offline or
  // unauthenticated — the 30s cycle / socket / 'online' paths cover those.
  try {
    const localApi = require('./local-api/index');
    const syncService = require('./local-api/sync-service');
    localApi.setMutationListener(() => {
      try { syncService.onLocalMutation(); } catch { /* engine not ready */ }
    });
    console.log('[BLASTI Desktop] Local mutation → outbox replay listener wired');
  } catch (wireErr) {
    console.warn('[BLASTI Desktop] Failed to wire mutation listener:', wireErr.message);
  }

  // ── LAN discovery beacon (Task 2-b) ────────────────────────────────────
  // Only broadcasts when the local API is LAN-bound (BLASTI_ENABLE_LAN /
  // BLASTI_LAN_BIND — see lib/lan-origin.js). Lets kiosks / other desktops
  // discover this machine on the LAN via UDP :3081 without any port scan.
  try { startLanBeacon(); } catch (beaconErr) {
    console.warn('[BLASTI Desktop] Discovery beacon failed to start (non-fatal):', beaconErr && beaconErr.message);
  }

  // Device install telemetry (Public App Settings rebuild): registers this
  // MACHINE with the cloud (stable fingerprint survives updates/reinstalls →
  // accurate device counts) and heartbeats every 6h. Pushed updates are
  // forwarded to the renderer as 'update:available'.
  try {
    const telemetry = require('./device-telemetry');
    telemetry.startDeviceTelemetry();
  } catch (telErr) {
    console.warn('[BLASTI Desktop] Device telemetry failed to start (non-fatal):', telErr && telErr.message);
  }

  // Task 49: the WINDOW is created FIRST — it is the primary user surface and
  // must appear even if tray creation misbehaves. Historically the tray was
  // created first; any failure above window creation left the app running
  // invisibly ("in Task Manager but never opens"). The tray is secondary and
  // must never block the window.
  createWindow();
  console.log('[BLASTI Desktop] Window created — loading screen active');

  // 0.6.76 — payment deep link on COLD start (Windows/Linux). When the OS
  // opens `blasti://payment/result?...` while the app is NOT running, this
  // process launches WITH the URL in argv; macOS delivers it via 'open-url'
  // and a warm start via 'second-instance', but a Windows cold start was
  // silently dropped — the payer returned from the gateway into a freshly
  // opened app that never routed to the payment result. Forward the argv URL
  // to the renderer once its page has finished loading.
  try {
    const coldDeepLink = (process.argv || []).find((arg) => String(arg).startsWith(`${PROTOCOL}://`));
    if (coldDeepLink && mainWindow && !mainWindow.isDestroyed()) {
      const wc = mainWindow.webContents;
      const sendColdDeepLink = () => {
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('deep-link', coldDeepLink);
            console.log('[BLASTI Desktop] Cold-start deep link forwarded:', coldDeepLink);
          }
        } catch (sendErr) {
          console.warn('[BLASTI Desktop] Cold-start deep link send failed:', sendErr && sendErr.message);
        }
      };
      if (wc.isLoading()) {
        wc.once('did-finish-load', sendColdDeepLink);
      } else {
        sendColdDeepLink();
      }
    }
  } catch (deepLinkErr) {
    console.warn('[BLASTI Desktop] Cold-start deep link parse failed:', deepLinkErr && deepLinkErr.message);
  }

  try {
    createTray();
  } catch (err) {
    console.warn('[BLASTI Desktop] Tray creation failed (window unaffected):', err && err.message);
  }

  // Task 49 watchdog: if no window is visible 30s after ready, surface an
  // error box (with the log path) instead of sitting in the background
  // invisibly forever.
  setTimeout(() => {
    const visible = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible();
    if (!visible) {
      console.error('[BLASTI Desktop] Watchdog: no visible window 30s after ready — surfacing error box');
      const file = logFilePath || initFileLogger();
      try {
        dialog.showErrorBox(
          'BLASTI did not open a window',
          'BLASTI is running but no window appeared within 30 seconds.\n\n' +
            'Technical details were written to:\n' + (file || '%APPDATA%\\BLASTI\\logs\\main.log') + '\n\n' +
            'To recover: fully exit BLASTI (system tray → Exit, or Task Manager → end all BLASTI processes), then start it again.'
        );
      } catch { /* */ }
    }
  }, 30000);

  // ── Run Startup Diagnostics ──────────────────────────────────────────
  // The launch gate is already showing. runStartupDiagnostics waits for the
  // gate renderer's ready signal, runs the suite, then reports the verdict
  // to the gate (dev gate: per-step updates; consumer gate: error/success).
  try {
    await runStartupDiagnostics();
  } catch (err) {
    // runStartupDiagnostics handles its own errors — this guard only keeps
    // the whenReady chain alive for the macOS activate handler below.
    console.error('[BLASTI Desktop] Startup diagnostics runner crashed:', err.message);
  }

  // macOS: re-create window when dock icon is clicked
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

app.on('window-all-closed', () => {
  // Task 2-b (sub-task 5): the embedded local API must die WITH the app.
  // On Windows/Linux a closed last window now always quits the process —
  // the tray/LAN keep-alive that used to leave :3080 serving with no window
  // is gone (the user-facing "local api still running after close" bug).
  // On macOS the standard keep-active convention is preserved; the embedded
  // services keep serving because the app is still genuinely open there.
  shutdownEmbeddedServices('window-all-closed');
  killBlastiChildProcessTree();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Task 2-b-1: HARD-QUIT BACKSTOP — the quit sequence must never stall with
// the embedded local API (:3080) still serving. Electron CAN stall a quit:
// a renderer's beforeunload handler blocking the window close, a wedged
// keep-alive socket, or a lifecycle hook that never returns all leave the
// process (and :3080) alive after the user closed the app — the exact
// "local api still running after close" report. Arm a 5s timer on the FIRST
// before-quit; if the process is somehow still alive when it fires,
// app.exit(0) bypasses every remaining lifecycle event and tears the process
// down immediately. Cleared on the 'quit' event (normal completion).
let _hardQuitBackstop = null;

app.on('before-quit', () => {
  isQuitting = true;
  // Task 2-b (sub-task 5): idempotent teardown before Electron tears down
  // windows — stops the sync engine, the local API (:3080), the realtime
  // socket, the file-sync worker and the beacon, and purges non-persisted
  // (non remember-me) session state. Safe on double-quit paths.
  shutdownEmbeddedServices('before-quit');
  killBlastiChildProcessTree();
  if (!_hardQuitBackstop) {
    _hardQuitBackstop = setTimeout(() => {
      console.error('[BLASTI Desktop] Quit stalled for 5s — forcing exit so the local API cannot outlive the app');
      try { app.exit(0); } catch { process.exit(0); }
    }, 5000);
  }
});

// ─── Cleanup ──────────────────────────────────────────────────────────────────

app.on('will-quit', () => {
  // Task 2-b (sub-task 5): last-chance teardown (covers quit paths that
  // bypass before-quit, e.g. some auto-updater flows).
  shutdownEmbeddedServices('will-quit');
  killBlastiChildProcessTree();

  // Clean up any resources
  if (tray) {
    tray.destroy();
    tray = null;
  }
});

// Task 2-b (sub-task 5): the process is going away NOW — the embedded HTTP
// server must not hold the event loop open a millisecond longer than needed.
app.on('quit', (_event, exitCode) => {
  console.log('[BLASTI Desktop] Quitting (exit code ' + exitCode + ') — embedded services already stopped');
  shutdownEmbeddedServices('quit');
  killBlastiChildProcessTree();
  // Task 2-b-1: quit completed normally — disarm the hard-quit backstop.
  if (_hardQuitBackstop) { clearTimeout(_hardQuitBackstop); _hardQuitBackstop = null; }
});

} // ── end else (NOT the update waiter) — closes the bail-out opened before
  //   requestSingleInstanceLock: the waiter branch above exits on its own
  //   and must never execute any of the module-level app wiring.
