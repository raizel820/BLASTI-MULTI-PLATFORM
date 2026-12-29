import type { NextConfig } from "next";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { resolve } from "path";
import { networkInterfaces } from "os";

// When NEXT_BUILD_MODE=export is set, the build produces a static export
// suitable for Capacitor mobile apps. In this mode, output is set to "export".
const isExportMode = process.env.NEXT_BUILD_MODE === "export";

// ─── Mobile RELEASE env (apps/mobile/.env.production) ──────────────
// `bun run build:android:release` (apps/mobile) and root `mobile:apk:release`
// set BLASTI_MOBILE_BUILD=1. When that marker is present — and ONLY then —
// every key defined in apps/mobile/.env.production is applied to this build
// with the HIGHEST precedence: it overrides apps/web/.env.production (the
// emulator/dev defaults). This is what bakes the VPS URL into the release
// APK and ships NEXT_PUBLIC_SERVER_DISCOVERY=0 (no LAN scan, no manual
// address UI — the app talks ONLY to the baked server).
// 0.6.141 — the ANDROID STUDIO entry points default to PRODUCTION now:
//   root `mobile:android` and `apps/mobile build:android` both set the
//   marker (so a Studio release build bakes https://blastidz.online and
//   ships the discovery lock). The dev/emulator workflow that still needs
//   full discovery moved to `mobile:android:dev` / `build:android:dev`,
//   and build.gradle REFUSES a release build over a dev-flavored bundle.
// NEXT_BUILD_MODE is filtered out: build scripts own it.
const RESERVED_MOBILE_ENV_KEYS = new Set(["NEXT_BUILD_MODE"]);

function parseEnvFileText(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let body = line;
    if (body.startsWith("export ")) body = body.slice(7).trim();
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (RESERVED_MOBILE_ENV_KEYS.has(key) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = body.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value[0] === '"' && value.endsWith('"')) || (value[0] === "'" && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}

function readMobileReleaseEnv(): Record<string, string> {
  if (!isExportMode || process.env.BLASTI_MOBILE_BUILD !== "1") return {};
  try {
    // __dirname = apps/web → the phone app lives one level up.
    return parseEnvFileText(readFileSync(resolve(__dirname, "../mobile/.env.production"), "utf8"));
  } catch {
    // Missing/unreadable file → a plain dev-default release build.
    return {};
  }
}

const mobileReleaseEnv = readMobileReleaseEnv();
// Belt & suspenders: Next.js has ALREADY loaded apps/web/.env.production by
// the time this config is evaluated, so this assignment is what gives the
// mobile file precedence; the `env:` key below re-asserts it for inlining.
Object.assign(process.env, mobileReleaseEnv);

// ─── 0.6.135 — BLASTI APP EDITION (Google Play policy) ──────────────
// Resolution order: NEXT_PUBLIC_BLASTI_EDITION (explicit) > the mobile
// release env file (just merged above) > BLASTI_EDITION (npm scripts use
// the non-prefixed name) > 'direct' (full edition with payments).
//   play   → Google Play AAB: every payment-starting surface is stripped.
//   direct → website APK / desktop / web app: payments fully available.
// scripts/gradle.js and apps/api app-builds.ts read the baked marker below
// and REFUSE to produce release artifacts when edition and task disagree
// (bundleRelease requires play, assembleRelease requires direct), so the
// AAB/APK pair can never silently swap editions.
const editionRaw = String(
  process.env.NEXT_PUBLIC_BLASTI_EDITION ||
  process.env.BLASTI_EDITION ||
  "",
).trim().toLowerCase();
const BLASTI_EDITION = editionRaw === "play" ? "play" : "direct";
process.env.NEXT_PUBLIC_BLASTI_EDITION = BLASTI_EDITION;

// ─── 0.6.171 — PLAY EDITION CODE-LEVEL PAYMENT EXCLUSION ────────────
// The 0.6.135 runtime flag (IN_APP_PAYMENTS_ENABLED) HIDES payment UI, but
// hidden UI still ships its code: the 0.6.169 checkout wizard, payment
// methods step, SMS purchase dialog, gateway client and settle-watcher were
// all statically imported and therefore present in the Play AAB. Google Play
// policy review (and the product requirement) demands the payment code NOT
// EXIST in the bundle — not merely be unreachable.
//
// When the edition is 'play', every import of the payment-only modules below
// (static AND dynamic, e.g. page.tsx's lazyNamed payment-result chunk) is
// redirected to a tiny interface-compatible stub under
// src/lib/play-edition-stubs/. The real modules drop out of the module graph
// entirely — `grep` over the export output proves zero payment markers.
// Direct editions (website APK / desktop / web) resolve the real modules and
// never see the stubs.
//
// NOTE: import sites MUST use the absolute `@/…` specifier (never a relative
// './file') for the alias to catch them — audited for every payment module.
const PLAY_EDITION_ALIASES: Record<string, string> = BLASTI_EDITION === "play"
  ? {
      // Turbopack resolveAlias values are PROJECT-ROOT-RELATIVE requests
      // (apps/web is the project root) — absolute FS paths are NOT valid
      // alias targets there.
      //
      // ─── PAYMENTS (0.6.171) ───
      "@/lib/chargily-checkout": "./src/lib/play-edition-stubs/chargily-checkout.ts",
      "@/lib/payment-settle-watcher": "./src/lib/play-edition-stubs/payment-settle-watcher.ts",
      "@/lib/payment-deep-link": "./src/lib/play-edition-stubs/payment-deep-link.ts",
      // 0.7.07 — COMPLETE payment exclusion (Play policy): the Chargily
      // settlement toast component is mounted ONCE from client-boot-hardening
      // (the always-mounted boot path) — without this alias the real
      // payment:*/Chargily socket-listening code shipped in every Play AAB
      // even though nothing could ever settle. The return-view resolver is
      // aliased too: its real consumers are already stubbed, this closes the
      // door on any future importer resurrecting it.
      "@/lib/payment-realtime": "./src/lib/play-edition-stubs/payment-realtime.tsx",
      "@/lib/payment-return-view": "./src/lib/play-edition-stubs/payment-return-view.ts",
      "@/components/agency/subscriptions/checkout-dialog": "./src/lib/play-edition-stubs/checkout-dialog.tsx",
      "@/components/shared/checkout/payment-methods": "./src/lib/play-edition-stubs/payment-methods.tsx",
      "@/components/customer/profile/sms-purchase-dialog": "./src/lib/play-edition-stubs/sms-purchase-dialog.tsx",
      "@/components/shared/payment-result": "./src/lib/play-edition-stubs/payment-result.tsx",
      "@/components/admin/admin-payment-engine": "./src/lib/play-edition-stubs/admin-payment-engine.tsx",
      "@/components/admin/admin-payment-settings": "./src/lib/play-edition-stubs/admin-payment-settings.tsx",
      "@/components/admin/admin-payment-reconciliation": "./src/lib/play-edition-stubs/admin-payment-reconciliation.tsx",
      //
      // ─── SERVER-DELIVERED APP UPDATES (0.7.05) ───
      // Google Play forbids an app from carrying its own update channel
      // (this is exactly the "push delta updates" code the Play AAB must not
      // contain). The whole pipeline drops out of the module graph: the
      // /api/app-builds checker, the pushed `update:available` ingestion, the
      // DownloadManager polling + install prompts, the update settings card,
      // and the self-hosted installer download surfaces (landing download
      // section / header CTA — promoting out-of-Play installs is equally
      // policy-hostile).
      "@/store/use-app-update-store": "./src/lib/play-edition-stubs/use-app-update-store.ts",
      "@/lib/app-update-settings": "./src/lib/play-edition-stubs/app-update-settings.ts",
      "@/components/shared/app-update-manager": "./src/lib/play-edition-stubs/app-update-manager.tsx",
      "@/components/shared/app-update-settings-card": "./src/lib/play-edition-stubs/app-update-settings-card.tsx",
      "@/components/platform/download-section": "./src/lib/play-edition-stubs/download-section.tsx",
      "@/components/platform/download-app-button": "./src/lib/play-edition-stubs/download-app-button.tsx",
    }
  : {};

// Bake a machine-readable marker INTO the export. `public/` is copied
// verbatim into out/ (and from there into the Capacitor android assets by
// `cap sync`), so every consumer reads the same truth:
//   • scripts/gradle.js           → apps/web/out/blasti-edition.json
//   • the mobile app at runtime   → GET /blasti-edition.json (own origin)
//   • humans                      → open the file
// The app-edition.ts module itself carries the compile-time constant —
// this marker only exists so BUILD tooling can verify the export without
// scanning minified JS. Gitignored; regenerated on every build.
try {
  mkdirSync(resolve(__dirname, "public"), { recursive: true });
  writeFileSync(
    resolve(__dirname, "public", "blasti-edition.json"),
    JSON.stringify(
      {
        edition: BLASTI_EDITION,
        inAppPaymentsEnabled: BLASTI_EDITION === "direct",
        // 0.6.141 — ANDROID STUDIO RELEASE GUARD inputs. The Android
        // release build refuses a bundle that was NOT produced with the
        // mobile production env (apps/mobile/.env.production): such a
        // bundle ships the emulator defaults + LAN discovery with a
        // manual server-address prompt — the "development version"
        // reported from Android Studio release builds. mobileRelease=true
        // + serverDiscoveryLocked=true is what build.gradle requires.
        mobileRelease: Object.keys(mobileReleaseEnv).length > 0,
        serverDiscoveryLocked:
          String(mobileReleaseEnv.NEXT_PUBLIC_SERVER_DISCOVERY ?? "").trim() === "0",
        apiUrl: String(
          mobileReleaseEnv.NEXT_PUBLIC_API_URL ??
            process.env.NEXT_PUBLIC_API_URL ??
            "",
        ).trim().replace(/\/+$/, ""),
        version: JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8")).version,
        generatedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
  );
} catch { /* read-only FS — build tooling falls back to a warning */ }

// Task 41-b — phones/tablets on the same Wi-Fi open the dev server via this
// machine's LAN IP (http://<pc-ip>:3000). Next.js 16 blocks cross-origin
// requests to dev assets (/_next/*) for any origin not listed in
// allowedDevOrigins: module scripts send an Origin header, so Turbopack
// chunks fail to load on the phone → ChunkLoadError → the bounded
// auto-recovery reload in client-boot-hardening.tsx fires every cooldown →
// "the UI keeps flickering and components appear/disappear" on real phones.
// Fix: allow every private IPv4 address of THIS machine so LAN devices can
// fetch dev chunks. Recomputed at server start — survives IP changes.
function privateLanOrigins(): string[] {
  try {
    const nets = networkInterfaces();
    const origins: string[] = [];
    for (const list of Object.values(nets)) {
      for (const net of list ?? []) {
        if (net.family !== "IPv4" || net.internal) continue;
        if (!origins.includes(net.address)) origins.push(net.address);
      }
    }
    return origins;
  } catch {
    return [];
  }
}

const nextConfig: NextConfig = {
  // Static export for Capacitor mobile builds (NEXT_BUILD_MODE=export).
  ...(isExportMode ? { output: "export" as const } : {}),

  // 0.6.171 — play-edition payment stubs (see PLAY_EDITION_ALIASES above).
  // Turbopack is the production bundler for `next build` in Next 16 — that is
  // what gradle.js / the AAB pipeline run, so the alias lives under
  // turbopack.resolveAlias. (Top-level `resolve` is not a valid Next 16 key.)
  ...(Object.keys(PLAY_EDITION_ALIASES).length > 0
    ? {
        turbopack: {
          resolveAlias: PLAY_EDITION_ALIASES,
        },
      }
    : {}),

  // 0.6.144 — OUT-OF-PLACE PRODUCTION BUILDS (deploy-oracle-vps.sh sets
  // NEXT_DIST_DIR=.next-next): the VPS deploy used to run `next build` IN
  // PLACE while the old `blasti-web` process kept serving from the same
  // `.next` directory. A build that died partway (OOM on the small box,
  // interrupted watcher…) left the live server referencing chunk files the
  // crashed build had already replaced/deleted → those chunk requests 500'd
  // and the browser hung on the SSR "loading" spinner FOREVER (React never
  // hydrated, so the client-side chunk recovery could not run either — this
  // was the "web stuck at loading, desktop/mobile fine" report). Building
  // into a SEPARATE distDir keeps the live `.next` bit-for-bit untouched
  // until the deploy script atomically swaps it in right before the restart.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),

  // Mobile release overrides from apps/mobile/.env.production (see above).
  ...(Object.keys(mobileReleaseEnv).length > 0 ? { env: mobileReleaseEnv } : {}),

  // logs-1 — the REAL monorepo version inlined into the client bundle so the
  // remote logger (and any UI surface) can label log batches/web sessions
  // with the actual release even outside the native shells (where
  // getAppVersion() has no bridge to ask). Bumped automatically by
  // scripts/version-set.js via package.json — never edit this by hand.
  env: {
    NEXT_PUBLIC_BLASTI_VERSION: JSON.parse(
      readFileSync(resolve(__dirname, "package.json"), "utf8"),
    ).version as string,
    // 0.6.135 — inlined into the client bundle (see the resolution block
    // above): app-edition.ts compiles to a constant, so the Play bundle
    // tree-shakes the payment code paths.
    NEXT_PUBLIC_BLASTI_EDITION: BLASTI_EDITION,
  },

  reactStrictMode: true,

  // Skip type-checking during build — type errors are caught by IDE/lint CI.
  typescript: {
    ignoreBuildErrors: true,
  },

  // Cap Turbopack's NATIVE heap (bytes) — the V8 --max-old-space-size cap in
  // scripts/dev-web.cjs does not cover Turbopack's Rust-side memory, which is
  // what actually ballooned next-server RSS past 2GB and got it OOM-killed on
  // 4GB dev machines the moment a browser opened alongside it.
  //
  // 0.6.150 — MEASURED ON THE 4GB SANDBOX: the real root cause of the
  // recurring "preview refused to connect / stuck at loading / works a few
  // minutes then stuck" loop is that the '/' dev compile builds the ENTIRE
  // SPA (all 55 hash-routed views, SSR + client passes ≈ 230MB of emitted
  // JS) and peaks at ~2.2GB RSS with an idle floor right there. dmesg shows
  // the host OOM reaper killing next-server at 1.86GB and 2.1GB. The limit
  // below is an aggressive-GC trigger (NOT a hard cap — RssAnon hit 1.99GB
  // with it at 450MB), so the durable guards live in dev-web-spawn.sh
  // (memory gate before spawning) and sandbox-keeper.sh (idle RSS guard +
  // cooldown). Dev-only key (builds are unaffected). The persistent FS cache
  // stays ON: with it, a server restart recompiles '/' in ~7s instead of
  // ~35s and pays a smaller memory peak.
  ...(process.env.NODE_ENV !== "production" && !isExportMode
    ? {
        experimental: {
          turbopackMemoryLimit: 450 * 1024 * 1024,
          ...(process.env.BLASTI_TURBOPACK_FS_CACHE === "0"
            ? { turbopackFileSystemCacheForDev: false }
            : {}),
        },
      }
    : {}),

  images: {
    unoptimized: true,
  },

  // 0.6.150 NOTE — serverExternalPackages (maplibre-gl, @nozbe/watermelondb)
  // was TRIED to shrink the SSR compile and REVERTED: measured memory gain was
  // ~0 (2.26GB → 2.19GB peak, inside noise) while externalization breaks
  // non-JS assets (maplibre's CSS import can never be external) and an
  // externalized framer-motion resolves its own React copy → SSR
  // "Cannot read properties of null (reading 'useState')". The durable
  // mitigation for the compile peak is the spawn memory gate + keeper guard.

  // SECURITY (0.6.126 audit T1-4): baseline hardening headers. The web app
  // shipped NO security headers at all before this — clickjackable (no
  // frame-ancestors), MIME-sniffable, no referrer discipline. CSP is
  // deliberately NOT set here: the app's runtime (Google Maps loader, Radix
  // inline styles, Next dev runtime) breaks under a naive policy and a broken
  // CSP bricks the UI; introducing CSP needs its own measured rollout
  // (nonce-based script-src + style-src audit).
  //
  // 0.6.151 — PREVIEW FIX ("refused to connect"): X-Frame-Options: DENY here
  // made the platform preview panel (an <iframe> on *.space-z.ai) refuse to
  // render the app — the browser rejects the frame BEFORE any JS runs, which
  // is exactly the dead preview symptom. frame-ancestors replaces it: modern
  // browsers honor CSP and IGNORE X-Frame-Options entirely when
  // frame-ancestors is present, so 'self' still blocks all third-party
  // framing while the platform preview origins are explicitly allowed.
  // X-Frame-Options: SAMEORIGIN stays as the legacy-browser fallback (those
  // browsers cannot run the preview panel anyway).
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'self' https://*.space-z.ai" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=(self)" },
          { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
        ],
      },
    ];
  },

  // Allow cross-origin dev resources from the preview panel, local loopback,
  // and this machine's private LAN IPs (phones/tablets on the same Wi-Fi).
  // NOTE: `*` only matches ONE full DNS label — `preview-chat-*.space-z.ai`
  // never matched the real hosts (preview-chat-<uuid>.space-z.ai) and dev
  // kept blocking /_next fonts/chunks. `*.space-z.ai` covers every preview
  // session regardless of chat id.
  allowedDevOrigins: [
    ...privateLanOrigins(),
    '*.space-z.ai',
    'localhost',
    '127.0.0.1',
  ],

  // NOTE: API proxy rewrites have been REMOVED.
  //
  // Previously, /api/* requests were proxied to the cloud API (localhost:3003).
  // In Next.js 16, when the rewrite destination is unreachable, the proxy can
  // crash the entire dev server. This was causing the Electron desktop app
  // to "stop working" when the cloud API was shut down.
  //
  // The API client (api-client.ts) now handles routing directly:
  // - Web browser: connects to cloud API URL (NEXT_PUBLIC_API_URL or localhost:3003)
  // - Electron: connects to cloud API, with automatic LAN failover to localhost:3080
  // - Capacitor: connects to cloud API URL (NEXT_PUBLIC_API_URL)
  //
  // Socket.IO: handled client-side via the useRealtime hook.
};

export default nextConfig;
