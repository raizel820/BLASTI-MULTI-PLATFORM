/**
 * qr — SHARED QR GENERATION TOOLKIT (0.6.142).
 *
 * Before this module every surface rolled its own QR: five components
 * (agency-profile, agency-branches, agency-dashboard, agency-fullscreen,
 * devices/manager-dialogs) each called the `qrcode` package directly with
 * THREE different payload styles, two render paths (PNG data URL vs SVG
 * string) and inconsistent download/share/print behaviour — and the profile
 * surfaces encoded `window.location.origin`, which inside the desktop shell
 * is `http://127.0.0.1:3080`: a LOOPBACK no customer's phone can ever open.
 * Printed agency/branch QRs from the desktop app were silently dead.
 *
 * This module is now the single source of truth for the CUSTOMER DEEP-LINK
 * codes (?code=<agencyCode> opens the agency, ?branch=<subCode> opens the
 * branch profile):
 *
 *   payload  → buildAgencyQrUrl / buildBranchQrUrl
 *   raster   → renderQrPng (data URL, <img> previews)
 *   vector   → renderQrSvgString (print-perfect SVG, download)
 *   output   → downloadQrPng / downloadQrSvg / printQrCard / shareOrCopy
 *
 * The base-URL ladder (sync, no network) mirrors claim-base.ts's insight:
 *   1. NEXT_PUBLIC_APP_URL build-time bake (production builds),
 *   2. the current origin when it is NOT loopback (already public/LAN),
 *   3. the production domain last — a loopback origin (desktop shell,
 *      Capacitor https://localhost) can never be scanned by a phone.
 */

import QRCode from 'qrcode';

const LOOPBACK_ORIGIN_RE = /\/\/(127\.0\.0\.1|localhost|\[::1\])(:|$)/;
const PROD_FALLBACK = 'https://blastidz.online';

/** QR brand colors (emerald — matches the BLASTI palette). */
export const QR_COLORS = {
  agencyDark: '#065f46',
  branchDark: '#047857',
  light: '#ffffff',
} as const;

export interface QrStyleOptions {
  /** foreground (modules) color — defaults to the brand emerald family */
  dark?: string;
  light?: string;
  /** pixel size for PNG (SVG is viewBox-scaled, size-independent) */
  width?: number;
  /** quiet-zone modules (2 = the scannable default) */
  margin?: number;
  errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H';
}

/** Resolve the PUBLIC base for scanned deep links (see module doc). */
export function resolveQrBase(): string {
  const baked = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/+$/, '');
  if (baked) return baked;
  if (typeof window !== 'undefined') {
    const origin = window.location.origin;
    if (origin && !LOOPBACK_ORIGIN_RE.test(origin)) return origin;
  }
  return PROD_FALLBACK;
}

/** Deep link that opens the AGENCY (customer app, ?code= route). */
export function buildAgencyQrUrl(agencyCode: string, base?: string): string {
  const origin = (base ?? resolveQrBase()).replace(/\/+$/, '');
  return `${origin}/?code=${encodeURIComponent(agencyCode)}`;
}

/** Deep link that opens ONE BRANCH profile (customer app, ?branch= route). */
export function buildBranchQrUrl(branchSubCode: string, base?: string): string {
  const origin = (base ?? resolveQrBase()).replace(/\/+$/, '');
  return `${origin}/?branch=${encodeURIComponent(branchSubCode)}`;
}

/** Render a payload to a PNG data URL (offline-safe — no server round-trip). */
export async function renderQrPng(
  payload: string,
  opts: QrStyleOptions = {},
): Promise<string> {
  return QRCode.toDataURL(payload, {
    margin: opts.margin ?? 2,
    width: opts.width ?? 256,
    errorCorrectionLevel: opts.errorCorrectionLevel ?? 'M',
    color: { dark: opts.dark ?? QR_COLORS.branchDark, light: opts.light ?? QR_COLORS.light },
  });
}

/** Render a payload to a standalone SVG string (print-perfect, scalable). */
export async function renderQrSvgString(
  payload: string,
  opts: QrStyleOptions = {},
): Promise<string> {
  return QRCode.toString(payload, {
    type: 'svg',
    margin: opts.margin ?? 2,
    width: opts.width ?? 256,
    errorCorrectionLevel: opts.errorCorrectionLevel ?? 'M',
    color: { dark: opts.dark ?? QR_COLORS.branchDark, light: opts.light ?? QR_COLORS.light },
  });
}

/* ─── Output helpers (download / copy / share / print) ─────────────────── */

/** Clipboard write with the document.execCommand fallback (webviews). */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

function triggerDownload(href: string, filename: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Generate + download a PNG QR file. */
export async function downloadQrPng(payload: string, filename: string, opts: QrStyleOptions = {}) {
  const dataUrl = await renderQrPng(payload, { ...opts, width: opts.width ?? 640 });
  triggerDownload(dataUrl, filename);
}

/** Generate + download an SVG QR file (vector — scales for banners). */
export async function downloadQrSvg(payload: string, filename: string, opts: QrStyleOptions = {}) {
  const svg = await renderQrSvgString(payload, opts);
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    triggerDownload(url, filename);
  } finally {
    // give the download a tick to consume the blob URL before revoking
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
}

/**
 * Native share sheet when available (mobile), clipboard fallback otherwise.
 * Returns 'shared' | 'copied' | 'failed'.
 */
export async function shareOrCopy(url: string, title: string): Promise<'shared' | 'copied' | 'failed'> {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      await navigator.share({ title, url });
      return 'shared';
    }
  } catch (err) {
    // AbortError = user dismissed the sheet — treat as cancelled, not failed
    if ((err as DOMException)?.name === 'AbortError') return 'shared';
  }
  const copied = await copyTextToClipboard(url);
  return copied ? 'copied' : 'failed';
}

/** Wrap a QR payload in a branded print card (opens the print dialog). */
export function printQrCard(opts: {
  payload: string;
  title: string;
  subtitle?: string;
  code?: string;
  footer?: string;
  dark?: string;
}): boolean {
  const { payload, title, subtitle, code, footer } = opts;
  const dark = opts.dark && /^#[0-9a-fA-F]{3,8}$/.test(opts.dark) ? opts.dark : QR_COLORS.branchDark;
  const win = window.open('', '_blank', 'width=560,height=760');
  if (!win) return false;
  win.document.write(
    `<!DOCTYPE html><html><head><meta charset="utf-8"/><title>BLASTI QR</title>` +
    `<style>
      *{box-sizing:border-box;margin:0;padding:0}
      body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
           display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f8fafc}
      .card{background:#fff;border:2px solid ${dark};border-radius:24px;padding:40px 32px;
            text-align:center;max-width:420px;width:100%}
      .brand{font-weight:800;letter-spacing:.18em;color:${dark};font-size:13px;margin-bottom:18px}
      .title{font-size:22px;font-weight:800;color:#0f172a;margin-bottom:6px;word-break:break-word}
      .subtitle{font-size:13px;color:#64748b;margin-bottom:20px;word-break:break-word}
      .qr{display:flex;justify-content:center;margin-bottom:18px}
      .code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:18px;font-weight:700;
            color:${dark};background:#ecfdf5;border:1px dashed ${dark};border-radius:10px;
            padding:8px 16px;display:inline-block;margin-bottom:16px;letter-spacing:.06em}
      .hint{font-size:12px;color:#475569;line-height:1.6;margin-bottom:6px}
      .footer{font-size:10px;color:#94a3b8;margin-top:14px}
      @media print{body{background:#fff}}
    </style></head><body><div class="card">` +
    `<div class="brand">BLASTI · بلاصتي</div>` +
    `<div class="title"></div>` +
    (subtitle ? `<div class="subtitle"></div>` : '') +
    `<div class="qr"><img id="qr" width="280" height="280" alt="QR code"/></div>` +
    (code ? `<div class="code"></div>` : '') +
    `<div class="hint"></div>` +
    (footer ? `<div class="footer"></div>` : '') +
    `</div></body></html>`,
  );
  win.document.close();
  // Fill the text nodes explicitly (textContent = safe by construction) and
  // render the QR with the parent window's bundled qrcode package — no
  // scripts inside the print doc.
  try {
    win.document.title = `${title} — BLASTI QR`;
    const t = win.document.querySelector('.title');
    if (t) t.textContent = title;
    const s = win.document.querySelector('.subtitle');
    if (s) s.textContent = subtitle || '';
    const c = win.document.querySelector('.code');
    if (c) c.textContent = code || '';
    const h = win.document.querySelector('.hint');
    if (h) h.textContent = 'Scan with your phone camera to open this profile in BLASTI';
    const f = win.document.querySelector('.footer');
    if (f) f.textContent = footer || '';
  } catch { /* print doc may have been closed */ }
  renderQrSvgString(payload, { dark, width: 280 })
    .then((svg) => {
      const img = win.document.getElementById('qr') as HTMLImageElement | null;
      if (img) img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      setTimeout(() => { try { win.focus(); win.print(); } catch { /* user closed */ } }, 350);
    })
    .catch(() => { try { win.close(); } catch { /* ignore */ } });
  return true;
}
