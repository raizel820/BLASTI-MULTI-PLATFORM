import type { TranslationKeys } from './ar';

/**
 * 0.6.157 — AI POSTER SERVICE + landing pages refresh.
 *
 * Agency poster studio (dashboard quick action): template posters (unlimited
 * on every tier) + AI-prompt posters (monthly quota per plan) + QR selection
 * (download page / Google Play / scan-to-join-queue) + info-element picking +
 * paid-tier custom image uploads.
 *
 * Admin Posters Manager: template catalog CRUD, preset prompt CRUD, service
 * settings (QR target URLs + watermark) and usage stats.
 *
 * Subscription plans: the two new plan columns (aiPostersPerMonth,
 * posterImageUploads) exposed in the plan editor.
 *
 * Same standalone-additions pattern as 06156 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06157 = {
  // ─── Agency dashboard quick action ──
  createPoster: 'إنشاء ملصق|Créer une affiche|Create Poster',
  createPosterTooltip: 'ملصق الباب الأمامي مع رموز QR: تحميل التطبيق، Google Play، وأخذ الدور|Affiche d’entrée avec QR : téléchargement, Google Play et prise de tour|Front-door poster with QRs: app download, Google Play and queue join',

  // ─── Poster studio: shell + tabs ──
  posterStudioTitle: 'استوديو الملصقات|Studio d’affiches|Poster Studio',
  posterStudioDesc: 'ملصقات الباب الأمامي والاستقبال: بتصميم جاهز أو بالذكاء الاصطناعي، مع رموز QR الخاصة بخدمتك ومعلومات وكالتك|Affiches pour l’entrée et l’accueil : gabarits prêts ou IA, avec vos QR et vos coordonnées|Front-door & front-desk posters: from ready templates or AI, with your QR codes and agency info',
  posterTabTemplates: 'قوالب جاهزة|Gabarits|Templates',
  posterTabAiPrompt: 'بالذكاء الاصطناعي|Par IA|AI prompt',
  posterTabMyPosters: 'ملصقاتي|Mes affiches|My posters',
  posterTemplatesUnlimitedNote: 'القوالب الجاهزة غير محدودة في كل الصيَغ|Gabarits illimités pour toutes les formules|Templates are unlimited on every plan',
  posterSelectTemplate: 'اختر قالباً ثم اضغط إنشاء|Choisissez un gabarit puis créez|Pick a template then create',
  posterPromptPlaceholder: 'صِف الملصق الذي تريده… مثال: «واجهة عيادة بأسلوب رسم هادئ مع جو دافئ»|Décrivez l’affiche souhaitée…|Describe the poster you want…',
  posterPromptHint: 'يُولَّد الرسم بالذكاء الاصطناعي على الخادم ثم يُختم تلقائياً برموز QR ومعلوماتك — لا حاجة لكتابة نص داخل الوصف|L’illustration est générée côté serveur puis signée avec vos QR et vos infos — inutile de décrire le texte|Art is generated on the server, then automatically stamped with your QRs and info — no need to describe text',
  posterPresetChips: 'أفكار جاهزة|Idées prêtes|Preset ideas',
  posterNeedPrompt: 'اكتب وصفاً قصيراً أولاً|Écrivez d’abord une description|Write a short prompt first',
  posterGenerate: 'إنشاء الملصق|Créer l’affiche|Create poster',
  posterGenerateFromTemplate: 'إنشاء من القالب|Créer depuis le gabarit|Create from template',
  posterGenerateFromPrompt: 'إنشاء بالذكاء الاصطناعي|Créer avec l’IA|Create with AI',
  posterGenerating: 'جارٍ التوليد على الخادم…|Génération sur le serveur…|Generating on the server…',

  // ─── Poster studio: elements + QR selection ──
  posterElementsTitle: 'معلومات الوكالة على الملصق|Infos de l’agence sur l’affiche|Agency info on the poster',
  posterElementName: 'اسم الوكالة|Nom de l’agence|Agency name',
  posterElementLogo: 'الشعار|Logo|Logo',
  posterElementAddress: 'العنوان|Adresse|Address',
  posterElementPhone: 'الهاتف|Téléphone|Phone',
  posterElementEmail: 'البريد الإلكتروني|E-mail|Email',
  posterElementWebsite: 'الموقع الإلكتروني|Site web|Website',
  posterQrTitle: 'رموز QR على الملصق|Codes QR sur l’affiche|QR codes on the poster',
  posterQrDownload: 'تحميل التطبيق من الموقع|Télécharger depuis le site|Download from website',
  posterQrPlay: 'Google Play',
  posterQrJoin: 'أخذ الدور بالمسح داخل التطبيق|Prendre son tour via l’app|Scan in-app to join the queue',
  posterQrHint: 'رمز الدور دائم الصلاحية: يفتح صفحة وكالتك مباشرة عند مسحه|Le QR de tour est permanent : il ouvre votre agence au scan|The queue QR is evergreen: scanning opens your agency directly',

  // ─── Poster studio: size ──
  posterSizeTitle: 'المقاس|Format|Size',
  posterSizePortrait: 'طولي A4|Portrait A4|Portrait (A4)',
  posterSizeLandscape: 'عرضي|Paysage|Landscape',
  posterSizeSquare: 'مربع|Carré|Square',

  // ─── Poster studio: custom image uploads (paid) ──
  posterUploadTitle: 'صور منك|Vos images|Your images',
  posterUploadHint: 'ارفع صور وكالتك (واجهة المحل، المالك، الفريق) لاستخدامها كخلفية للملصق|Envoyez les photos de votre agence pour les utiliser en fond|Upload your agency photos to use them as the poster background',
  posterUploadBtn: 'رفع صورة|Envoyer une image|Upload image',
  posterUploadLocked: 'رفع الصور متاح في الصيَغ المدفوعة — راجع خطتك|Disponible avec les formules payantes|Available on paid plans',
  posterUploadLimit: 'حتى 24 صورة، بحد 5 ميغا للصورة|Jusqu’à 24 images (5 Mo max)|Up to 24 images, 5 MB each',
  posterUploadUse: 'استخدم كخلفية|Utiliser en fond|Use as background',
  posterUploadClear: 'إزالة الخلفية|Retirer le fond|Clear background',
  posterUploadDelete: 'حذف الصورة|Supprimer l’image|Delete image',
  posterUploadEmpty: 'لا صور مرفوعة بعد|Aucune image envoyée|No images uploaded yet',

  // ─── Poster studio: statuses + gallery ──
  posterStatusPending: 'في الانتظار|En attente|Pending',
  posterStatusGenerating: 'جارٍ التركيب…|Composition…|Composing…',
  posterStatusReady: 'جاهز|Prête|Ready',
  posterStatusFailed: 'فشل — حاول مجدداً|Échec — réessayez|Failed — try again',
  posterNoTemplates: 'لا قوالب متاحة لفئتك بعد — تواصل مع الإدارة|Aucun gabarit pour votre catégorie|No templates for your category yet',
  posterNoPosters: 'لم تُنشئ ملصقات بعد|Aucune affiche créée|No posters yet',
  posterDownload: 'تحميل|Télécharger|Download',
  posterDeleteConfirm: 'حذف هذا الملصق؟|Supprimer cette affiche ?|Delete this poster?',
  posterUsageAi: 'ملصقات AI هذا الشهر: {used} من {limit}|Affiches IA ce mois : {used}/{limit}|AI posters this month: {used}/{limit}',
  posterUsageAiUnlimited: 'ملصقات AI: غير محدودة|Affiches IA : illimitées|AI posters: unlimited',

  // ─── Admin: Posters Manager shell ──
  postersManagerTitle: 'مدير الملصقات|Gestionnaire d’affiches|Posters Manager',
  postersManagerDesc: 'قوالب الملصقات، الأوصاف الجاهزة، إعدادات الخدمة والاستخدام|Gabarits, prompts prédéfinis, réglages et usage du service|Poster templates, preset prompts, service settings and usage',
  posterAdminTabTemplates: 'القوالب|Gabarits|Templates',
  posterAdminTabPrompts: 'الأوصاف الجاهزة|Prompts prédéfinis|Preset prompts',
  posterAdminTabSettings: 'الإعدادات|Réglages|Settings',
  posterAdminTabStats: 'الاستخدام|Utilisation|Usage',
  posterAdminNewTemplate: 'قالب جديد|Nouveau gabarit|New template',
  posterAdminEditTemplate: 'تعديل القالب|Modifier le gabarit|Edit template',
  posterAdminTemplateName: 'الاسم|Nom|Name',
  posterAdminNameAr: 'الاسم بالعربية|Nom (arabe)|Name (Arabic)',
  posterAdminNameFr: 'الاسم بالفرنسية|Nom (français)|Name (French)',
  posterAdminCategory: 'الفئة|Catégorie|Category',
  posterAdminHeadline: 'عنوان يُختم أعلى الملصق (اختياري)|Titre imprimé en haut (optionnel)|Headline stamped at the top (optional)',
  posterAdminHeadlineHint: 'JSON ثلاثي اللغة مثل {"ar":"...","fr":"...","en":"..."} — اتركه فارغاً لعدم الختم|JSON trilingue — laisser vide|Trilingual JSON — leave empty for none',
  posterAdminUploadArt: 'صورة القالب (الخلفية)|Image du gabarit (fond)|Template art (background)',
  posterAdminActive: 'نشط|Actif|Active',
  posterAdminSortOrder: 'الترتيب|Ordre|Sort order',
  posterAdminDeleteConfirm: 'حذف هذا القالب؟ سيبقى الملصقات المولدة سليمة.|Supprimer ce gabarit ?|Delete this template? Generated posters remain intact.',
  posterAdminNewPrompt: 'وصف جاهز جديد|Nouveau prompt|New preset prompt',
  posterAdminPromptLabel: 'تسمية العرض (JSON ثلاثي اللغة)|Libellé affiché (JSON trilingue)|Display label (trilingual JSON)',
  posterAdminPromptText: 'نص الوصف المُرسل لمولّد الصور|Prompt envoyé au générateur|Prompt sent to the image model',
  posterAdminStyleHints: 'تلميحات الأسلوب (اختياري)|Astuces de style (optionnel)|Style hints (optional)',
  posterAdminSettingsHint: 'روابط رموز QR المطبوعة على كل الملصقات + نص التوقيع الزاوي|Cibles des QR imprimés + filigrane|Printed QR targets + corner watermark',
  posterAdminSettingsSite: 'رابط الموقع (رمز أخذ الدور)|URL du site (QR de tour)|Site URL (queue QR)',
  posterAdminSettingsDownload: 'رابط صفحة تحميل التطبيق|URL de la page de téléchargement|App download page URL',
  posterAdminSettingsPlay: 'رابط قائمة Google Play|URL fiche Google Play|Google Play listing URL',
  posterAdminSettingsWatermark: 'التوقيع الزاوي (فارغ = إخفاء)|Filigrane (vide = masqué)|Corner watermark (empty = hidden)',
  posterAdminSettingsSaved: 'حُفظت الإعدادات|Réglages enregistrés|Settings saved',
  posterAdminStatsTotal: 'إجمالي الملصقات|Affiches au total|Total posters',
  posterAdminStatsAi: 'بالتوليد الذكي|Par IA|AI-generated',
  posterAdminStatsTemplateCount: 'من القوالب|Depuis gabarits|From templates',
  posterAdminStatsThisMonth: 'هذا الشهر|Ce mois-ci|This month',
  posterAdminStatsReady: 'جاهزة|Prêtes|Ready',
  posterAdminStatsFailed: 'فاشلة|Échouées|Failed',
  posterAdminStatsCatalog: 'الكتالوج|Catalogue|Catalog',
  posterAdminStatsTopAgencies: 'أكثر الوكالات استخداماً|Agences les plus actives|Most active agencies',
  posterAdminPromptsTitle: 'أوصاف جاهزة تظهر للوكالات كأزرار سريعة|Prompts proposés aux agences en un clic|Preset prompts shown to agencies as one-tap chips',
  catGeneral: 'عام|Général|General',

  // ─── Subscription plans editor ──
  adminSubAiPostersPerMonth: 'ملصقات AI شهرياً|Affiches IA / mois|AI posters / month',
  adminSubAiPostersHint: 'عدد الملصقات المولّدة بالذكاء الاصطناعي شهرياً؛ القوالب الجاهزة غير محدودة دائماً. (-1 = غير محدود، 0 = محظور)|Affiches IA par mois ; gabarits toujours illimités. (-1 = illimité, 0 = bloqué)|AI-generated posters per month; template posters are always unlimited. (-1 = unlimited, 0 = blocked)',
  adminSubPosterUploads: 'رفع صور للملصقات|Upload d’images (affiches)|Poster image uploads',
  adminSubPosterUploadsHint: 'السماح للوكالة برفع صورها الخاصة لاستخدامها كخلفيات للملصقات|Autoriser l’agence à utiliser ses propres photos en fond|Let the agency use its own photos as poster backgrounds',
  adminSubPostersShort: 'ملصقات AI|Affiches IA|AI posters',
  adminSubPosterUploadsShort: 'صور الملصقات|Images affiches|Poster images',

  // ─── Homepage categories dropdown (restyled) ──
  categoriesMenuHint: 'اختر نشاطك وشاهد كيف يُنهي بلاصتي طوابيره اليومية|Choisissez votre activité et voyez BLASTI en action|Pick your activity and see BLASTI end its daily queues',
  categoriesMenuOpen: 'اكتشف الأصناف|Explorer les catégories|Explore categories',
  categoriesMenuCta: 'شاهد الصفحة|Voir la page|View page',

  // ─── Google-Play universal APK badge (Installers tab + Storage Manager) ──
  googlePlayArtifactBadge: 'نسخة Google Play|Édition Google Play|Google Play build',
  googlePlayArtifactHint: 'APK شامل بُني من حزمة Play (اختبار تثبيت جانبي — الدفع مُزال)|APK universel généré depuis le bundle Play (test sideload — paiements retirés)|Universal APK built from the Play bundle (sideload test build — payments removed)',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06157ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06157ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06157)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
