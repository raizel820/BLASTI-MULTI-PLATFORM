'use client';

import { useMemo } from 'react';
import { motion } from 'framer-motion';
import { Monitor, Smartphone, Globe, Download, ChevronRight, QrCode, FlaskConical } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { usePlatform } from '@/hooks/use-platform';
import { getPlatformIcon, getPlatformLabel } from '@/lib/platform';
import { useLanguage } from '@/hooks/use-language';
import { toast } from 'sonner';
import {
  AndroidLogo,
  AppleLogo,
  GooglePlayLogo,
  LinuxLogo,
  WindowsLogo,
} from '@/components/platform/brand-logos';
import {
  DESKTOP_PLATFORMS,
  MOBILE_PLATFORMS,
  formatVersionLabel,
  useDownloadEngineStatus,
  usePublicAppVersions,
} from '@/components/platform/use-public-app-versions';

// ─── OS Detection (mobile) ────────────────────────────────────────────────────

function detectUserOS(): 'macos' | 'windows' | 'linux' | 'android' | 'ios' | 'unknown' {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua)) return 'ios';
  if (/Android/.test(ua)) return 'android';
  if (/Mac OS X/.test(ua)) return 'macos';
  if (/Windows/.test(ua)) return 'windows';
  if (/Linux/.test(ua)) return 'linux';
  return 'unknown';
}

function getOSLabel(os: string, fallback: string): string {
  switch (os) {
    case 'macos': return 'macOS';
    case 'windows': return 'Windows';
    case 'linux': return 'Linux';
    case 'android': return 'Android';
    case 'ios': return 'iOS';
    default: return fallback;
  }
}

// ─── QR Code Placeholder ──────────────────────────────────────────────────────

function QRCodePlaceholder() {
  const { lang } = useLanguage();
  return (
    <div className="w-28 h-28 bg-white dark:bg-gray-900 rounded-xl border-2 border-dashed border-gray-300 dark:border-gray-600 flex flex-col items-center justify-center gap-1">
      <QrCode className="h-8 w-8 text-gray-400 dark:text-gray-500" />
      <span className="text-[8px] text-gray-400 dark:text-gray-500 text-center leading-tight px-1">
        {lang === 'ar' ? 'امسح الرمز' : lang === 'fr' ? 'Scannez pour' : 'Scan to'}
        <br />
        {lang === 'ar' ? 'للتحميل' : lang === 'fr' ? 'télécharger' : 'download'}
      </span>
    </div>
  );
}

// ─── Platform Card config ─────────────────────────────────────────────────────

interface PlatformCardConfig {
  id: string;
  nameEn: string;
  nameAr: string;
  nameFr: string;
  icon: typeof Globe;
  descriptionEn: string;
  descriptionAr: string;
  descriptionFr: string;
  color: string;
  bgColor: string;
  borderColor: string;
  badgeColor: string;
  actionEn: string;
  actionAr: string;
  actionFr: string;
  featuresEn: string[];
  featuresAr: string[];
  featuresFr: string[];
  highlight?: boolean;
}

const platformCards: PlatformCardConfig[] = [
  {
    id: 'web',
    nameEn: 'Web App',
    nameAr: 'تطبيق الويب',
    nameFr: 'Application Web',
    icon: Globe,
    descriptionEn: 'Access from any browser. No installation needed.',
    descriptionAr: 'الوصول من أي متصفح. لا حاجة للتثبيت.',
    descriptionFr: 'Accès depuis n’importe quel navigateur. Aucune installation requise.',
    color: 'from-emerald-500 to-teal-600',
    bgColor: 'bg-emerald-50 dark:bg-emerald-950/30',
    borderColor: 'border-emerald-200 dark:border-emerald-800',
    badgeColor: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400',
    actionEn: 'Open Web App',
    actionAr: 'افتح تطبيق الويب',
    actionFr: 'Ouvrir l’app Web',
    featuresEn: ['No installation', 'Works everywhere', 'Always up-to-date'],
    featuresAr: ['بدون تثبيت', 'يعمل في كل مكان', 'دائماً محدث'],
    featuresFr: ['Aucune installation', 'Fonctionne partout', 'Toujours à jour'],
  },
  {
    id: 'desktop',
    nameEn: 'Desktop App',
    nameAr: 'تطبيق الحاسوب',
    nameFr: 'Application de bureau',
    icon: Monitor,
    descriptionEn: 'Native desktop experience with system notifications and offline support.',
    descriptionAr: 'تجربة سطح مكتب أصلية مع إشعارات النظام ودعم عدم الاتصال.',
    descriptionFr: 'Expérience de bureau native avec notifications système et prise en charge hors ligne.',
    color: 'from-violet-500 to-purple-600',
    bgColor: 'bg-violet-50 dark:bg-violet-950/30',
    borderColor: 'border-violet-200 dark:border-violet-800',
    badgeColor: 'bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-400',
    actionEn: 'Download for Desktop',
    actionAr: 'حمّل للحاسوب',
    actionFr: 'Télécharger pour le bureau',
    featuresEn: ['System notifications', 'Keyboard shortcuts', 'Offline mode'],
    featuresAr: ['إشعارات النظام', 'اختصارات لوحة المفاتيح', 'وضع عدم الاتصال'],
    featuresFr: ['Notifications système', 'Raccourcis clavier', 'Mode hors ligne'],
  },
  {
    id: 'mobile',
    nameEn: 'Mobile App',
    nameAr: 'تطبيق الهاتف',
    nameFr: 'Application mobile',
    icon: Smartphone,
    descriptionEn: 'Take BLASTI with you. Push notifications & QR scanner.',
    descriptionAr: 'خذ بلاصتي معك. إشعارات فورية وماسح QR.',
    descriptionFr: 'Emportez BLASTI avec vous. Notifications push et scanner QR.',
    color: 'from-orange-500 to-red-600',
    bgColor: 'bg-orange-50 dark:bg-orange-950/30',
    borderColor: 'border-orange-200 dark:border-orange-800',
    badgeColor: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400',
    actionEn: 'Download for Mobile',
    actionAr: 'حمّل للهاتف',
    actionFr: 'Télécharger pour mobile',
    featuresEn: ['Push notifications', 'QR scanner', 'Background updates'],
    featuresAr: ['إشعارات فورية', 'ماسح QR', 'تحديثات في الخلفية'],
    featuresFr: ['Notifications push', 'Scanner QR', 'Mises à jour en arrière-plan'],
  },
];

// ─── Main Component ───────────────────────────────────────────────────────────

export function DownloadSection() {
  const { platform } = usePlatform();
  const { t, lang } = useLanguage();
  const userOS = useMemo(() => detectUserOS(), []);

  // ── REAL installers published by the admin (Public Apps Settings) ──
  const { versions, getVersion, hasAny, download } = usePublicAppVersions();
  // DOWNLOAD ENGINE (0.7.20) — honest status hint: when the cloud is
  // governing bandwidth across several active downloads, say so here.
  const engineStatus = useDownloadEngineStatus();

  // Desktop: prefer the visitor's OS, fall back to whatever IS published.
  const desktopVersions = useMemo(
    () => DESKTOP_PLATFORMS.map((p) => ({ key: p, v: getVersion(p) })),
    [getVersion],
  );
  const primaryDesktop = useMemo(() => {
    const userKey = userOS === 'macos' ? 'mac' : userOS === 'windows' ? 'windows' : userOS === 'linux' ? 'linux' : '';
    const direct = userKey ? getVersion(userKey) : null;
    if (direct) return { key: userKey as string, v: direct };
    // No installer for the visitor's OS — promote the first that exists
    // (windows first, then mac, linux, then the generic electron build).
    for (const p of ['windows', 'mac', 'linux', 'electron'] as const) {
      const v = getVersion(p);
      if (v) return { key: p as string, v };
    }
    return null;
  }, [userOS, getVersion]);

  const mobileRelease = getVersion('android');
  const mobileDebug = getVersion('android-debug');
  const mobileIos = getVersion('ios');

  // Availability is DATA-DRIVEN — a card is only "available" when at least
  // one real installer is published for its group.
  const desktopAvailable = hasAny([...DESKTOP_PLATFORMS, 'electron']);
  const mobileAvailable = hasAny(MOBILE_PLATFORMS);
  const availabilityById: Record<string, boolean> = {
    web: true,
    desktop: desktopAvailable,
    mobile: mobileAvailable,
  };

  const handleWebApp = () => {
    // Already on the web app — just scroll to top
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleDesktopDownload = (platformKey?: string) => {
    const target =
      (platformKey ? getVersion(platformKey) : null) ??
      (primaryDesktop?.key ? getVersion(primaryDesktop.key) : null);
    if (target && download(target.platform)) return;
    toast.info(lang === 'ar' ? 'سيكون التحميل متاحاً قريباً!' : lang === 'fr' ? 'Le téléchargement sera bientôt disponible !' : 'Download coming soon!');
  };

  const handleMobileDownload = (channel: 'android' | 'android-debug' | 'ios') => {
    if (download(channel)) return;
    toast.info(
      lang === 'ar'
        ? (channel === 'ios' ? 'قريباً على App Store!' : 'سيكون التحميل متاحاً قريباً!')
        : lang === 'fr'
          ? (channel === 'ios' ? 'Bientôt sur l’App Store !' : 'Le téléchargement sera bientôt disponible !')
          : (channel === 'ios' ? 'Coming soon to the App Store!' : 'Download coming soon!')
    );
  };

  // Determine which card to highlight based on current platform
  const highlightedId = useMemo(() => {
    if (platform.isElectron) return 'desktop';
    if (platform.isMobile) return 'mobile';
    return 'web';
  }, [platform]);

  // Current-OS label on the desktop primary button
  const desktopDownloadLabel = useMemo(() => {
    const key = primaryDesktop?.key ?? '';
    const osName =
      key === 'mac' ? 'Mac' : key === 'windows' ? 'Windows' : key === 'linux' ? 'Linux' : '';
    if (osName) return lang === 'ar' ? `حمّل لنظام ${osName}` : lang === 'fr' ? `Télécharger pour ${osName}` : `Download for ${osName}`;
    return lang === 'ar' ? 'حمّل للحاسوب' : lang === 'fr' ? 'Télécharger pour le bureau' : 'Download for Desktop';
  }, [primaryDesktop, lang]);

  return (
    <section className="py-20 px-4 bg-gradient-to-b from-gray-50 to-white dark:from-gray-900 dark:to-gray-950">
      <div className="max-w-6xl mx-auto">
        {/* Section Header */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.5 }}
          className="text-center mb-12"
        >
          <Badge variant="outline" className="mb-4 text-emerald-600 border-emerald-300 dark:border-emerald-700">
            {lang === 'ar' ? 'متعدد المنصات' : lang === 'fr' ? 'Multiplateforme' : 'Multi-Platform'}
          </Badge>
          <h2 className="text-3xl md:text-4xl font-bold text-foreground mb-4">
            {lang === 'ar' ? 'BLASTI على كل الأجهزة' : lang === 'fr' ? 'BLASTI sur tous vos appareils' : 'BLASTI on Every Device'}
          </h2>
          <p className="text-lg text-muted-foreground max-w-2xl mx-auto">
            {lang === 'ar'
              ? 'استخدم بلاصتي على الويب أو الحاسوب أو الهاتف — نفس الحساب، نفس البيانات'
              : lang === 'fr'
                ? 'Utilisez BLASTI sur le web, le bureau ou le mobile — même compte, mêmes données'
                : 'Use BLASTI on the web, desktop, or mobile — same account, same data'}
          </p>

          {/* DOWNLOAD ENGINE (0.7.20) — bandwidth-share status hint */}
          {engineStatus?.serverPressure && (
            <p className="mt-3 text-sm text-amber-600 dark:text-amber-400 max-w-2xl mx-auto">
              {t('downloadEngineBusyTitle')} —{' '}
              {t('downloadEngineBusyDesc', { n: String(engineStatus.activeSessions), br: '' })}
            </p>
          )}

          {/* Current platform indicator */}
          <motion.div
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ delay: 0.3, duration: 0.4 }}
            className="mt-6 inline-flex items-center gap-2 px-4 py-2 rounded-full bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800"
          >
            <span className="text-sm">{getPlatformIcon(platform.platform)}</span>
            <span className="text-sm font-medium text-emerald-700 dark:text-emerald-400">
              {lang === 'ar' ? 'منصتك الحالية:' : lang === 'fr' ? 'Votre plateforme actuelle :' : 'Your platform:'} {getPlatformLabel(platform.platform)}
            </span>
            {platform.isElectron && (
              <Badge variant="secondary" className="text-[9px] bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-400">
                {getOSLabel(platform.os, t('platformDesktop'))}
              </Badge>
            )}
          </motion.div>
        </motion.div>

        {/* Platform Cards */}
        <div className="grid md:grid-cols-3 gap-6">
          {platformCards.map((card, index) => {
            const Icon = card.icon;
            const isHighlighted = card.id === highlightedId;
            const isAvailable = availabilityById[card.id] ?? false;
            return (
              <motion.div
                key={card.id}
                initial={{ opacity: 0, y: 30 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ duration: 0.5, delay: index * 0.15 }}
              >
                <Card className={`relative overflow-hidden border-2 ${card.borderColor} ${card.bgColor} hover:shadow-xl transition-all duration-300 group h-full ${isHighlighted ? 'ring-2 ring-emerald-400 dark:ring-emerald-600 ring-offset-2 ring-offset-white dark:ring-offset-gray-950' : ''}`}>
                  {/* Highlight badge */}
                  {isHighlighted && (
                    <div className="absolute top-3 end-3 z-10">
                      <Badge className="bg-emerald-500 text-white text-[9px] font-bold shadow-md">
                        {lang === 'ar' ? 'منصتك' : lang === 'fr' ? 'Votre plateforme' : 'Your Platform'}
                      </Badge>
                    </div>
                  )}

                  {/* Gradient top accent */}
                  <div className={`absolute top-0 inset-x-0 h-1 bg-gradient-to-r ${card.color}`} />

                  <CardContent className="pt-8 pb-6 px-6 flex flex-col h-full">
                    {/* Icon */}
                    <div className={`w-14 h-14 rounded-2xl bg-gradient-to-br ${card.color} flex items-center justify-center mb-4 shadow-lg group-hover:scale-110 transition-transform duration-300`}>
                      <Icon className="h-7 w-7 text-white" />
                    </div>

                    {/* Title & Badge */}
                    <div className="flex items-center gap-2 mb-2">
                      <h3 className="text-xl font-bold text-foreground">
                        {lang === 'ar' ? card.nameAr : lang === 'fr' ? card.nameFr : card.nameEn}
                      </h3>
                      <Badge variant="secondary" className={`text-[10px] ${isAvailable ? card.badgeColor : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'}`}>
                        {isAvailable
                          ? (lang === 'ar' ? 'متاح' : lang === 'fr' ? 'Disponible' : 'Available')
                          : (lang === 'ar' ? 'قريباً' : lang === 'fr' ? 'Bientôt' : 'Coming Soon')}
                      </Badge>
                    </div>

                    <p className="text-sm text-muted-foreground mb-4">
                      {lang === 'ar' ? card.descriptionAr : lang === 'fr' ? card.descriptionFr : card.descriptionEn}
                    </p>

                    {/* Features */}
                    <ul className="space-y-2 mb-6 flex-1">
                      {(lang === 'ar' ? card.featuresAr : lang === 'fr' ? card.featuresFr : card.featuresEn).map((feature, i) => (
                        <li key={i} className="flex items-center gap-2 text-sm text-foreground/80">
                          <ChevronRight className="h-3.5 w-3.5 text-emerald-500 flex-shrink-0" />
                          {feature}
                        </li>
                      ))}
                    </ul>

                    {/* Web App CTA */}
                    {card.id === 'web' && (
                      <Button
                        className={`w-full bg-gradient-to-r ${card.color} hover:opacity-90 text-white shadow-md`}
                        size="lg"
                        onClick={handleWebApp}
                      >
                        <Globe className="h-4 w-4 me-2" />
                        {lang === 'ar' ? card.actionAr : lang === 'fr' ? card.actionFr : card.actionEn}
                      </Button>
                    )}

                    {/* Desktop CTA — real installers per OS (data-driven) */}
                    {card.id === 'desktop' && (
                      <div className="space-y-2">
                        <Button
                          className={`w-full bg-gradient-to-r ${card.color} hover:opacity-90 text-white shadow-md`}
                          size="lg"
                          disabled={!primaryDesktop}
                          onClick={() => handleDesktopDownload()}
                        >
                          <Download className="h-4 w-4 me-2" />
                          {desktopDownloadLabel}
                        </Button>
                        {primaryDesktop && (
                          <p className="text-center text-[11px] text-muted-foreground font-mono">
                            {formatVersionLabel(primaryDesktop.v)}
                          </p>
                        )}
                        <div className="flex gap-2">
                          {desktopVersions.map(({ key, v }) => (
                            <Button
                              key={key}
                              variant="outline"
                              size="sm"
                              className="flex-1 text-xs gap-1.5"
                              disabled={!v}
                              title={v ? formatVersionLabel(v) : t('comingSoon')}
                              onClick={() => handleDesktopDownload(key)}
                            >
                              {key === 'mac' && <AppleLogo className="h-3.5 w-3.5" />}
                              {key === 'windows' && <WindowsLogo className="h-3.5 w-3.5" />}
                              {key === 'linux' && <LinuxLogo className="h-3.5 w-3.5" />}
                              {key === 'mac' ? 'Mac' : key === 'windows' ? 'Windows' : 'Linux'}
                            </Button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Mobile CTA — release / debug APK + App Store (real logos) */}
                    {card.id === 'mobile' && (
                      <div className="space-y-3">
                        {/* Google Play — RELEASE APK */}
                        <Button
                          className={`w-full bg-gradient-to-r ${card.color} hover:opacity-90 text-white shadow-md`}
                          size="lg"
                          disabled={!mobileRelease}
                          onClick={() => handleMobileDownload('android')}
                        >
                          <GooglePlayLogo className="h-5 w-5 me-2" />
                          {lang === 'ar' ? 'حمّل نسخة Android (رسمي)' : lang === 'fr' ? 'Disponible sur Android (version officielle)' : 'Get it on Android (Release)'}
                        </Button>
                        {/* Debug APK channel — the CI-built debug package */}
                        <Button
                          variant="outline"
                          className="w-full border-2 border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/30"
                          size="sm"
                          disabled={!mobileDebug}
                          onClick={() => handleMobileDownload('android-debug')}
                        >
                          <AndroidLogo className="h-4 w-4 me-2" />
                          <FlaskConical className="h-3.5 w-3.5 me-1" />
                          {lang === 'ar' ? 'تحميل نسخة Debug' : lang === 'fr' ? 'Télécharger la version Debug' : 'Download Debug APK'}
                        </Button>
                        {/* App Store — iOS */}
                        <Button
                          variant="outline"
                          className="w-full"
                          size="sm"
                          disabled={!mobileIos}
                          onClick={() => handleMobileDownload('ios')}
                        >
                          <AppleLogo className="h-4 w-4 me-2" />
                          {lang === 'ar' ? 'حمّل من App Store' : lang === 'fr' ? 'Télécharger sur l’App Store' : 'Download on the App Store'}
                          {!mobileIos && <span className="text-[10px] text-muted-foreground ms-1">· {t('comingSoon')}</span>}
                        </Button>
                        {(mobileRelease || mobileDebug || mobileIos) && (
                          <p className="text-center text-[11px] text-muted-foreground font-mono">
                            {[
                              mobileRelease && `release ${formatVersionLabel(mobileRelease)}`,
                              mobileDebug && `debug ${formatVersionLabel(mobileDebug)}`,
                            ].filter(Boolean).join('  ·  ')}
                          </p>
                        )}
                        {/* QR code for mobile download */}
                        <div className="flex justify-center pt-2">
                          <QRCodePlaceholder />
                        </div>
                      </div>
                    )}
                  </CardContent>
                </Card>
              </motion.div>
            );
          })}
        </div>

        {/* API Info Banner */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.5, delay: 0.5 }}
          className="mt-10"
        >
          <Card className="border-2 border-dashed border-gray-300 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-900/50">
            <CardContent className="py-6 px-6">
              <div className="flex flex-col md:flex-row items-center gap-4 text-center md:text-start">
                <div className="w-12 h-12 rounded-xl bg-gray-200 dark:bg-gray-800 flex items-center justify-center flex-shrink-0">
                  <span className="text-xl">🔗</span>
                </div>
                <div className="flex-1">
                  <h4 className="font-semibold text-foreground mb-1">
                    {lang === 'ar' ? 'واجهة برمجة موحدة' : lang === 'fr' ? 'API unifiée' : 'Unified API Backend'}
                  </h4>
                  <p className="text-sm text-muted-foreground">
                    {lang === 'ar'
                      ? 'جميع المنصات تتشارك نفس واجهة البرمجة. تطبيقات الويب والحاسوب والهاتف تتصل بنفس الخادم — كود واحد، كل المنصات.'
                      : lang === 'fr'
                        ? 'Toutes les plateformes partagent la même API. Les applications web, de bureau (Electron) et mobile (Capacitor) se connectent au même serveur — un seul code, toutes les plateformes.'
                        : 'All platforms share the same API. The web, desktop (Electron), and mobile (Capacitor) apps all connect to the same backend — one codebase, every platform.'}
                  </p>
                </div>
                <div className="flex items-center gap-3 text-xs text-muted-foreground">
                  <Badge variant="outline" className="gap-1">🌐 Web</Badge>
                  <Badge variant="outline" className="gap-1">🖥️ Electron</Badge>
                  <Badge variant="outline" className="gap-1">📱 Capacitor</Badge>
                </div>
              </div>
            </CardContent>
          </Card>
        </motion.div>
      </div>
    </section>
  );
}
