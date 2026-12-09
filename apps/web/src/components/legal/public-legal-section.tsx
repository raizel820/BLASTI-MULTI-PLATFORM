'use client'
/**
 * PublicLegalSection (0.6.161, reworked) — the PUBLIC legal teaser of the
 * home page.
 *
 * A "Privacy Policy & User Agreements" section rendered above the landing
 * footer, fed by the unauthenticated GET /api/legal-documents endpoint —
 * the exact active documents recorded in the admin Legal & Agreements
 * console (same versions the proof-of-consent ledger references).
 *
 * Two cards: the Privacy Policy and the User Agreements (Customer /
 * Agency Owner / Staff). Every entry NAVIGATES to the dedicated public
 * legal pages (#/legal/privacy, #/legal/terms) — the full-screen readers
 * with their own deep links (see public-legal-page.tsx) — instead of the
 * old in-section dialog.
 *
 * Failure-tolerant by design: the landing page must NEVER break because
 * the API is unreachable — the section degrades to a quiet retry row.
 */
import { useCallback, useEffect, useState } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import type { PublicLegalKind } from '@/store/use-app-store';
import {
  fetchPublicLegalDocs,
  formatLegalDate,
  AGREEMENT_DOC_TYPES,
  DOC_TYPE_LABEL_KEY,
  type PublicLegalDocument,
} from './public-legal-data';
import { motion } from 'framer-motion';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { AlertCircle, FileText, RefreshCw, Scale, Shield } from 'lucide-react';

export function PublicLegalSection() {
  const { t, lang } = useLanguage();
  const setView = useAppStore((s) => s.setView);

  const [docs, setDocs] = useState<PublicLegalDocument[]>([]);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');

  const loadDocs = useCallback(async () => {
    setLoadState('loading');
    try {
      const list = await fetchPublicLegalDocs(lang);
      setDocs(list);
      setLoadState('ready');
    } catch {
      // Not cached — the section shows a quiet retry row instead.
      setLoadState('error');
    }
  }, [lang]);

  // Load on mount and whenever the language changes (locale switch → refetch).
  useEffect(() => {
    loadDocs();
  }, [loadDocs]);

  // Open the dedicated public legal page: hash FIRST so the kind survives
  // setView's updateHashForView tail guard, then the view switch — same
  // pattern as the category landings.
  const openLegalPage = useCallback((kind: PublicLegalKind) => {
    window.location.hash = `#/legal/${kind}`;
    setView('public-legal');
  }, [setView]);

  const privacyDoc = docs.find((d) => d.docType === 'PRIVACY_POLICY') ?? null;
  const agreementDocs = AGREEMENT_DOC_TYPES
    .map((type) => docs.find((d) => d.docType === type))
    .filter((d): d is PublicLegalDocument => Boolean(d));

  const docLabel = (doc: PublicLegalDocument): string => {
    if (doc.title) return doc.title;
    const key = DOC_TYPE_LABEL_KEY[doc.docType];
    return key ? t(key) : doc.docType;
  };

  return (
    <section id="legal" className="w-full px-4 py-16 md:py-20 relative z-10" aria-label={t('publicLegalSectionLabel')}>
      <div className="max-w-5xl mx-auto">
        {/* ─── Heading ─────────────────────────────── */}
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, amount: 0.3 }}
          transition={{ duration: 0.5 }}
          className="text-center mb-10"
        >
          <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-sm font-medium mb-4 border border-emerald-200/50 dark:border-emerald-800/50">
            <Scale className="h-4 w-4" />
            {t('publicLegalSectionLabel')}
          </div>
          <h2 className="text-2xl md:text-4xl font-black tracking-tight mb-3">
            <span className="bg-gradient-to-r from-emerald-700 to-teal-600 dark:from-emerald-400 dark:to-teal-300 bg-clip-text text-transparent">
              {t('publicLegalTitle')}
            </span>
          </h2>
          <p className="text-sm md:text-base text-muted-foreground max-w-2xl mx-auto">
            {t('publicLegalSubtitle')}
          </p>
        </motion.div>

        {/* ─── Cards ───────────────────────────────── */}
        {loadState === 'error' ? (
          <Card className="border-dashed">
            <CardContent className="py-8 flex flex-col items-center gap-3 text-center">
              <AlertCircle className="h-6 w-6 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">{t('publicLegalLoadError')}</p>
              <Button variant="outline" size="sm" onClick={loadDocs} className="gap-2">
                <RefreshCw className="h-4 w-4" />
                {t('legalConsentRetry')}
              </Button>
            </CardContent>
          </Card>
        ) : loadState === 'loading' ? (
          <div className="grid md:grid-cols-2 gap-6" aria-hidden="true">
            {[0, 1].map((i) => (
              <Card key={i} className="animate-pulse">
                <CardContent className="p-6 space-y-3">
                  <div className="h-10 w-10 rounded-xl bg-emerald-100 dark:bg-emerald-900/40" />
                  <div className="h-5 w-2/3 rounded bg-muted" />
                  <div className="h-4 w-full rounded bg-muted" />
                  <div className="h-4 w-4/5 rounded bg-muted" />
                </CardContent>
              </Card>
            ))}
          </div>
        ) : !privacyDoc && !agreementDocs.length ? (
          <Card className="border-dashed">
            <CardContent className="py-8 text-center">
              <p className="text-sm text-muted-foreground">{t('publicLegalNoDocs')}</p>
            </CardContent>
          </Card>
        ) : (
          <div className="grid md:grid-cols-2 gap-6">
            {/* ── Privacy Policy card ── */}
            {privacyDoc && (
              <motion.div
                initial={{ opacity: 0, y: 24 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, amount: 0.3 }}
                transition={{ duration: 0.5, delay: 0.05 }}
              >
                <Card className="h-full border-emerald-200/60 dark:border-emerald-900/50 hover:shadow-lg hover:shadow-emerald-500/10 hover:-translate-y-0.5 transition-all duration-200">
                  <CardContent className="p-6 flex flex-col h-full">
                    <div className="flex items-start gap-4 mb-4">
                      <div className="h-12 w-12 shrink-0 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-lg shadow-emerald-500/25">
                        <Shield className="h-6 w-6 text-white" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <h3 className="font-bold text-lg leading-tight mb-1">{docLabel(privacyDoc)}</h3>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="secondary" className="text-[10px] font-medium">
                            {t('legalConsentVersion')} {privacyDoc.version}
                          </Badge>
                          {privacyDoc.effectiveDate && (
                            <span className="text-xs text-muted-foreground">
                              {t('legalConsentEffective')} {formatLegalDate(privacyDoc.effectiveDate, lang)}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    <p className="text-sm text-muted-foreground leading-relaxed mb-4 flex-1">
                      {t('publicLegalPrivacyDesc')}
                    </p>
                    <Button
                      onClick={() => openLegalPage('privacy')}
                      className="w-full gap-2 bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-600 hover:to-teal-700 text-white border-0"
                    >
                      <FileText className="h-4 w-4" />
                      {t('publicLegalRead')}
                    </Button>
                  </CardContent>
                </Card>
              </motion.div>
            )}

            {/* ── User Agreements card ── */}
            {agreementDocs.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: 24 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, amount: 0.3 }}
                transition={{ duration: 0.5, delay: 0.1 }}
              >
                <Card className="h-full border-emerald-200/60 dark:border-emerald-900/50 hover:shadow-lg hover:shadow-emerald-500/10 hover:-translate-y-0.5 transition-all duration-200">
                  <CardContent className="p-6 flex flex-col h-full">
                    <div className="flex items-start gap-4 mb-4">
                      <div className="h-12 w-12 shrink-0 rounded-2xl bg-gradient-to-br from-teal-500 to-emerald-600 flex items-center justify-center shadow-lg shadow-teal-500/25">
                        <FileText className="h-6 w-6 text-white" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <h3 className="font-bold text-lg leading-tight mb-1">{t('legalUserAgreement')}</h3>
                        <p className="text-xs text-muted-foreground">{t('publicLegalAgreementsDesc')}</p>
                      </div>
                    </div>
                    <div className="space-y-2 flex-1 mb-4">
                      {agreementDocs.map((doc) => (
                        <button
                          key={doc.docType}
                          onClick={() => openLegalPage('terms')}
                          className="w-full flex items-center justify-between gap-3 rounded-xl border border-emerald-100 dark:border-emerald-900/40 bg-emerald-50/60 dark:bg-emerald-950/30 px-4 py-3 text-start hover:bg-emerald-100/70 dark:hover:bg-emerald-900/40 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-medium truncate">{docLabel(doc)}</span>
                            <span className="block text-xs text-muted-foreground mt-0.5">
                              {t('legalConsentVersion')} {doc.version}
                              {doc.effectiveDate ? ` · ${t('legalConsentEffective')} ${formatLegalDate(doc.effectiveDate, lang)}` : ''}
                            </span>
                          </span>
                          <FileText className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        </button>
                      ))}
                    </div>
                  </CardContent>
                </Card>
              </motion.div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
