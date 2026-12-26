import type { TranslationKeys } from './ar';

/**
 * 0.7.24 — Logs Manager cleanup + Google Drive backup target (UI strings).
 *
 * Two feature groups ship together:
 *  1. LOGS CLEANUP — retention-based deletion ("older than N days") and the
 *     launch-day FULL WIPE (every log surface, no exception), gated by the
 *     SUPER_ADMIN's password + a typed confirmation.
 *  2. GOOGLE DRIVE BACKUP TARGET — export/import/old-backup-deletion with
 *     per-data-type retention (database vs media vs logs vs configs) adapted
 *     to BLASTI's actual data profile (logical snapshots, not WAL/PITR).
 *
 * Standalone-additions pattern: `ar|fr|en` pipe format, merged into EVERY
 * dictionary at load time (see i18n/index.ts).
 */
const I18N_ADDITIONS_07240 = {
  // ─── Logs Manager: tab labels that were hardcoded English ──
  logsManagerTabDevices:
    'الأجهزة|Appareils|Devices',
  logsManagerTabQueue:
    'الطوابير|Files d\u2019attente|Queues',
  logsManagerTabBootStalls:
    'تعثر الإقلاع|Démarrages bloqués|Boot stalls',

  // ─── Logs Manager: cleanup engine ──
  logsCleanupTitle:
    'تنظيف السجلات|Nettoyage des journaux|Logs cleanup',
  logsCleanupDesc:
    'حذف السجلات القديمة المُصلحة تلقائياً حسب مدة الاحتفاظ، أو مسح كل ما يخص السجلات استعداداً ليوم الإطلاق — بحماية كلمة سر المسؤول.|Supprimer automatiquement les anciens journaux corrigés selon la durée de rétention, ou tout effacer avant le jour du lancement — protégé par le mot de passe administrateur.|Automatically delete old fixed logs by retention, or wipe everything before launch day — protected by the admin password.',
  logsCleanupRetentionBtn:
    'تنظيف بالمدة الزمنية|Nettoyage par rétention|Retention cleanup',
  logsCleanupWipeAllBtn:
    'مسح شامل|Purge totale|Full wipe',
  logsCleanupOlderThan:
    'حذف السجلات الأقدم من|Supprimer les journaux de plus de|Delete logs older than',
  logsCleanupDaysUnit:
    'يوماً|jours|days',
  logsCleanupPreviewTitle:
    'معاينة ما سيُحذف|Aperçu de ce qui sera supprimé|Preview of what will be deleted',
  logsCleanupScopeVault:
    'خزنة سجلات الحسابات (كل المنصات)|Coffre des journaux de comptes (toutes plateformes)|Account log vault (all platforms)',
  logsCleanupScopeAnalysis:
    'فهرس الأخطاء والتحليل الذكي|Index des erreurs et analyse|Error index & analysis',
  logsCleanupScopeDaily:
    'الإحصاءات اليومية|Agrégats quotidiens|Daily aggregates',
  logsCleanupScopeTransactions:
    'مجرى المعاملات|Flux des transactions|Transaction stream',
  logsCleanupScopeDevices:
    'مجرى الأجهزة|Flux des appareils|Device stream',
  logsCleanupScopeQueue:
    'مجرى الطوابير|Flux des files d\u2019attente|Queue stream',
  logsCleanupScopeDeployLogs:
    'سجلات النشر على الخادم|Journaux de déploiement VPS|VPS deploy logs',
  logsCleanupScopeAudit:
    'سجلات التدقيق (قاعدة البيانات)|Journaux d\u2019audit (base de données)|Audit log (database)',
  logsCleanupScopeJournal:
    'سجل النظام (systemd journal)|Journal système (systemd)|System journal (systemd)',
  logsCleanupFilesUnit:
    'ملف|fichiers|files',
  logsCleanupRowsUnit:
    'سجل|enregistrements|rows',
  logsCleanupPreviewOlder:
    'المرشَّح للحذف (أقدم من {days} يوماً)|Éligible à la suppression (plus de {days} jours)|Eligible for deletion (older than {days} days)',
  logsCleanupPreviewAll:
    'الإجمالي الحالي (المسح الشامل يُزيله كله)|Total actuel (la purge totale supprime tout)|Current total (full wipe removes all)',
  logsCleanupProtected:
    'محفوظ تماماً من التنظيف: النسخ الاحتياطية، وسائط المستخدمين، قاعدة بيانات التطبيق، وإصدارات التطبيقات.|Jamais touchés par le nettoyage : sauvegardes, médias des utilisateurs, base de données applicative, versions des applications.|Never touched by cleanup: backups, user media, the application database, and app versions.',
  logsCleanupPasswordLabel:
    'كلمة سر المسؤول|Mot de passe administrateur|Admin password',
  logsCleanupPasswordHint:
    'الجلسة وحدها لا تكفي — أدخل كلمة سر حساب المسؤول للسماح بالحذف.|La session seule ne suffit pas — saisissez le mot de passe du compte administrateur pour autoriser la suppression.|The session alone is not enough — enter the admin account password to authorize deletion.',
  logsCleanupRunRetention:
    'حذف السجلات القديمة الآن|Supprimer les anciens journaux maintenant|Delete old logs now',
  logsCleanupRunAll:
    'حذف جميع السجلات دون استثناء|Supprimer TOUS les journaux sans exception|Delete ALL logs without exception',
  logsCleanupAllWarning:
    'تحذير لا رجعة فيه: سيُحذف نهائياً كل ما يخص السجلات — خزنة الحسابات، فهارس التحليل، مجاري المعاملات والأجهزة والطوابير، سجلات النشر، سجلات التدقيق وسجل النظام. مخصص لتنظيف التطبيق قبل يوم الإطلاق.|Avertissement irréversible : tout ce qui concerne les journaux sera définitivement supprimé — coffre des comptes, index d\u2019analyse, flux transactions/appareils/files, journaux de déploiement, audit et journal système. Prévu pour préparer le lancement.|Irreversible warning: everything log-related is permanently deleted — account vault, analysis indexes, transactions/devices/queues streams, deploy logs, audit log and the system journal. Meant for pre-launch cleanup.',
  logsCleanupTypeToConfirm:
    'اكتب WIPE-LOGS للتأكيد|Tapez WIPE-LOGS pour confirmer|Type WIPE-LOGS to confirm',
  logsCleanupDone:
    'اكتمل تنظيف السجلات|Nettoyage des journaux terminé|Logs cleanup complete',
  logsCleanupDoneDetail:
    'حُذف {files} ملفاً ({bytes}) وحُذف {rows} سجل تدقيق.{journal}|{files} fichiers supprimés ({bytes}) et {rows} entrées d\u2019audit.{journal}|{files} files deleted ({bytes}) and {rows} audit rows.{journal}',
  logsCleanupJournalOk:
    ' · تم تنظيف سجل النظام| · journal système purgé| · system journal vacuumed',
  logsCleanupJournalFail:
    ' · سجل النظام لم يُنظف (صلاحيات)| · journal système non purgé (permissions)| · system journal not vacuumed (permissions)',
  logsCleanupFailed:
    'فشل تنظيف السجلات|Échec du nettoyage des journaux|Logs cleanup failed',
  logsCleanupInvalidPassword:
    'كلمة سر المسؤول غير صحيحة|Mot de passe administrateur incorrect|Invalid admin password',
  logsCleanupConfirmTitle:
    'تأكيد حذف السجلات|Confirmer la suppression des journaux|Confirm log deletion',

  // ─── Backup Manager: Google Drive target ──
  backupTargetGdrive:
    'Google Drive (OAuth2)|Google Drive (OAuth2)|Google Drive (OAuth2)',
  backupGdriveClientId:
    'معرّف عميل OAuth|ID client OAuth|OAuth client ID',
  backupGdriveClientSecret:
    'سر عميل OAuth|Secret client OAuth|OAuth client secret',
  backupGdriveRefreshToken:
    'رمز التحديث طويل الأمد|Refresh token longue durée|Long-lived refresh token',
  backupGdriveRootFolder:
    'المجلد الجذر على Drive|Dossier racine sur Drive|Drive root folder',
  backupGdriveNote:
    'استخدم حساب Google مستقلاً مخصصاً للنسخ الاحتياطية (لا حساباً شخصياً). أنشئ OAuth Client (نوع Desktop) في Google Cloud Console واحصل على refresh token بنطاق drive.file فقط. تُخزن المفاتيح في ملف حالة النسخ وتظهر مقنّعة دائماً.|Utilisez un compte Google dédié aux sauvegardes (jamais un compte personnel). Créez un OAuth Client (type Desktop) dans Google Cloud Console et obtenez un refresh token avec le seul périmètre drive.file. Les clés sont stockées dans le fichier d\u2019état et toujours masquées.|Use a dedicated Google account for backups (never a personal one). Create an OAuth Client (Desktop type) in Google Cloud Console and obtain a refresh token with the drive.file scope only. Keys are stored in the backup state file and always masked.',
  backupGdriveStructure:
    'الهيكلية على Drive مكيّفة مع بيانات BLASTI: system/ (فهرس + تاريخ) · database/ (نسخ القاعدة) · media/ (الوسائط — الأكبر) · logs/ و configs/ (أرشفة اختيارية). الملفات غير المتغيرة لا تُرفع مرتين (Dedup بـ SHA-256).|Arborescence adaptée aux données BLASTI : system/ (catalogue + historique) · database/ (snapshots) · media/ (médias — le plus gros) · logs/ et configs/ (archivage optionnel). Les fichiers inchangés ne sont jamais envoyés deux fois (dédup SHA-256).|Layout adapted to BLASTI data: system/ (catalog + history) · database/ (snapshots) · media/ (the big one) · logs/ and configs/ (optional archives). Unchanged files are never uploaded twice (SHA-256 dedup).',
  backupGdriveKeepDb:
    'نسخ القاعدة المحفوظة على Drive|Snapshots de base conservés sur Drive|Database snapshots kept on Drive',
  backupGdriveRetentionDays:
    'حذف نسخ Drive الأقدم من (أيام — فارغ = للأبد)|Supprimer les snapshots Drive de plus de (jours — vide = pour toujours)|Delete Drive snapshots older than (days — empty = forever)',
  backupGdriveKeepMedia:
    'نسخ الوسائط المحفوظة|Archives médias conservées|Media archives kept on Drive',
  backupGdrivePushMedia:
    'تضمين أرشيف الوسائط (الأكبر حجماً)|Inclure l\u2019archive médias (la plus lourde)|Include media archive (the big one)',
  backupGdrivePushLogs:
    'تضمين أرشيف السجلات|Inclure l\u2019archive des journaux|Include logs archive',
  backupGdrivePushConfigs:
    'تضمين أرشيف الإعدادات|Inclure l\u2019archive des configurations|Include configs archive',
  backupGdriveBrowse:
    'تصفح Drive|Parcourir Drive|Browse Drive',
  backupGdriveImport:
    'استيراد|Importer|Import',
  backupGdriveCleanOld:
    'تنظيف القديمة|Purger les anciennes|Clean old',
  backupGdriveBrowseTitle:
    'النسخ المخزنة على Google Drive|Sauvegardes sur Google Drive|Backups stored on Google Drive',
  backupGdriveQuotaUsed:
    'المستخدم على Drive|Utilisé sur Drive|Used on Drive',
  backupGdriveColSnapshot:
    'النسخة|Snapshot|Snapshot',
  backupGdriveColStatus:
    'الحالة|Statut|Status',
  backupGdriveColSize:
    'الحجم|Taille|Size',
  backupGdriveColCreated:
    'أُنشئت|Créée le|Created',
  backupGdriveStatusComplete:
    'مكتملة|Complète|Complete',
  backupGdriveStatusDbOnly:
    'قاعدة فقط (الوسائط انتهت)|Base seule (médias expirés)|DB only (media expired)',
  backupGdriveStatusPartial:
    'غير مكتملة|Incomplète|Incomplete',
  backupGdriveStatusUnknown:
    'غير معروفة|Inconnue|Unknown',
  backupGdriveEmpty:
    'لا نسخ مخزنة على Drive بعد|Aucune sauvegarde sur Drive pour l\u2019instant|No snapshots on Drive yet',
  backupGdriveImportStarted:
    'بدأ الاستيراد من Drive — تتبع التقدم في الشريط أعلاه، وستظهر النسخة في جدول النسخ عند الاكتمال|Import depuis Drive démarré — suivez la progression dans la bannière ci-dessus, la copie apparaîtra dans le tableau une fois terminée|Drive import started — track progress in the banner above; the copy will appear in the backups table when done',
  backupGdriveImportNote:
    'الاستيراد يتحقق من بصمة SHA-256 قبل التسجيل — أي اختلاف يرفض النسخة ويمنع تسجيلها.|L\u2019import vérifie l\u2019empreinte SHA-256 avant enregistrement — toute différence rejette la copie.|Import verifies the SHA-256 fingerprint before registering — any mismatch rejects the copy.',
  backupGdriveCleanStarted:
    'بدأ التنظيف وفق قواعد الاحتفاظ لكل نوع بيانات|Purge démarrée selon les règles de rétention par type de données|Cleanup started per data-type retention rules',
  backupGdriveCleanNote:
    'القواعد: القاعدة {db} نسخ · الوسائط {media} نسخ · السجلات 14 · الإعدادات 10. التنظيف بالسياسة فقط — لا يُحذف شيء عند فشل الدفع ولا بضغط المساحة، ووسائط نسخة محفوظة تُخفَّض لا تُحذف ما دامت قاعدتها صالحة.|Règles : base {db} copies · médias {media} copies · journaux 14 · configurations 10. Purge par politique uniquement — rien n\u2019est supprimé après un échec d\u2019envoi ni sous pression d\u2019espace ; les médias d\u2019un snapshot conservé sont rétrogradés, jamais supprimés tant que sa base reste valide.|Rules: database {db} copies · media {media} copies · logs 14 · configs 10. Policy-only cleanup — nothing is deleted after a failed push or under storage pressure; media of a retained snapshot is downgraded, never deleted while its database stays valid.',
  backupGdrivePushNowLabel:
    'رفع إلى Drive|Envoyer vers Drive|Push to Drive',
  backupGdriveLoadFailed:
    'تعذر قراءة محتوى Drive|Impossible de lire le contenu Drive|Could not read Drive contents',
} as const;

/** Split the `ar|fr|en` pipe strings into per-language partial dictionaries. */
export function splitAdditions07240ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const ar: Partial<Record<TranslationKeys, string>> = {};
  const fr: Partial<Record<TranslationKeys, string>> = {};
  const en: Partial<Record<TranslationKeys, string>> = {};
  for (const [key, value] of Object.entries(I18N_ADDITIONS_07240)) {
    const parts = String(value).split('|');
    ar[key as TranslationKeys] = parts[0];
    fr[key as TranslationKeys] = parts[1] ?? parts[0];
    en[key as TranslationKeys] = parts[2] ?? parts[0];
  }
  return { ar, fr, en };
}
