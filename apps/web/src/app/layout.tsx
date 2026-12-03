import type { Metadata, Viewport } from "next";
import Script from "next/script";
import { Geist, Geist_Mono } from "next/font/google";
import { ThemeProvider } from "next-themes";
import { AuthProvider } from "@/components/providers/auth-provider";
import { ErrorBoundary } from "@/components/shared/error-boundary";
import { RootRecoveryBoundary } from "@/components/shared/root-recovery-boundary";
import { ClientBootHardening } from "@/components/shared/client-boot-hardening";
import { UploadImageRecovery } from "@/components/shared/upload-image-recovery";
import { AppUpdateManager } from "@/components/shared/app-update-manager";
import { LockscreenNotificationGate } from "@/components/shared/lockscreen-notification";
import { AppIntroAnimation } from "@/components/shared/app-intro-animation";
import { PlatformProvider } from "@/hooks/use-platform";
import { DatabaseProvider } from "@/db/provider";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "BLASTI - بلاصتي - إدارة الطوابير الذكية",
  description: "بلاصتي - منصة إدارة الطوابير الذكية للمؤسسات في الجزائر. انضم للطوابير عن بعد وتتبع موقعك في الوقت الحقيقي. Available on Web, Desktop (Electron), and Mobile (Capacitor).",
  icons: {
    icon: [
      { url: "/logo.png", type: "image/png" },
      { url: "/favicon.png", sizes: "64x64", type: "image/png" },
      { url: "/logo-192.png", sizes: "192x192", type: "image/png" },
      { url: "/logo-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: "/apple-touch-icon.png",
  },
};

// P2-12 — PWA posture: browser UI (address bar / install prompt) tints with
// the brand emerald; the full manifest lives in app/manifest.ts.
export const viewport: Viewport = {
  themeColor: "#059669",
  // 0.6.51 mobile audit — without viewport-fit=cover every env(safe-area-*)
  // value in the app (bottom bar, PlatformFrame top pad, sticky header)
  // resolves to 0 on notched iPhones in browsers → bars land under the home
  // indicator / status bar.
  viewportFit: "cover",
};

// 0.6.144 — BOOT WATCHDOG (inline, pre-React).
// The production "web app stuck on جاري التحميل… forever" incident was chunk
// files 500ing AFTER the server HTML had shipped its references (a crashed
// in-place deploy left .next corrupted). When the JS never arrives, React
// never hydrates, so EVERY client-side recovery (error boundaries, the
// chunk-reload handler in ClientBootHardening) is dead code — only something
// inside the server-rendered HTML itself can recover. This tiny inline script:
//   1. reloads the page up to TWICE when the app hasn't booted ~15s after the
//      HTML arrived (a fresh reload re-fetches the HTML + chunk manifest);
//   2. if it still hasn't booted, stops hiding the failure and appends a
//      plain-DOM "Reload" card (no framework needed) under the spinner.
// AuthProvider sets window.__BLASTI_BOOTED__ + clears the reload counter the
// moment the real UI renders, which disarms both timers for healthy boots.
const BOOT_WATCHDOG_SNIPPET = `(function(){try{
var KEY='blasti-boot-reloads',n=0;
try{n=parseInt(sessionStorage.getItem(KEY)||'0',10)||0;}catch(e){}
var armReload=function(){try{
if(window.__BLASTI_BOOTED__)return;
try{sessionStorage.setItem(KEY,String(n+1));}catch(e){}
location.reload();
}catch(e){}};
if(n<2){setTimeout(armReload,15000);}
setTimeout(function(){try{
if(window.__BLASTI_BOOTED__)return;
if(document.getElementById('blasti-boot-note'))return;
var el=document.createElement('div');el.id='blasti-boot-note';
el.setAttribute('style','position:fixed;left:0;right:0;bottom:14vh;text-align:center;font-family:system-ui,-apple-system,sans-serif;font-size:14px;color:#64748b;z-index:2147483647;direction:rtl');
el.innerHTML='<button onclick="location.reload()" style="cursor:pointer;font:inherit;font-size:15px;padding:10px 26px;border-radius:9999px;border:1px solid #d1d5db;background:#fff;color:#059669;font-weight:600">'+('\\u062A\\u0639\\u062F\\u0651\\u0631 \\u062A\\u062D\\u0645\\u064A\\u0644 \\u0627\\u0644\\u062A\\u0637\\u0628\\u064A\\u0642 \\u2014 \\u0625\\u0636\\u063A\\u0637 \\u0644\\u0644\\u0645\\u062D\\u0627\\u0648\\u0644\\u0629 \\u0645\\u062C\\u062F\\u062F\\u0627')+'</button>';
(document.body||document.documentElement).appendChild(el);
}catch(e){}},25000);
}catch(e){}})();`;

// BUILD-TIME PARSE GUARD — layout.tsx module scope is evaluated during
// `next build` prerendering, so a syntactically broken snippet FAILS THE
// BUILD (the deploy script keeps the live site untouched) instead of
// silently disabling the production recovery path forever. 0.6.145: the
// 0.6.144 snippet shipped with "Missing catch or finally after try" — the
// browser refused to parse it, the watchdog NEVER armed, and every boot
// failure degraded back into the infinite loading hang it exists to fix.
try {
  new Function(BOOT_WATCHDOG_SNIPPET);
} catch (err) {
  throw new Error(
    `BOOT_WATCHDOG_SNIPPET does not parse — refusing to ship a dead boot watchdog: ${(err as Error).message}`,
  );
}

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    // Phase 4: Dynamic RTL/LTR — removed hardcoded dir="rtl" and lang="ar"
    // Direction is now managed dynamically by useAppStore based on the active language
    // The DirectionManager component in AuthProvider handles document direction updates
    <html lang="ar" data-scroll-behavior="smooth" suppressHydrationWarning>
      <body className={`${geistSans.variable} ${geistMono.variable} antialiased bg-background text-foreground font-[family-name:var(--font-geist-sans)]`}>
        {/* 0.6.144 — boot watchdog (see BOOT_WATCHDOG_SNIPPET above). Inline in
            the body HTML so it runs even when every other script on the page
            failed to load — that is exactly the failure it exists to recover. */}
        <script dangerouslySetInnerHTML={{ __html: BOOT_WATCHDOG_SNIPPET }} />
        {/* ResizeObserver loop fix (Task 53) — must run before any Next.js
            code, hydration, or recharts observers are created. Wraps
            window.ResizeObserver with a rAF-deferred version (source fix for
            "ResizeObserver loop completed with undelivered notifications" on
            chart-heavy screens like #/admin/analytics) and swallows that one
            benign error message as a backstop. */}
        <Script src="/resize-observer-fix.js" strategy="beforeInteractive" />
        <RootRecoveryBoundary>
          <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false} disableTransitionOnChange>
          {/* Launch intro — Capacitor shells only (web/desktop skip; ?intro=1 previews) */}
          <AppIntroAnimation />
          {/* Task 41 — legacy SW unregister + chunk-error auto-recovery (phone flicker fix) */}
          <ClientBootHardening />
          {/* Native-shell image recovery — retries failed /api/upload/file
              <img> loads against proven bases (desktop cloud base, adopted
              native resolver base, gateway relative). Placeholder fix. */}
          <UploadImageRecovery />
          {/* Public App Settings rebuild — delivers checked/pushed updates inside
              the desktop shell AND the Android app (dialog / mandatory gate) */}
          <AppUpdateManager />
          {/* Lock-screen notifications UI — Android-12-style card mirroring the
              native lock-screen alerts (heads-up while open, overlay on resume) */}
          <LockscreenNotificationGate />
          <PlatformProvider>
            <DatabaseProvider>
              <AuthProvider>
                <ErrorBoundary>
                  {children}
                </ErrorBoundary>
              </AuthProvider>
            </DatabaseProvider>
          </PlatformProvider>
        </ThemeProvider>
        </RootRecoveryBoundary>
      </body>
    </html>
  );
}
