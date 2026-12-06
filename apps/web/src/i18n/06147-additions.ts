import type { TranslationKeys } from './ar';

/**
 * 0.6.147 — STORAGE REORG + AAB→APK CONVERSION + DOWNLOAD BUTTONS.
 *
 * Three user requests in one release:
 *   1. Storage manager reorganized into a type-aware folder hierarchy
 *      (apps version → desktop/mobile → release/debug/play-store → apk/aab/
 *      patch/ref) — the Installers tab shows the artifact's folder path.
 *   2. AAB → sideload APK conversion (Public Apps Settings): a dialog driving
 *      the server-side bundletool job that merges the Play bundle into ONE
 *      signed universal APK so the admin can sideload it and TEST whether the
 *      payment module survived the Play edition.
 *   3. Download buttons EVERYWHERE: per-file download + multi-select batch
 *      ZIP download in the Installers tab (apk/aab/exe/patch …), per-row
 *      download in the Versions tab, and batch ZIP in the Storage Manager.
 *
 * Also: the 7 accreted Public Apps Settings tabs merged into 5
 * workflow-ordered tabs (new tab labels below).
 *
 * Same standalone-additions pattern as 06128/…/06144 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06147 = {
  // ─── Reorganized tab labels (7 → 5) ──
  publicAppTabSigningBuild: 'التوقيع والبناء|Signature et build|Signing & Build',
  publicAppTabRelease: 'الإصدار والدفع|Publication et push|Release & Push',
  publicAppTabInsights: 'البيانات والتوافق|Télémétrie et compatibilité|Insights',

  // ─── Multi-select + per-file download (Installers tab) ──
  publicAppSelectedCount: 'ملف محدد|fichier(s) sélectionné(s)|file(s) selected',
  publicAppSelectAll: 'تحديد كل ملفات هذه المجموعة|Tout sélectionner dans ce groupe|Select all files in this group',
  publicAppSelectForDownload: 'تحميل|Télécharger|Download',
  publicAppDownloadBtn: 'تنزيل|Télécharger|Download',
  publicAppDownloadDone: 'تم التنزيل|Téléchargement terminé|Downloaded',
  publicAppDownloadFailed: 'فشل التنزيل|Échec du téléchargement|Download failed',
  publicAppDownloadSelected: 'تنزيل المحدد (ZIP)|Télécharger la sélection (ZIP)|Download selected (ZIP)',
  publicAppDownloadBatchDone: 'تم تنزيل الملفات المحددة|Sélection téléchargée|Selected files downloaded',
  publicAppDownloadBatchFailed: 'فشل تنزيل الملفات المحددة|Échec du téléchargement de la sélection|Batch download failed',
  publicAppClearSelection: 'مسح التحديد|Effacer la sélection|Clear selection',
  // ─── Storage Manager — batch ZIP download ──
  storageDownloadBatch: 'تنزيل المحدد (ZIP)|Télécharger la sélection (ZIP)|Download selected (ZIP)',
  storageDownloadBatchStarted: 'جارٍ تنزيل {count} ملفاً كأرشيف ZIP|Téléchargement de {count} fichier(s) en ZIP|Downloading {count} file(s) as a ZIP archive',
  storageDownloadBatchFailed: 'فشل تنزيل الأرشيف|Échec du téléchargement de l\u2019archive|Archive download failed',
  storageDownloadBatchNoFiles: 'حدد ملفاً واحداً على الأقل (المجلدات لا تُضمن في أرشيف التنزيل)|Sélectionnez au moins un fichier (les dossiers ne sont pas inclus dans l\u2019archive)|Select at least one file (folders are not included in the archive)',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06147ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06147ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06147)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
