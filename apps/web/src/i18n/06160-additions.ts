import type { TranslationKeys } from './ar';

/**
 * 0.6.160 — SIGNING OPERATIONS RECORD + installer signing labels.
 *
 * Public Apps Settings:
 *  - Signing tab: a persistent ledger of every CI-artifact signing attempt
 *    (success / failure status, the signing key used, CI run provenance and a
 *    viewable log tail) — the durable AppSignOperation shadow of the
 *    in-memory signing queue.
 *  - Installers tab: every installer row is labeled with its signing status
 *    (signed / wrong key / unsigned / unverified) and the key that signed it,
 *    plus a per-installer "verify signature" action.
 *
 * Same standalone-additions pattern as 06157 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06160 = {
  // ─── Signing operations record (Signing tab) ──
  signOpsTitle: 'سجل عمليات التوقيع|Historique des opérations de signature|Signing operations',
  signOpsDesc: 'كل محاولة توقيع وصلت من GitHub Actions مع حالتها والمفتاح المستخدم — السجل محفوظ في قاعدة البيانات ويبقى بعد إعادة تشغيل الخادم|Chaque tentative de signature arrivée de GitHub Actions avec son statut et la clé utilisée — le journal est stocké en base et survit aux redémarrages|Every signing attempt arriving from GitHub Actions with its status and the key used — the ledger is stored in the database and survives restarts',
  signOpsEmpty: 'لا عمليات توقيع بعد — سجّل مفتاح التوقيع ثم ارفع artifact من CI (أو اضغط «معالجة صندوق الاستلام»)|Aucune opération — configurez la clé de signature puis envoyez un artifact depuis le CI (ou « Traiter la boîte de réception »)|No signing operations yet — configure the signing key, then push a CI artifact (or press "Process inbox")',
  signOpsColArtifact: 'الملف|Fichier|Artifact',
  signOpsColVersion: 'الإصدار|Version|Version',
  signOpsColStatus: 'الحالة|Statut|Status',
  signOpsColKeyUsed: 'مفتاح التوقيع|Clé de signature|Signing key',
  signOpsColCiRun: 'تشغيل CI|Exécution CI|CI run',
  signOpsColWhen: 'التوقيت|Quand|When',
  signOpsViewLog: 'عرض السجل|Voir le journal|View log',
  signOpsLogTitle: 'سجل عملية التوقيع|Journal de l’opération de signature|Signing operation log',
  signOpsDraftRegistered: 'سُجلت نسخة مسودة|Version brouillon enregistrée|Draft version registered',
  signOpsQueued: 'في الانتظار|En attente|Queued',
  signOpsRunning: 'قيد التوقيع|Signature en cours|Signing',
  signOpsSuccess: 'توقيع ناجح|Signature réussie|Success',
  signOpsFailed: 'فشل التوقيع|Échec de signature|Failed',
  signOpsCancelled: 'ملغاة|Annulée|Cancelled',
  signOpsStillInInbox: 'الملف غير الموقّع ما زال في صندوق الاستلام — سيُعاد تلقائيًا|Le fichier non signé reste dans la boîte de réception — nouvelle tentative automatique|The unsigned file stays in the signing inbox — it retries automatically',

  // ─── Installer signing labels (Installers tab) ──
  signStatusSigned: 'موقّع|Signé|Signed',
  signStatusWrongKey: 'مفتاح خاطئ|Mauvaise clé|Wrong key',
  signStatusUnsigned: 'غير موقّع|Non signé|Unsigned',
  signStatusUnverified: 'غير مُتحقق|Non vérifié|Unverified',
  signVerifyAction: 'تحقق من التوقيع|Vérifier la signature|Verify signature',
  signVerifyOk: 'الملف موقّع بالمفتاح الصحيح|Fichier signé avec la bonne clé|File signed with the correct key',
  signVerifyDone: 'اكتمل التحقق — انظر حالة التوقيع|Vérification terminée — voir le statut de signature|Verification complete — see the signing status',
  signVerifyFailed: 'فشل التحقق|Échec de la vérification|Verification failed',
  signKeyOfHint: 'موقّع بالمفتاح: {key}|Signé avec la clé : {key}|Signed with key: {key}',
  signKeyNotOnFile: 'المفتاح غير مسجل على هذا الملف|Clé non enregistrée pour ce fichier|No key recorded for this file',

  // ─── Home header dropdown (card-grid redesign, same art style) ──
  explorePanelLabel: 'اختر نشاطك المهني|Choisissez votre activité|Choose your activity',
  explorePanelBadge: 'مميز|À la une|Featured',
  exploreNewDesignHint: 'صفحة العرض بالتصميم العصري|La vitrine au design moderne|The modern-design showcase page',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06160ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06160ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06160)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
