import type { TranslationKeys } from './ar';

/**
 * 0.7.17 — internal agency chat engine (UI strings).
 *
 * Standalone-additions pattern: `ar|fr|en` pipe format, merged into EVERY
 * dictionary at load time (see i18n/index.ts).
 */
const I18N_ADDITIONS_07170 = {
  // ─── Sidebar / header ──
  internalChat: 'المحادثات الداخلية|Messagerie interne|Internal chat',
  chatSubtitle: 'دردشة فريق الوكالة|Messagerie de l\u2019équipe|Team messaging',
  chatOnlineCount: '{n} متصل الآن|{n} en ligne|{n} online',
  chatSettings: 'إعدادات الدردشة|Paramètres du chat|Chat settings',
  chatSettingsDesc: 'تحكم في خصوصية الدردشة وحدود الملفات|Contrôlez la confidentialité et les limites de fichiers|Control chat privacy and file limits',
  chatNewConversation: 'محادثة جديدة|Nouvelle conversation|New conversation',
  chatNewConversationDesc: 'اختر زملاء الوكالة لبدء محادثة|Choisissez des collègues pour démarrer|Pick agency colleagues to start',
  chatSearchPlaceholder: 'ابحث في المحادثات...|Rechercher des conversations...|Search conversations...',
  chatEmptyTitle: 'لا توجد محادثات بعد|Aucune conversation pour le moment|No conversations yet',
  chatEmptyDesc: 'ابدأ محادثة مع زملائك في الوكالة|Commencez à discuter avec vos collègues|Start a conversation with your colleagues',
  chatWelcomeTitle: 'دردشة الوكالة الداخلية|Messagerie interne de l\u2019agence|Agency internal chat',
  chatWelcomeDesc: 'اختر محادثة من القائمة أو أنشئ محادثة جديدة — نصوص وصور وملفات وفيديو بين أجهزة الوكالة|Sélectionnez une conversation ou créez-en une — texte, images, fichiers et vidéos|Pick a conversation or create a new one — text, images, files and video',
  chatPickMembers: 'الأعضاء|Members|Membres',
  chatNoStaff: 'لا يوجد موظفون آخرون في الوكالة|Aucun autre employé dans l\u2019agence|No other staff in this agency',
  chatDirectConversation: 'محادثة مباشرة|Conversation directe|Direct chat',
  chatGroupConversation: 'مجموعة|Groupe|Group',
  chatGroupNamePlaceholder: 'اسم المجموعة|Nom du groupe|Group name',
  chatEnableE2ee: 'تشفير طرف-إلى-طرف (E2EE)|Chiffrement de bout en bout (E2EE)|End-to-end encryption (E2EE)',
  chatE2eeExplainShort: 'مع التشفير طرف-إلى-طرف تُقرأ الرسائل على أجهزة الأعضاء فقط — لا يستطيع الخادم قراءتها. تُخزَّن المفاتيح على جهازك؛ فقدان الجهاز يعني فقدان الرسائل المشفرة.|Avec le chiffrement de bout en bout, seuls les appareils des membres peuvent lire les messages — le serveur ne le peut pas. Les clés restent sur votre appareil.|With E2EE only member devices can read messages — the server cannot. Keys stay on your device.',
  chatCreate: 'إنشاء|Créer|Create',

  // ─── Thread ──
  chatTyping: '{name} يكتب...|{name} écrit...|{name} is typing…',
  chatOnlineNow: 'متصل الآن|En ligne|Online',
  chatOfflineNow: 'غير متصل|Hors ligne|Offline',
  chatGroupMembers: '{n} أعضاء|{n} membres|{n} members',
  chatOwnerLabel: 'المالك|Propriétaire|Owner',
  chatStaffLabel: 'موظف|Employé|Staff',
  chatNoMessages: 'لا توجد رسائل بعد — اكتب أول رسالة|Aucun message — écrivez le premier|No messages yet — say hello',
  chatLoadOlder: 'تحميل الأقدم|Charger les plus anciens|Load older',
  chatToday: 'اليوم|Aujourd\u2019hui|Today',
  chatYesterday: 'أمس|Hier|Yesterday',
  chatEdited: 'معدلة|modifié|edited',
  chatMessageDeleted: 'تم حذف هذه الرسالة|Message supprimé|Message deleted',
  chatDeleteMessage: 'حذف الرسالة|Supprimer le message|Delete message',
  chatDeleteConversation: 'حذف المحادثة|Supprimer la conversation|Delete conversation',
  chatDeleteConfirm: 'هل تريد حذف هذه المحادثة نهائياً للجميع؟|Supprimer définitivement cette conversation pour tout le monde ?|Delete this conversation permanently for everyone?',
  chatComposerPlaceholder: 'اكتب رسالة...|Écrivez un message...|Type a message...',
  chatSend: 'إرسال|Envoyer|Send',
  chatAttachImage: 'إرفاق صورة|Joindre une image|Attach image',
  chatAttachVideo: 'إرفاق فيديو|Joindre une vidéo|Attach video',
  chatAttachAudio: 'إرفاق صوت|Joindre un audio|Attach audio',
  chatAttachFile: 'إرفاق ملف|Joindre un fichier|Attach file',
  chatE2eeNotice: 'هذه المحادثة مشفرة طرف-إلى-طرف — الرسائل تُفك على أجهزة الأعضاء فقط|Conversation chiffrée de bout en bout — déchiffrée uniquement sur les appareils des membres|End-to-end encrypted — decrypted only on member devices',
  chatE2eeComposerNote: 'الرسائل والمرفقات تُشفَّر على جهازك قبل الإرسال|Les messages et pièces jointes sont chiffrés sur votre appareil avant envoi|Messages and attachments are encrypted on your device before sending',

  // ─── Errors / states ──
  chatFileTooLarge: 'الملف أكبر من الحد المسموح|Fichier trop volumineux|File exceeds the size limit',
  chatUploadFailed: 'فشل رفع الملف|Échec du téléversement|Upload failed',
  chatSendFailed: 'فشل إرسال الرسالة|Échec de l\u2019envoi|Failed to send',
  chatKeyMissing: 'لم يتم العثور على مفتاح التشفير لهذا الجهاز — سيتم إنشاؤه في المحادثة القادمة|Clé de chiffrement introuvable sur cet appareil|Encryption key not found for this device',
  chatOfflineTitle: 'الدردشة غير متاحة الآن|Chat indisponible|Chat unavailable right now',
  chatOfflineDesc: 'تحقق من اتصالك بالسيرفر (سحابة أو شبكة محلية) وحاول مجدداً|Vérifiez votre connexion au serveur (cloud ou LAN) et réessayez|Check your server connection (cloud or LAN) and try again',
  chatLockedTitle: 'المحادثات الداخلية غير مفعلة في خطتك|Messagerie interne non incluse dans votre offre|Internal chat is not in your plan',
  chatLockedDesc: 'ترقِّ اشتراك الوكالة لتفعيل الدردشة الداخلية بين الموظفين|Passez à une offre supérieure pour activer la messagerie interne|Upgrade your agency subscription to enable staff messaging',
  chatUpgradeCta: 'عرض الاشتراكات|Voir les abonnements|View subscriptions',

  // ─── Settings ──
  chatCloudCopyTitle: 'نسخة الدردشة على السحابة|Copie du chat sur le cloud|Cloud copy of chat',
  chatCloudCopyDesc: 'عند التعطيل (الافتراضي): الخادم يمرر الرسائل فقط ويحذفها بعد 72 ساعة — تبقى على أجهزتكم. عند التفعيل: يحتفظ الخادم بنسخة كاملة.|Désactivé (défaut) : le serveur relaie seulement et purge après 72 h. Activé : le serveur conserve l\u2019historique.|Off (default): the server only relays and purges after 72h. On: the server keeps the history.',
  chatCloudCopyOn: 'تم تفعيل النسخة السحابية|Copie cloud activée|Cloud copy enabled',
  chatCloudCopyOff: 'تم تعطيل النسخة السحابية — سيُحذف التاريخ القديم من الخادم|Copie cloud désactivée|Cloud copy disabled',
  chatCloudCopyWarn: 'بدون تشفير طرف-إلى-طرف سيُخزَّن محتوى المحادثات على السحابة قابلاً للقراءة. يُنصح بتفعيل التشفير.|Sans E2EE, le contenu est stocké lisible sur le cloud. Activez le chiffrement.|Without E2EE, conversation content is stored readable on the cloud. Enable encryption.',
  chatE2eeDefaultTitle: 'تفعيل التشفير تلقائياً|E2EE par défaut|Enable E2EE by default',
  chatE2eeDefaultDesc: 'اقتراح التشفير عند إنشاء أي محادثة جديدة|Proposer le chiffrement pour toute nouvelle conversation|Propose encryption for every new conversation',
  chatSettingsReadonly: 'إعدادات الدردشة يغيرها مالك الوكالة أو المدير فقط|Seuls le propriétaire ou le gérant peuvent modifier ces paramètres|Only the owner or a manager can change chat settings',
  chatLimitsTitle: 'حدود الملفات (هذا الخادم)|Limites de fichiers (ce serveur)|File limits (this server)',
  chatLimitImages: 'صور|Images|Images',
  chatLimitAudio: 'صوت|Audio|Audio',
  chatLimitVideos: 'فيديو|Vidéo|Video',
  chatLimitFiles: 'ملفات|Fichiers|Files',
  chatLimitDaily: 'الحصة اليومية|Quota quotidien|Daily quota',
  chatLimitRetention: 'الاحتفاظ بالخادم|Rétention serveur|Server retention',
  chatRetentionLocal: 'محلي دائم (خادم الوكالة)|Permanent (serveur local)|Permanent (local server)',
  chatQuotaUsedToday: 'المستعمل اليوم|Utilisé aujourd\u2019hui|Used today',

  // ─── Admin plans editor ──
  adminSubAgencyChat: 'المحادثات الداخلية للوكالة|Messagerie interne de l\u2019agence|Internal agency chat',
  adminSubAgencyChatHint: 'تشغيل محرك الدردشة الداخلية (رسائل وملفات بين موظفي الوكالة) لهذه الخطة|Active le moteur de messagerie interne pour cette offre|Enable the internal chat engine (staff messaging + files) on this plan',
  adminSubAgencyChatShort: 'دردشة الموظفين|Messagerie interne|Staff chat',
} as const;

/** Split the `ar|fr|en` pipe strings into per-language partial dictionaries. */
export function splitAdditions07170ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const ar: Partial<Record<TranslationKeys, string>> = {};
  const fr: Partial<Record<TranslationKeys, string>> = {};
  const en: Partial<Record<TranslationKeys, string>> = {};
  for (const [key, value] of Object.entries(I18N_ADDITIONS_07170)) {
    const parts = String(value).split('|');
    ar[key as TranslationKeys] = parts[0];
    fr[key as TranslationKeys] = parts[1] ?? parts[0];
    en[key as TranslationKeys] = parts[2] ?? parts[0];
  }
  return { ar, fr, en };
}
