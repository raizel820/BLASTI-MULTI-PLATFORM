import type { TranslationKeys } from './ar';

/**
 * 0.7.00 — legal system v3 + functional account deletion + PDP mode.
 *
 * Standalone-additions pattern (see i18n/index.ts): `ar|fr|en` pipe format,
 * merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_0700 = {
  // ─── Functional public account-deletion flow (#/legal/delete-account) ──
  acctDeleteFlowTitle: 'احذف حسابك الآن|Supprimez votre compte maintenant|Delete your account now',
  acctDeleteFlowIntro: 'أدخل البريد الإلكتروني أو رقم هاتف حسابك — سنرسل رمز تحقق لمرة واحدة للتأكد من هويتك، ثم يُحذف الحساب وبياناتك الشخصية نهائياً.|Saisissez l\u2019e-mail ou le numéro de téléphone de votre compte — nous vous envoyons un code à usage unique pour vérifier votre identité, puis votre compte et vos données personnelles sont définitivement supprimés.|Enter your account email or phone number — we will send a one-time code to verify your identity, then your account and personal data are permanently deleted.',
  acctDeleteIdentifierLabel: 'البريد الإلكتروني أو رقم الهاتف|E-mail ou numéro de téléphone|Email or phone number',
  acctDeleteSendCode: 'إرسال رمز التحقق|Envoyer le code de vérification|Send verification code',
  acctDeleteCodeSentVia: 'تم إرسال رمز التحقق عبر {channel} إلى {target}.|Code de vérification envoyé par {channel} à {target}.|A verification code was sent via {channel} to {target}.',
  acctDeleteCodeLabel: 'رمز التحقق|Code de vérification|Verification code',
  acctDeleteVerify: 'تحقق من الرمز|Vérifier le code|Verify code',
  acctDeleteConfirmTitle: 'التأكيد النهائي|Confirmation finale|Final confirmation',
  acctDeleteConfirmHint: 'هذا الإجراء نهائي ولا يمكن التراجع عنه. اكتب DELETE لتأكيد الحذف الدائم لحسابك وبياناتك الشخصية.|Cette action est irréversible. Tapez DELETE pour confirmer la suppression définitive de votre compte et de vos données personnelles.|This action is permanent and cannot be undone. Type DELETE to confirm the permanent deletion of your account and personal data.',
  acctDeleteConfirmButton: 'احذف حسابي نهائياً|Supprimer définitivement mon compte|Delete my account permanently',
  acctDeleteSuccess: 'تم حذف حسابك وبياناتك الشخصية بنجاح. يمكنك إغلاق هذه الصفحة.|Votre compte et vos données personnelles ont été supprimés. Vous pouvez fermer cette page.|Your account and personal data have been deleted. You can close this page.',
  acctDeleteOwnerBlocked: 'هذا الحساب يملك وكالة نشطة. احذف الوكالة أو انقل ملكيتها أولاً من إعدادات الوكالة، ثم احذف حسابك الشخصي.|Ce compte possède une agence active. Supprimez ou transférez d\u2019abord l\u2019agence depuis ses paramètres, puis supprimez votre compte personnel.|This account owns an active agency. Delete or transfer the agency from its settings first, then delete your personal account.',
  acctDeleteNotDelivered: 'تعذّر إرسال الرسالة الآن — حاول بعد قليل.|Impossible d\u2019envoyer le message pour le moment — réessayez shortly.|The message could not be delivered right now — please retry shortly.',
  acctDeleteStepOf: 'الخطوة {current} من {total}|Étape {current} sur {total}|Step {current} of {total}',

  // ─── PDP Mode — admin console ──
  pdpModeTitle: 'وضع حماية البيانات ذات الطابع الشخصي|Mode de protection des données personnelles|Personal Data Protection Mode',
  pdpModeDesc: 'وضع منصّة شامل يُفعَّل من هنا ويُفرض على الخادم في كل التطبيقات: حسابات الزبائن تُنشأ باسم المستخدم وكلمة المرور والولاية والبلدية فقط، حساب الوكالة يحمل المعلومات التجارية فقط، بطاقات التذاكر تعرض رقم التذكرة حصراً، ويُوقف تسجيل عناوين IP في كل مكان. الامتثال للقانون الجزائري 18-07 المعدّل بالقانون 25-11.|Mode plateforme activé ici et appliqué côté serveur sur toutes les applications : comptes clients créés avec nom d\u2019utilisateur, mot de passe, wilaya et commune uniquement ; compte d\u2019agence avec informations commerciales uniquement ; cartes de tickets montrant le numéro seul ; enregistrement des IP suspendu partout. Conformité à la loi algérienne 18-07 modifiée par la loi 25-11.|A platform-wide mode enabled here and enforced SERVER-SIDE across all apps: customer accounts are created with username, password, wilaya and commune only; the agency account carries commercial information only; ticket cards show the ticket number only; IP-address logging is suspended everywhere. Compliance with Algerian Law 18-07 as amended by Law 25-11.',
  pdpModeEnable: 'تفعيل الوضع|Activer le mode|Enable mode',
  pdpModeDisable: 'تعطيل الوضع|Désactiver le mode|Disable mode',
  pdpModeActive: 'الوضع مفعّل — الحد الأدنى من البيانات مطبَّق|Mode actif — minimisation des données appliquée|Mode active — data minimisation enforced',
  pdpModeInactive: 'الوضع غير مفعّل|Mode inactif|Mode inactive',
  pdpModeDisableWarn: 'عند التعطيل: يتلقى جميع المستخدمين إشعاراً وحوار موافقة على شروط الوضع الطبيعي، ثم حواراً لإكمال معلوماتهم الناقصة قبل المتابعة.|À la désactivation : tous les utilisateurs reçoivent une notification et une boîte de consentement aux conditions du mode normal, puis une boîte pour compléter leurs informations manquantes.|On disable: all users receive a notification and a consent dialog for the normal-mode terms, then a dialog to complete their missing information.',
  pdpModeToggleSaved: 'تم حفظ حالة الوضع|État du mode enregistré|Mode state saved',

  // ─── PDP Mode — registration (customer minimal form) ──
  pdpRegisterNote: 'وضع حماية البيانات مفعّل: يلزم اسم المستخدم وكلمة المرور والولاية والبلدية فقط — دون أي معلومات شخصية أخرى.|Mode de protection des données actif : nom d\u2019utilisateur, mot de passe, wilaya et commune uniquement — aucune autre information personnelle.|Data Protection Mode is active: only a username, password, wilaya and commune are required — no other personal information.',
  pdpRegisterUsernameRule: 'لا يجوز استخدام اسمك الحقيقي كاسم مستخدم في هذا الوضع.|Votre nom réel ne peut pas servir de nom d\u2019utilisateur dans ce mode.|Your real name cannot be used as the username in this mode.',

  // ─── PDP Mode — re-onboarding after disable ──
  pdpReOnboardTitle: 'تحتاج موافقتك على الشروط العادية|Votre consentement aux conditions normales|Your consent to the normal terms is needed',
  pdpReOnboardBody: 'تم تعطيل وضع حماية البيانات ذات الطابع الشخصي. للمتابعة، راجع ووافق على سياسة الخصوصية واتفاقية الاستخدام الخاصة بحسابك في الوضع الطبيعي.|La protection renforcée des données a été désactivée. Pour continuer, lisez et acceptez la Politique de confidentialité et le Contrat d\u2019utilisation de votre compte en mode normal.|The Personal Data Protection Mode has been disabled. To continue, review and accept the Privacy Policy and the User Agreement for your account under the normal mode.',
  pdpReOnboardAccept: 'أوافق على الشروط|J\u2019accepte les conditions|I accept the terms',
  pdpReOnboardCompleteTitle: 'أكمل معلوماتك|Complétez vos informations|Complete your information',
  pdpReOnboardCompleteBody: 'حسابك أُنشئ في وضع حماية البيانات فقط باسم المستخدم والولاية والبلدية. أكمل المعلومات الناقصة (الاسم، البريد، الهاتف) حسب نوع حسابك للمتابعة.|Votre compte a été créé en mode protection avec nom d\u2019utilisateur, wilaya et commune seulement. Complétez les informations manquantes (nom, e-mail, téléphone) selon votre type de compte.|Your account was created under the protection mode with only a username, wilaya and commune. Complete the missing information (name, email, phone) for your account type to continue.',
  pdpReOnboardGoProfile: 'فتح الملف الشخصي|Ouvrir le profil|Open profile',
  pdpReOnboardLater: 'لاحقاً|Plus tard|Later',

  // ─── Operator legal identity (dynamic legal-document data) ──
  operatorIdentityTitle: 'هوية المشغّل القانونية|Identité légale de l\u2019opérateur|Operator legal identity',
  operatorIdentityDesc: 'تُدرج هذه المعلومات ديناميكياً في سياسة الخصوصية واتفاقيات المستخدم (الاسم القانوني، رقم التعريف الجبائي، السجل التجاري، بطاقة المقاول الذاتي، العنوان، الاتصال، مندوب حماية المعطيات) — أي تغيير هنا يظهر فوراً في كل الوثائق دون إعادة نشر.|Ces informations sont interpolées dynamiquement dans la Politique de confidentialité et les Contrats d\u2019utilisation (nom légal, NIF, RC, carte auto-entrepreneur, adresse, contact, DPO) — toute modification ici apparaît immédiatement dans tous les documents, sans republication.|These details are interpolated dynamically into the Privacy Policy and User Agreements (legal name, NIF, RC, auto-entrepreneur card, address, contact, DPO) — any change here appears in every document immediately, without republishing.',
  operatorLegalName: 'الاسم القانوني للمشغّل|Raison sociale|Operator legal name',
  operatorNif: 'رقم التعريف الجبائي (NIF)|NIF|Tax ID (NIF)',
  operatorRc: 'رقم السجل التجاري (RC)|Registre de commerce (RC)|Commercial register (RC)',
  operatorAutoEntrepreneur: 'بطاقة المقاول الذاتي|Carte auto-entrepreneur|Auto-entrepreneur card',
  operatorAddress: 'العنوان|Adresse|Address',
  operatorEmail: 'البريد الرسمي|E-mail officiel|Official email',
  operatorPhone: 'الهاتف الرسمي|Téléphone officiel|Official phone',
  operatorDpo: 'مندوب حماية المعطيات (DPO)|Délégué à la protection des données (DPO)|Data Protection Officer (DPO)',
  operatorIdentitySaved: 'تم حفظ هوية المشغّل — كل الوثائق تعرض القيم الجديدة فوراً|Identité enregistrée — tous les documents affichent les nouvelles valeurs immédiatement|Operator identity saved — every document now renders the new values',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions0700ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions0700ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_0700)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
