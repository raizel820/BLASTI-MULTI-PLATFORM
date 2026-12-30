'use client';

/**
 * InvoicePreviewDialog — A4 invoice document preview + print/download actions.
 *
 * Renders the standalone invoice HTML (from buildInvoiceHtml) inside an
 * isolated iframe, so the preview is pixel-identical to the printed/PDF
 * output. Works in the browser, Electron desktop and Capacitor mobile shells:
 *  - Print: hidden iframe + window.print (OS dialog → printer or Save as PDF)
 *  - Download PDF (Electron): native main-process printToPDF + save dialog
 */

import { useEffect, useMemo, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Printer, Download, Link2, Loader2, Eye, Languages } from 'lucide-react';
import { toast } from 'sonner';
import { useLanguage } from '@/hooks/use-language';
import { Price } from '@/components/shared/price';
import { languageNames, type Language } from '@/i18n';
import {
  fetchInvoiceQr,
  fetchLogoDataUrl,
  type InvoiceRecord,
} from '@/lib/billing-client';
import { BLASTI_LOGO_DATA_URL } from '@/lib/branding-logo';
import {
  buildInvoiceHtml,
  printOrDownloadInvoice,
  type InvoiceDocumentAssets,
} from '@/lib/invoice-html';

interface InvoicePreviewDialogProps {
  invoice: InvoiceRecord | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function InvoicePreviewDialog({ invoice, open, onOpenChange }: InvoicePreviewDialogProps) {
  const { t, lang } = useLanguage();
  const [assets, setAssets] = useState<InvoiceDocumentAssets | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState<'print' | 'download' | null>(null);
  // 0.6.128 — DOCUMENT LANGUAGE SELECTOR (user request: "whenever a user,
  // admin, agency owner try to generate an invoice, there is a selector to
  // select generated file language"). Independent from the UI language;
  // resets to the UI language each time the dialog opens.
  const [docLang, setDocLang] = useState<Language>(lang);

  useEffect(() => {
    if (open) setDocLang(lang);
  }, [open, lang]);

  useEffect(() => {
    if (!open || !invoice) return;
    let alive = true;
    setLoading(true);
    Promise.all([
      fetchLogoDataUrl(),
      fetchInvoiceQr(invoice.id).catch(() => null),
    ])
      .then(([logo, qr]) => {
        if (!alive) return;
        setAssets({
          logoDataUrl: logo,
          qrDataUrl: qr?.dataUrl,
          verifyUrl: qr?.verifyUrl,
        });
      })
      .catch(() => {
        // Real bundled logo — never a relative path (does not resolve in
        // srcDoc/print contexts) and never a placeholder wordmark.
        if (alive) setAssets({ logoDataUrl: BLASTI_LOGO_DATA_URL });
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, invoice]);

  const srcDoc = useMemo(() => {
    if (!invoice || !assets) return '';
    return buildInvoiceHtml(invoice, { lang: docLang, assets });
  }, [invoice, assets, docLang]);

  const handlePrint = async () => {
    if (!invoice || !assets) return;
    setActionBusy('print');
    try {
      const result = await printOrDownloadInvoice(invoice, assets, docLang, 'print');
      if (!result.ok && result.message) toast.error(result.message);
    } catch {
      toast.error(t('billingPrint'));
    } finally {
      setActionBusy(null);
    }
  };

  const handleDownload = async () => {
    if (!invoice || !assets) return;
    setActionBusy('download');
    try {
      const result = await printOrDownloadInvoice(invoice, assets, docLang, 'download');
      if (result.ok) {
        if (result.message) toast.success(t('billingPdfSaved', { path: result.message }));
        else toast.success(t('billingDownloadPdf'));
      } else if (result.message === 'canceled') {
        toast.info(t('billingPdfCanceled'));
      } else if (result.message) {
        toast.error(result.message);
      }
    } finally {
      setActionBusy(null);
    }
  };

  const handleCopyLink = async () => {
    if (!assets?.verifyUrl) return;
    try {
      await navigator.clipboard.writeText(assets.verifyUrl);
      toast.success(t('billingVerifyUrlCopied'));
    } catch {
      // Clipboard API may be unavailable over plain HTTP LAN — fall back.
      toast.info(assets.verifyUrl);
    }
  };

  // 0.6.84 — fit-to-width preview: the A4 document (188mm ≈ 711px @96dpi)
  // renders 1:1 inside the iframe, which overflowed narrow preview windows
  // ("the preview window is not wide enough to contain the invoice"). The
  // document body is now zoomed so the FULL page width always fits the
  // available dialog width (scaled down on narrow windows, 1:1 when wide).
  const fitFrameToWidth = (el: HTMLIFrameElement | null) => {
    try {
      const doc = el?.contentDocument;
      if (!el || !doc || !doc.body) return;
      const target = 810; // page width + horizontal breathing room @96dpi
      const scale = Math.min(1, Math.max(0.4, (el.clientWidth - 8) / target));
      doc.body.style.zoom = String(scale);
    } catch { /* sandboxed doc unavailable — preview still renders unscaled */ }
  };

  if (!invoice) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[1200px] w-[96vw] max-h-[92vh] flex flex-col p-0 gap-0" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
        <DialogHeader className="px-4 sm:px-6 pt-4 sm:pt-6 pb-3 border-b">
          <DialogTitle className="flex items-center gap-2 text-base sm:text-lg">
            <Eye className="h-4 w-4 sm:h-5 sm:w-5 text-teal-600" aria-hidden="true" />
            {t('billingPreview')} — <span dir="ltr">{invoice.displayNumber}</span>
          </DialogTitle>
          <DialogDescription className="text-xs sm:text-sm flex items-center gap-2 flex-wrap">
            <span dir="auto">{invoice.recipientName}</span> ·{' '}
            <Price amount={invoice.amount} currency={invoice.currency} lang={lang} amountClassName="font-semibold tabular-nums" />
            {'integritySeal' in invoice && (invoice as { integritySeal?: string }).integritySeal ? (
              <span className="inline-flex items-center rounded-md border border-emerald-300/70 bg-emerald-50 px-1.5 py-0.5 font-mono text-[10px] text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300" dir="ltr">
                HMAC: {(invoice as { integritySeal?: string }).integritySeal}
              </span>
            ) : null}
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 min-h-0 bg-slate-100 dark:bg-slate-900 p-3 sm:p-4">
          {loading || !srcDoc ? (
            <div className="h-full min-h-[280px] flex items-center justify-center text-muted-foreground">
              <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
            </div>
          ) : (
            <iframe
              title={`${t('billingPreview')} ${invoice.displayNumber}`}
              srcDoc={srcDoc}
              onLoad={(e) => fitFrameToWidth(e.currentTarget)}
              className="w-full h-[calc(92vh-13rem)] min-h-[420px] bg-white border rounded-md shadow-sm"
              sandbox="allow-same-origin"
            />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 px-4 sm:px-6 py-3 border-t bg-background">
          {/* 0.6.128 — document language selector (preview + print + download
              all render in the chosen language; RTL follows automatically). */}
          <div className="flex items-center gap-2 me-auto">
            <Languages className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <Select value={docLang} onValueChange={(v) => setDocLang(v as Language)}>
              <SelectTrigger
                size="sm"
                className="h-9 min-h-[36px] w-[150px] rounded-lg text-xs"
                aria-label={t('billingDocumentLanguage')}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="text-muted-foreground hidden sm:inline">{t('billingDocumentLanguage')}:</span>
                  <SelectValue />
                </span>
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(languageNames) as Language[]).map((l) => (
                  <SelectItem key={l} value={l}>
                    {languageNames[l]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            onClick={handleDownload}
            disabled={loading || actionBusy !== null}
            size="sm"
            className="min-h-[44px] bg-teal-600 hover:bg-teal-700 text-white"
          >
            {actionBusy === 'download' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Download className="h-4 w-4" aria-hidden="true" />}
            {t('billingDownloadPdf')}
          </Button>
          <Button
            onClick={handlePrint}
            disabled={loading || actionBusy !== null}
            size="sm"
            variant="outline"
            className="min-h-[44px]"
          >
            {actionBusy === 'print' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Printer className="h-4 w-4" aria-hidden="true" />}
            {t('billingPrint')}
          </Button>
          {assets?.verifyUrl && (
            <Button onClick={handleCopyLink} disabled={loading} size="sm" variant="outline" className="min-h-[44px]">
              <Link2 className="h-4 w-4" aria-hidden="true" />
              {t('billingCopyVerifyLink')}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
