import type { TranslationKeys } from './ar';

/**
 * 0.6.143 — HEADER/BANNER FIXES + i18n AUDIT SWEEP strings.
 *
 * Context: the connection-status banner, platform frame controls, log
 * sections, backup/payment failure toasts and several dialogs shipped
 * hardcoded English literals (i18n audit) — this module gives them their
 * trilingual keys. Same standalone-additions pattern as
 * 06128/06129/06133/06134/06136/06137/06142 (see i18n/index.ts): Arabic
 * carries the source strings, French and English carry their translations,
 * merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06143 = {
  // ─── Admin → Enterprise custom plan: benefits-engine section heading ──
  adminSubBenefits: 'مزايا المحرك (معايير الاشتراك الجديدة)|Avantages du moteur (nouveaux standards)|Benefits engine (new standards)',
  // ─── Connection status banner (shared/connection-status.tsx) ──
  localModeBanner: 'العمل في الوضع المحلي — مزامنة السحابة متوقفة|Mode local — synchro cloud en pause|Running in local mode — cloud sync paused',
  diagnose: 'تشخيص|Diagnostiquer|Diagnose',
  syncPendingItems: '· مزامنة {n} عنصر معلق…|· Synchronisation de {n} élément(s) en attente…|· Syncing {n} pending item(s)...',
  // ─── Platform frame + header a11y labels ──
  menu: 'القائمة|Menu|Menu',
  minimize: 'تصغير|Réduire|Minimize',
  maximize: 'تكبير|Agrandir|Maximize',
  customerNavigation: 'تنقل العميل|Navigation client|Customer navigation',
  adminPanel: 'لوحة الإدارة|Panneau d\u2019administration|Admin Panel',
  // ─── Dialogs / receipts ──
  receiptDialogTitle: 'عرض إثبات الدفع|Voir le justificatif de paiement|Payment proof receipt',
  receiptLoading: 'جارٍ تحميل الإيصال…|Chargement du reçu…|Loading receipt...',
  receiptLoadFailed: 'تعذّر تحميل معاينة الإيصال|Impossible de charger l\u2019aperçu du reçu|Could not load receipt preview',
  receiptPreview: 'معاينة الإيصال|Aperçu du reçu|Receipt preview',
  receiptPdf: 'إيصال PDF|Reçu PDF|Receipt PDF',
  reservationDetailsTitle: 'تفاصيل الحجز|Détails de la réservation|Reservation Details',
  reservationDetailsDesc: 'التفاصيل الكاملة للحجز المحدد|Détails complets de la réservation sélectionnée|Full details for the selected reservation',
  lastN: 'آخر {n}|{n} dernières|Last {n}',
  // ─── Settings / backups / payments failure toasts ──
  settingsDeleteConfirm: 'هل أنت متأكد من حذف الإعداد "{k}"؟ لا يمكن التراجع عن هذا الإجراء.|Voulez-vous vraiment supprimer le réglage "{k}" ? Cette action est irréversible.|Are you sure you want to delete setting "{k}"? This action cannot be undone.',
  saveFailed: 'فشل الحفظ|Échec de l\u2019enregistrement|Save failed',
  deleteFailed: 'فشل الحذف|Échec de la suppression|Delete failed',
  resetFailed: 'فشل إعادة التعيين|Échec de la réinitialisation|Reset failed',
  backupLoadFailed: 'فشل تحميل النسخ الاحتياطية|Échec du chargement des sauvegardes|Failed to load backups',
  backupFailed: 'فشل النسخ الاحتياطي|Échec de la sauvegarde|Backup failed',
  backupRestoreFailed: 'فشل الاستعادة|Échec de la restauration|Restore failed',
  backupDownloadFailed: 'فشل التنزيل|Échec du téléchargement|Download failed',
  backupTargetAddFailed: 'فشل إضافة الوجهة|Échec de l\u2019ajout de la cible|Add target failed',
  backupTestFailed: 'فشل الاختبار|Échec du test|Test failed',
  backupPushFailed: 'فشل الدفع إلى الوجهة|Échec de l\u2019envoi vers la cible|Push failed',
  paymentConfigSaveFailed: 'فشل حفظ الإعدادات|Échec de l\u2019enregistrement de la configuration|Failed to save configuration',
  reconciliationCompleteFor: 'اكتملت التسوية لـ {d}|Réconciliation terminée pour le {d}|Reconciliation complete for {d}',
  reconciliationFailed: 'فشلت التسوية|Échec de la réconciliation|Reconciliation failed',
  reconReportLoadFailed: 'فشل تحميل تقرير التسوية|Échec du chargement du rapport de réconciliation|Failed to load reconciliation report',
  reconUnreconciledLoadFailed: 'فشل تحميل المعاملات غير المسوّاة|Échec du chargement des transactions non réconciliées|Failed to load unreconciled transactions',
  webhookCopied: 'تم نسخ رابط Webhook|URL du webhook copiée|Webhook URL copied to clipboard',
  // ─── Kiosk / pairing / photo ──
  kioskNoDeviceToken: 'لا يوجد رمز جهاز — حاول الاكتشاف مرة أخرى|Aucun jeton d\u2019appareil — réessayez la découverte|No device token — please try discovery again',
  pairingRejectFailed: 'فشل رفض الاقتران|Échec du refus de l\u2019appariement|Failed to reject pairing',
  photoStillUploading: 'الصورة لا تزال قيد الرفع — لحظة واحدة|Photo encore en cours d\u2019envoi — un instant|Photo still uploading — one moment',
  removePhoto: 'إزالة الصورة|Supprimer la photo|Remove photo',
  backToTop: 'العودة إلى الأعلى|Retour en haut|Back to top',
  walkInNoQrToken: 'لا يوجد رمز QR لهذا الزائر|Aucun jeton QR pour ce visiteur|No QR token available for this walk-in customer',
  // ─── Device dialog placeholders + copy a11y ──
  deviceNameTvPlaceholder: 'تلفاز الاستقبال|TV d\u2019accueil|Reception TV',
  deviceNameKioskPlaceholder: 'كشك المدخل|Kiosque d\u2019entrée|Entrance kiosk',
  copyCode: 'نسخ الرمز|Copier le code|Copy code',
  copyToken: 'نسخ المفتاح|Copier le jeton|Copy token',
  copyUrl: 'نسخ الرابط|Copier l\u2019URL|Copy URL',
  openUrl: 'فتح الرابط|Ouvrir l\u2019URL|Open URL',
  // ─── Admin log sections (queue events / device events) ──
  clearSearch: 'مسح البحث|Effacer la recherche|Clear search',
  queueLogEvents: 'أحداث الطابور|Événements de file|Queue events',
  queueLogTicketsTouched: 'التذاكر المعنية|Tickets concernés|Tickets touched',
  queueLogByPlatform: 'حسب المنصة|Par plateforme|By platform',
  queueLogStream: 'تدفق أحداث الطابور|Flux d\u2019événements de file|Queue event stream',
  queueLogAllEvents: 'كل الأحداث|Tous les événements|All events',
  queueLogSearchPlaceholder: 'ابحث في الرسالة أو التذكرة أو الشبابيك أو الخدمة أو الوكالة…|Rechercher message, ticket, guichet, service, agence…|Search message, ticket, counter, service, agency…',
  deviceLogEvents: 'أحداث الأجهزة|Événements des appareils|Device events',
  deviceLogDevicesSeen: 'الأجهزة المرصودة|Appareils observés|Devices seen',
  deviceLogStream: 'تدفق أحداث الأجهزة|Flux d\u2019événements des appareils|Device event stream',
  deviceLogAllEvents: 'كل الأحداث|Tous les événements|All events',
  deviceLogSearchPlaceholder: 'ابحث في رسالة أو جهاز أو وكالة…|Rechercher message, appareil, agence…|Search message, device, agency…',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06143ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06143ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06143)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
