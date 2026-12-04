import type { TranslationKeys } from './ar';

/**
 * 0.6.136 — VPS BUILD-ENVIRONMENT BOOTSTRAP + POST-BUILD CLEANUP strings.
 *
 * Context: the first server-side release build (build-1796111598988) failed
 * because a bare VPS ships with NO JDK (→ no keytool either — keytool lives
 * INSIDE the JDK) and no Android SDK. The fix ships a one-command bootstrap
 * (`bash scripts/setup-android-build-env.sh`) plus a keytool precheck row,
 * an environment-fix hint card, and a "verify stored key" button for keys
 * that were saved while the server had no JDK.
 *
 * Same standalone-additions pattern as 06128/06129/06133/06134 (see
 * i18n/index.ts): Arabic carries the source strings, French and English
 * carry their translations, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06136 = {
  // ─── Precheck rows ──
  buildPrecheckKeytool: 'keytool (التحقق من المفتاح)|keytool (vérification de la clé)|keytool (key verification)',

  // ─── Environment-fix hint card (shown when java/sdk/keytool are missing) ──
  buildEnvFixTitle: 'بيئة البناء غير مكتملة على الخادم|L\u2019environnement de compilation est incomplet sur le serveur|Build environment incomplete on the server',
  buildEnvFixDesc: 'الخادم لا يحتوي على JDK (أداة keytool تأتي مع JDK) أو Android SDK، لذلك لا يمكن بناء AAB/APK. شغّل هذا الأمر مرة واحدة على الخادم (VPS) لتثبيت كل شيء — JDK 17 وAndroid SDK مع إمكانية التثبيت بدون صلاحيات root — ثم أعد المحاولة. لا يلمس هذا الأمر مفتاح التوقيع ولا أي كلمات سر.|Le serveur n\u2019a ni JDK (keytool fait partie du JDK) ni SDK Android : impossible de compiler l\u2019AAB/APK. Exécutez cette commande UNE fois sur le VPS pour tout installer — JDK 17 et SDK Android, sans privilèges root si besoin — puis réessayez. La commande ne touche jamais la clé de signature ni les mots de passe.|The server has no JDK (keytool comes WITH the JDK) and no Android SDK, so the AAB/APK cannot be built. Run this command ONCE on the VPS to install everything — JDK 17 and the Android SDK, with a no-root fallback — then retry. The command never touches the signing key or any password.',
  buildEnvFixRefresh: 'بعد انتهاء التثبيت اضغط «تحديث الحالة» أعلاه — يجب أن يتحول Java وAndroid SDK وkeytool إلى «متوفر».|Une fois l\u2019installation terminée, cliquez sur «Actualiser l\u2019état» ci-dessus — Java, Android SDK et keytool doivent passer à «Disponible».|Once the install finishes, press the status refresh above — Java, Android SDK and keytool should all turn "Available".',

  // ─── Verify stored key (for keys saved before the JDK existed) ──
  signingVerifyNowBtn: 'تحقق من المفتاح المحفوظ|Vérifier la clé enregistrée|Verify stored key',
  signingVerifyOk: 'تم التحقق من المفتاح|Clé vérifiée|Key verified',
  signingVerifyFailed: 'فشل التحقق من المفتاح|Échec de la vérification de la clé|Key verification failed',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06136ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06136ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06136)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
