/**
 * 0.7.17 — Central API-error translation for all UI surfaces.
 *
 * The API (cloud + LAN mirror) returns English-only `error` strings. Every
 * component that surfaces `data.error` / `err.message` to a user MUST pass
 * it through `apiErrorText()` so Arabic/French users never see raw English.
 *
 * Rules:
 *  1. Already-Arabic text is returned untouched.
 *  2. Exact normalized match against the known-message table.
 *  3. Substring rules for parameterized families (plan limits, token errors…).
 *  4. Optional component fallback triple (contextual, already localized).
 *  5. Final generic localized fallback — raw English NEVER reaches the UI.
 *
 * Usage:
 *   import { apiErrorText } from '@/lib/api-error-i18n';
 *   toast.error(apiErrorText(data.error, lang));
 */

import type { Language } from '@/i18n';

type Triple = readonly [string, string, string]; // [ar, fr, en]

const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

// ─── known-message table (normalized: lowercase, punctuation stripped) ───
const MESSAGES: Record<string, Triple> = {
  // generic / transport
  'network error': ['خطأ في الاتصال بالشبكة — تحقق من اتصالك وحاول مجدداً', 'Erreur réseau — vérifiez votre connexion et réessayez', 'Network error — check your connection and try again'],
  'failed to fetch': ['تعذر الاتصال بالخادم', 'Impossible de contacter le serveur', 'Could not reach the server'],
  'internal server error': ['خطأ داخلي في الخادم — حاول مجدداً بعد قليل', 'Erreur interne du serveur — réessayez dans un instant', 'Internal server error — please try again shortly'],
  'operation failed': ['فشلت العملية — حاول مجدداً', "L'opération a échoué — réessayez", 'Operation failed — please try again'],
  'request timeout': ['انتهت مهلة الطلب', 'Délai de la requête dépassé', 'Request timed out'],
  'unknown error': ['خطأ غير معروف', 'Erreur inconnue', 'Unknown error'],
  'invalid json body': ['بيانات الطلب غير صالحة', 'Corps de requête invalide', 'Invalid request payload'],
  'invalid input': ['المدخلات غير صالحة', 'Entrées invalides', 'Invalid input'],
  'invalid payload': ['البيانات المرسلة غير صالحة', 'Charge utile invalide', 'Invalid payload'],
  'missing fields': ['حقول ناقصة — أكمل البيانات المطلوبة', 'Champs manquants — complétez les données requises', 'Missing fields — complete the required data'],

  // auth / session
  unauthorized: ['يجب تسجيل الدخول للمتابعة', 'Vous devez vous connecter pour continuer', 'You must sign in to continue'],
  'access denied': ['ليس لديك صلاحية للقيام بهذه العملية', "Vous n'avez pas les droits pour cette action", 'You are not allowed to perform this action'],
  'session expired': ['انتهت صلاحية الجلسة — سجّل الدخول من جديد', 'Session expirée — reconnectez-vous', 'Session expired — please sign in again'],
  'invalid credentials': ['بيانات الدخول غير صحيحة', 'Identifiants incorrects', 'Invalid credentials'],
  'user not found': ['الحساب غير موجود', 'Compte introuvable', 'Account not found'],
  'email already registered': ['البريد الإلكتروني مسجل مسبقاً', 'Cet e-mail est déjà enregistré', 'This email is already registered'],
  'username already taken': ['اسم المستخدم محجوز مسبقاً', "Ce nom d'utilisateur est déjà pris", 'This username is already taken'],
  'phone number already registered': ['رقم الهاتف مسجل مسبقاً', 'Ce numéro de téléphone est déjà enregistré', 'This phone number is already registered'],
  too_many_attempts: ['محاولات كثيرة — انتظر قليلاً ثم حاول مجدداً', 'Trop de tentatives — patientez puis réessayez', 'Too many attempts — wait a moment and try again'],
  verification_token_invalid: ['رمز التحقق غير صالح أو منتهي', 'Code de vérification invalide ou expiré', 'Verification code is invalid or expired'],
  no_pending_code: ['لا يوجد رمز تحقق مطلوب — اطلب رمزاً جديداً', 'Aucun code en attente — demandez-en un nouveau', 'No pending verification code — request a new one'],
  already_verified: ['الحساب موثّق مسبقاً', 'Compte déjà vérifié', 'Account already verified'],

  // entities
  'agency not found': ['الوكالة غير موجودة', 'Agence introuvable', 'Agency not found'],
  'no agency assigned': ['لا توجد وكالة مرتبطة بحسابك', 'Aucune agence associée à votre compte', 'No agency linked to your account'],
  'no agency found': ['لا توجد وكالة مرتبطة بحسابك', 'Aucune agence associée à votre compte', 'No agency linked to your account'],
  'no agency linked to this account': ['لا توجد وكالة مرتبطة بحسابك', 'Aucune agence associée à ce compte', 'No agency linked to this account'],
  'no agency associated with this account': ['لا توجد وكالة مرتبطة بحسابك', 'Aucune agence associée à ce compte', 'No agency associated with this account'],
  'no agency found for this user': ['لا توجد وكالة مرتبطة بهذا المستخدم', 'Aucune agence pour cet utilisateur', 'No agency found for this user'],
  'reservation not found': ['الحجز غير موجود أو تم إلغاؤه', 'Réservation introuvable ou annulée', 'Reservation not found or cancelled'],
  'device not found': ['الجهاز غير موجود', 'Appareil introuvable', 'Device not found'],
  'device not authenticated': ['الجهاز غير مُصادق — أعد الاقتران', 'Appareil non authentifié — réassociez-le', 'Device not authenticated — re-pair it'],
  'branch not found': ['الفرع غير موجود', 'Agence (branche) introuvable', 'Branch not found'],
  'counter not found': ['الشباك غير موجود', 'Guichet introuvable', 'Counter not found'],
  'queue not found': ['الطابور غير موجود', 'File d\u2019attente introuvable', 'Queue not found'],
  'service not found or inactive': ['الخدمة غير متاحة حالياً', 'Service indisponible actuellement', 'Service not available right now'],
  'file not found': ['الملف غير موجود', 'Fichier introuvable', 'File not found'],
  'backup not found': ['النسخة الاحتياطية غير موجودة', 'Sauvegarde introuvable', 'Backup not found'],

  // queues / counters
  'queue is full': ['الطابور ممتلئ — حاول لاحقاً', 'La file est pleine — réessayez plus tard', 'Queue is full — try again later'],
  'queue is paused': ['الطابور متوقف مؤقتاً الآن', 'La file est actuellement en pause', 'The queue is currently paused'],
  'queue is currently paused': ['الطابور متوقف مؤقتاً الآن', 'La file est actuellement en pause', 'The queue is currently paused'],
  'queue is currently closed': ['الوكالة مغلقة الآن — حاول في ساعات العمل', 'L\u2019agence est fermée — revenez aux heures d\u2019ouverture', 'The agency is closed — come back during opening hours'],
  counter_control_required: ['تحكم الشباك مطلوب قبل هذه العملية', 'Le contrôle du guichet est requis avant cette action', 'Counter control is required before this action'],

  // uploads / files
  too_large: ['الملف أكبر من الحد المسموح', 'Fichier trop volumineux', 'File exceeds the size limit'],
  invalid_file_type: ['نوع الملف غير مدعوم', 'Type de fichier non pris en charge', 'Unsupported file type'],
  'no file provided': ['لم يتم اختيار أي ملف', 'Aucun fichier fourni', 'No file provided'],
  'daily upload quota exceeded': ['تجاوزت الحصة اليومية للرفع — حاول غداً', 'Quota quotidien de téléversement dépassé — réessayez demain', 'Daily upload quota exceeded — try again tomorrow'],

  // devices / pairing
  'invalid path': ['مسار غير صالح', 'Chemin invalide', 'Invalid path'],
  'invalid storage path': ['مسار تخزين غير صالح', 'Chemin de stockage invalide', 'Invalid storage path'],
  'unable to identify client': ['تعذر التعرف على الجهاز الطالب', 'Impossible d\u2019identifier l\u2019appareil client', 'Could not identify the requesting device'],
  'ip required': ['عنوان IP مطلوب', 'Adresse IP requise', 'IP address required'],
  permission_denied: ['ليس لديك صلاحية للقيام بهذه العملية', "Vous n'avez pas les droits pour cette action", 'You are not allowed to perform this action'],
  forbidden_agency: ['هذه العملية خارج نطاق وكالتك', 'Action hors du périmètre de votre agence', 'This action is outside your agency scope'],
}

const SUBSTRINGS: [RegExp, Triple][] = [
  [/plan limit|plan_limit|not included in your plan|upgrade your (plan|subscription)/i, ['هذه الميزة غير مفعلة في خطتك الحالية', 'Cette fonctionnalité n\u2019est pas incluse dans votre offre actuelle', 'This feature is not included in your current plan']],
  [/subscription (expired|inactive)|expired subscription/i, ['انتهى اشتراكك — جدّده للمتابعة', 'Votre abonnement a expiré — renouvelez-le pour continuer', 'Your subscription has expired — renew it to continue']],
  [/already (exists|registered|taken|paired|in use)/i, ['هذه القيمة مستعملة مسبقاً', 'Cette valeur est déjà utilisée', 'This value is already in use']],
  [/required$/i, ['حقل مطلوب ناقص', 'Champ requis manquant', 'A required field is missing']],
  [/not found$/i, ['العنصر المطلوب غير موجود', 'Élément introuvable', 'The requested item was not found']],
  [/rate limit|too many requests/i, ['طلبات كثيرة — انتظر لحظة ثم أعد المحاولة', 'Trop de requêtes — patientez un instant puis réessayez', 'Too many requests — wait a moment and try again']],
  [/unauthorized|401/i, ['انتهت صلاحية الجلسة — سجّل الدخول من جديد', 'Session expirée — reconnectez-vous', 'Session expired — please sign in again']],
  [/forbidden|403|denied/i, ['ليس لديك صلاحية للقيام بهذه العملية', "Vous n'avez pas les droits pour cette action", 'You are not allowed to perform this action']],
  [/timeout|timed out|econn|enotfound|econnrefused|fetch failed/i, ['تعذر الاتصال بالخادم — تحقق من الشبكة وحاول مجدداً', 'Impossible de joindre le serveur — vérifiez le réseau puis réessayez', 'Could not reach the server — check your network and try again']],
  [/invalid|malformed|bad request|400/i, ['الطلب غير صالح', 'Requête invalide', 'Invalid request']],
];

const GENERIC: Triple = ['حدث خطأ غير متوقع — حاول مجدداً', 'Une erreur inattendue s\u2019est produite — réessayez', 'Something went wrong — please try again'];

function normalize(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, '')
    .replace(/\s+/g, ' ')
    .replace(/_/g, ' ')
    .trim();
}

/**
 * Translate a raw server/API error into the active UI language.
 * `fallback` may carry a component-specific localized triple used when the
 * raw message is unknown (keeps context without leaking English).
 */
export function apiErrorText(
  raw: string | null | undefined,
  lang: Language,
  fallback?: Triple,
): string {
  const idx = lang === 'ar' ? 0 : lang === 'fr' ? 1 : 2;
  const pick = (t: Triple) => t[idx];

  if (!raw || typeof raw !== 'string' || !raw.trim()) return pick(fallback ?? GENERIC);
  if (ARABIC_RE.test(raw)) return raw; // already Arabic — server mirrored copy

  const norm = normalize(raw);
  const exact = MESSAGES[norm] ?? MESSAGES[norm.replace(/\s+/g, '_')];
  if (exact) return pick(exact);
  for (const [re, triple] of SUBSTRINGS) {
    if (re.test(norm)) return pick(triple);
  }
  return pick(fallback ?? GENERIC);
}

/** Convenience: build an inline localized ternary from the active language. */
export function localizedText(lang: Language, ar: string, fr: string, en: string): string {
  return lang === 'ar' ? ar : lang === 'fr' ? fr : en;
}
