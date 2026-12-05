/**
 * BLASTI Environment Manager (0.6.156) — backend-only secure configuration
 * service for the platform's .env file(s).
 *
 * ARCHITECTURE (per the super-admin "Secure Environment Configuration Manager"
 * spec): the frontend NEVER touches the filesystem. This module is the only
 * reader/writer of the managed file, behind the SUPER_ADMIN router
 * (routes/env-manager.ts) with password confirmation + audit + backups.
 *
 * SECURITY CONTRACT (every line of code here obeys it):
 *   - NEVER return the complete .env contents. Only the registry + discovered
 *     variable NAMES, with secret values masked (first 2 … last 2) before any
 *     response leaves this module.
 *   - NEVER return an actual secret value to the frontend. Secrets are sent
 *     once (typed by the admin) and masked forever after.
 *   - NEVER execute shell commands. Filesystem writes: the managed .env file,
 *     its timestamped backups directory, nothing else. No arbitrary paths.
 *   - Variables that control this manager's own security (ENCRYPTION_KEY,
 *     DEPLOY_TOKEN) and SSH / private-key / keystore material are LOCKED:
 *     listed so the admin knows they exist, but never readable or editable
 *     here — they stay a server-side SSH-only concern.
 *   - Deleting a required core variable (DATABASE_URL, NEXTAUTH_SECRET) is
 *     blocked; dependency-checked.
 *   - Every mutating action (save / restore / restart) REQUIRES the acting
 *     super admin's password (verified against the scrypt hash) and creates a
 *     backup BEFORE writing, then writes an EnvChangeAudit row.
 *   - Applying changes returns WHICH services need a restart; an explicit,
 *     audited restart endpoint exists but process exit only happens when the
 *     supervisor explicitly allows it (BLASTI_ALLOW_PROCESS_RESTART=1).
 *
 * FILE TARGETS:
 *   api → BLASTI_ENV_FILE, else /opt/blasti/.env when present, else <repo>/.env
 *   web → <repo>/apps/web/.env.production (build-time values; changes require
 *         a REBUILD of the static export, flagged in every response)
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, copyFileSync, writeFileSync } from 'fs'
import path from 'path'
import net from 'net'
import { fileURLToPath } from 'url'
import { db } from '@blasti/db'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
/** apps/api/src/lib → repo root is 4 levels up. */
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..')

// ─── Registry ────────────────────────────────────────────────────────────────

export type EnvVarCategory = 'database' | 'auth' | 'email' | 'payments' | 'cloud' | 'messaging' | 'ai' | 'general' | 'custom' | 'security'

export const ENV_CATEGORY_LABELS: Record<EnvVarCategory, { en: string; fr: string; ar: string }> = {
  database: { en: 'Database', fr: 'Base de données', ar: 'قاعدة البيانات' },
  auth: { en: 'Authentication', fr: 'Authentification', ar: 'المصادقة' },
  email: { en: 'Email', fr: 'E-mail', ar: 'البريد الإلكتروني' },
  payments: { en: 'Payments', fr: 'Paiements', ar: 'الدفعات' },
  cloud: { en: 'Cloud', fr: 'Cloud', ar: 'السحابة' },
  messaging: { en: 'Messaging (SMS / WhatsApp)', fr: 'Messagerie (SMS / WhatsApp)', ar: 'المراسلة (SMS / واتساب)' },
  ai: { en: 'AI services (legacy env keys)', fr: 'Services IA (clés env historiques)', ar: 'خدمات الذكاء الاصطناعي (مفاتيح قديمة)' },
  general: { en: 'General / Server', fr: 'Général / Serveur', ar: 'عام / الخادم' },
  custom: { en: 'Custom variables', fr: 'Variables personnalisées', ar: 'متغيرات مخصصة' },
  security: { en: 'Security-sensitive (managed outside)', fr: 'Sécurité sensible (géré en dehors)', ar: 'أمان حساس (مُدار خارجيًا)' },
}

export type EnvValidation = 'url-postgres' | 'url-file' | 'url-any' | 'port' | 'int' | 'bool' | 'mode' | 'nonempty' | 'comma-list'

export interface EnvVarSpec {
  key: string
  category: EnvVarCategory
  description: { en: string; fr: string; ar: string }
  /** Masked in every response — never returned in full. */
  secret: boolean
  /** Deleting is blocked (core variable). */
  required?: boolean
  /** Security-critical: listed but NEVER readable or editable here. */
  locked?: boolean
  /** Which service must restart (or rebuild) after a change. */
  restart?: 'api' | 'web' | 'api+web'
  validation?: EnvValidation
  multiline?: boolean
  example?: string
}

const t = (en: string, fr: string, ar: string) => ({ en, fr, ar })

export const ENV_VARIABLE_REGISTRY: EnvVarSpec[] = [
  // ── Database ──
  {
    key: 'DATABASE_URL', category: 'database', description: t('PostgreSQL connection string used by the API + Prisma. Contains the DB password — masked.', 'Chaîne de connexion PostgreSQL utilisée par l’API + Prisma. Contient le mot de passe — masquée.', 'سلسلة اتصال PostgreSQL المستخدمة من API و Prisma. تحتوي كلمة مرور قاعدة البيانات — مُقنّعة.'),
    secret: true, required: true, restart: 'api', validation: 'url-postgres',
  },
  {
    key: 'DIRECT_URL', category: 'database', description: t('Optional direct (non-pooled) connection for Prisma migrations.', 'Connexion directe (sans pool) optionnelle pour les migrations Prisma.', 'اتصال مباشر اختياري (بدون تجمع) لترحيلات Prisma.'),
    secret: true, restart: 'api', validation: 'url-postgres',
  },
  {
    key: 'DB_POOL_MAX', category: 'database', description: t('Max Prisma connection pool size (default 10).', 'Taille maximale du pool de connexions Prisma (défaut 10).', 'الحد الأقصى لحجم تجمع اتصالات Prisma (الافتراضي 10).'),
    secret: false, restart: 'api', validation: 'int',
  },
  // ── Authentication ──
  {
    key: 'NEXTAUTH_SECRET', category: 'auth', description: t('JWT signing secret for every session. Rotating it logs EVERYONE out.', 'Secret de signature JWT pour toutes les sessions. Le faire pivoter déconnecte TOUT LE MONDE.', 'سر توقيع JWT لكل الجلسات. تدويره يُخرج جميع المستخدمين.'),
    secret: true, required: true, restart: 'api',
  },
  {
    key: 'INTERNAL_SECRET', category: 'auth', description: t('Secret for internal API-to-API calls (web ↔ api).', 'Secret pour les appels internes API-à-API (web ↔ api).', 'سر الاتصالات الداخلية بين الخدمات (web ↔ api).'),
    secret: true, restart: 'api+web',
  },
  {
    key: 'QR_HMAC_SECRET', category: 'auth', description: t('HMAC secret for QR code token signing (defaults to NEXTAUTH_SECRET).', 'Secret HMAC pour la signature des jetons QR (défaut NEXTAUTH_SECRET).', 'سر HMAC لتوقيع رموز QR (افتراضي NEXTAUTH_SECRET).'),
    secret: true, restart: 'api',
  },
  {
    key: 'PASSWORD_SALT', category: 'auth', description: t('Salt used by payment-related password operations.', 'Sel utilisé par les opérations de mot de passe liées aux paiements.', 'ملح يُستخدم في عمليات كلمة المرور المتعلقة بالدفع.'),
    secret: true, restart: 'api',
  },
  {
    key: 'ENCRYPTION_KEY', category: 'auth', description: t('Encrypts every stored API key (AI manager, providers). LOCKED — rotating it here would break decryption of all stored secrets; rotate via SSH with a migration.', 'Chiffre toutes les clés API stockées. VERROUILLÉ — le faire pivoter ici casserait le déchiffrement de tous les secrets stockés ; rotation via SSH avec migration.', 'يُشفّر كل مفاتيح API المخزنة. مُقفل — تدويره هنا يكسر فك تشفير كل الأسرار المخزنة؛ التدوير عبر SSH مع ترحيل.'),
    secret: true, locked: true, restart: 'api',
  },
  {
    key: 'CRON_SECRET', category: 'auth', description: t('Bearer token securing the /api/cron endpoints.', 'Jeton Bearer qui sécurise les endpoints /api/cron.', 'رمز Bearer الذي يؤمّن نقاط /api/cron.'),
    secret: true, restart: 'api',
  },
  // ── Email ──
  {
    key: 'RESEND_API_KEY', category: 'email', description: t('Resend API key (email channel fallback when the DB provider is unset).', 'Clé API Resend (canal e-mail, repli quand le fournisseur n’est pas défini en base).', 'مفتاح Resend (قناة البريد كبديل عندما لا يُضبط المزود في قاعدة البيانات).'),
    secret: true, restart: 'api',
  },
  {
    key: 'SMTP_HOST', category: 'email', description: t('SMTP server host (fallback email path).', 'Hôte du serveur SMTP (chemin e-mail de repli).', 'مضيف خادم SMTP (مسار البريد البديل).'),
    secret: false, restart: 'api',
  },
  {
    key: 'SMTP_PORT', category: 'email', description: t('SMTP server port (587 / 465).', 'Port du serveur SMTP (587 / 465).', 'منفذ خادم SMTP (587 / 465).'),
    secret: false, restart: 'api', validation: 'port',
  },
  {
    key: 'SMTP_USER', category: 'email', description: t('SMTP username.', 'Nom d’utilisateur SMTP.', 'اسم مستخدم SMTP.'),
    secret: false, restart: 'api',
  },
  {
    key: 'SMTP_PASSWORD', category: 'email', description: t('SMTP password — masked.', 'Mot de passe SMTP — masqué.', 'كلمة مرور SMTP — مُقنّعة.'),
    secret: true, restart: 'api',
  },
  {
    key: 'SMTP_FROM', category: 'email', description: t('From address for outgoing emails (e.g. BLASTI <no-reply@…>).', 'Adresse d’expédition des e-mails (ex. BLASTI <no-reply@…>).', 'عنوان الإرسال للرسائل الصادرة (مثل BLASTI <no-reply@…>).'),
    secret: false, restart: 'api',
  },
  // ── Payments ──
  {
    key: 'CHARGILY_SECRET_KEY', category: 'payments', description: t('Chargily Pay secret key (env fallback; the Payment Center in Platform Settings is the primary store).', 'Clé secrète Chargily Pay (repli env ; le Centre de paiement des réglages est le stockage principal).', 'مفتاح Chargily Pay السري (بديل env؛ مركز الدفع في الإعدادات هو المخزن الأساسي).'),
    secret: true, restart: 'api',
  },
  {
    key: 'CHARGILY_MODE', category: 'payments', description: t('Chargily mode: "test" or "live".', 'Mode Chargily : « test » ou « live ».', 'وضع Chargily: « test » أو « live ».'),
    secret: false, restart: 'api', validation: 'mode',
  },
  // ── Messaging ──
  {
    key: 'ESMS_AFRICA_API_KEY', category: 'messaging', description: t('eSMS Africa bearer key (SMS channel fallback).', 'Clé eSMS Africa (canal SMS de repli).', 'مفتاح eSMS Africa (قناة SMS البديلة).'),
    secret: true, restart: 'api',
  },
  {
    key: 'WHATSAPP_ACCESS_TOKEN', category: 'messaging', description: t('Meta permanent system-user token (WhatsApp channel fallback).', 'Jeton Meta permanent (canal WhatsApp de repli).', 'رمز Meta الدائم (قناة واتساب البديلة).'),
    secret: true, restart: 'api',
  },
  {
    key: 'SMS_API_URL', category: 'messaging', description: t('Generic SMS gateway URL.', 'URL générique de passerelle SMS.', 'رابط بوابة SMS عامة.'),
    secret: false, restart: 'api', validation: 'url-any',
  },
  {
    key: 'SMS_API_KEY', category: 'messaging', description: t('Generic SMS gateway key — masked.', 'Clé de passerelle SMS générique — masquée.', 'مفتاح بوابة SMS عامة — مُقنّع.'),
    secret: true, restart: 'api',
  },
  // ── Cloud ──
  {
    key: 'CLOUD_DATABASE_URL', category: 'cloud', description: t('Cloud PostgreSQL URL (remote replica / cloud deployment).', 'URL PostgreSQL cloud (réplique distante / déploiement cloud).', 'رابط PostgreSQL السحابي (نسخة عن بُعد / نشر سحابي).'),
    secret: true, restart: 'api', validation: 'url-postgres',
  },
  {
    key: 'FIREBASE_SERVICE_ACCOUNT_JSON', category: 'cloud', description: t('Firebase service account JSON (FCM push) on ONE line.', 'JSON du compte de service Firebase (push FCM) sur UNE ligne.', 'ملف JSON لحساب خدمة Firebase (إشعارات FCM) في سطر واحد.'),
    secret: true, restart: 'api', multiline: true,
  },
  {
    key: 'FIREBASE_SERVICE_ACCOUNT_PATH', category: 'cloud', description: t('Filesystem path to the Firebase service-account JSON file.', 'Chemin du fichier JSON du compte de service Firebase.', 'مسار ملف JSON لحساب خدمة Firebase.'),
    secret: false, restart: 'api',
  },
  // ── AI (legacy env fallbacks — the AI Services Manager DB keys are primary) ──
  {
    key: 'ZAI_API_KEY', category: 'ai', description: t('Legacy Z.ai GLM key fallback — the AI Services Manager registry is the primary store.', 'Clé Z.ai GLM historique — le registre du Gestionnaire de services IA est prioritaire.', 'مفتاح Z.ai قديم — سجل مدير خدمات الذكاء الاصطناعي هو الأساس.'),
    secret: true, restart: 'api',
  },
  {
    key: 'OPENAI_API_KEY', category: 'ai', description: t('Legacy OpenAI key fallback — the AI Services Manager registry is the primary store.', 'Clé OpenAI historique — le registre du Gestionnaire de services IA est prioritaire.', 'مفتاح OpenAI قديم — سجل مدير خدمات الذكاء الاصطناعي هو الأساس.'),
    secret: true, restart: 'api',
  },
  // ── General / Server ──
  {
    key: 'NODE_ENV', category: 'general', description: t('Runtime mode (development / production). LOCKED — flipping it here would change the running instance mid-flight; set it in the deployment unit.', 'Mode d’exécution (development / production). VERROUILLÉ — le changer ici modifierait l’instance en cours ; à définir dans l’unité de déploiement.', 'وضع التشغيل (development / production). مُقفل — تغييره هنا يُغيّر النسخة الجارية؛ يُضبط في وحدة النشر.'),
    secret: false, locked: true, restart: 'api',
  },
  {
    key: 'API_PORT', category: 'general', description: t('Port the API server listens on (default 3003).', 'Port d’écoute du serveur API (défaut 3003).', 'منفذ استماع خادم API (الافتراضي 3003).'),
    secret: false, restart: 'api', validation: 'port',
  },
  {
    key: 'CORS_ORIGIN', category: 'general', description: t('Allowed CORS origin (development: "*", production: your https:// domain).', 'Origine CORS autorisée (développement : « * », production : votre domaine https://).', 'أصل CORS المسموح (تطوير: « *»، إنتاج: نطاقك https://).'),
    secret: false, restart: 'api',
  },
  {
    key: 'ALLOWED_ORIGINS', category: 'general', description: t('Comma-separated origins for Socket.IO realtime.', 'Origines séparées par des virgules pour Socket.IO.', 'أصول مفصولة بفواصل لـ Socket.IO.'),
    secret: false, restart: 'api', validation: 'comma-list',
  },
  {
    key: 'PUBLIC_BASE_URL', category: 'general', description: t('Public origin of THIS API (renders webhook URLs shown to providers).', 'Origine publique de CET API (génère les URLs de webhook montrées aux fournisseurs).', 'الأصل العام لهذا الـ API (يُنشئ روابط الويب هوك لل مزودين).'),
    secret: false, restart: 'api', validation: 'url-any',
  },
  {
    key: 'BLASTI_LOG_DIR', category: 'general', description: t('Directory where client log uploads are filed.', 'Répertoire des journaux clients uploadés.', 'مجلد حفظ سجلات العملاء المرفوعة.'),
    secret: false, restart: 'api',
  },
]

/** Variables this manager must NEVER touch (its own security / server secrets). */
const FORBIDDEN_RE = /(^|_)(SSH|PRIVATE[_-]?KEY|KEYSTORE|SIGNING|DEPLOY[_-]?TOKEN|ENCRYPTION[_-]?KEY|SUDO|ROOT)($|_)/i

/** Env names likely to hold secret material (used for discovered/custom vars). */
const SECRETISH_RE = /(SECRET|TOKEN|PASSWORD|PASS|KEY|SALT|CREDENTIAL)/i

export function envVarSpecOf(key: string): EnvVarSpec | undefined {
  return ENV_VARIABLE_REGISTRY.find((v) => v.key === key)
}

// ─── Managed files ───────────────────────────────────────────────────────────

export type EnvScope = 'api' | 'web'

export interface ManagedFile {
  scope: EnvScope
  path: string
  exists: boolean
  /** web values are baked into the static export at build time. */
  requiresRebuild: boolean
}

export function resolveManagedFile(scope: EnvScope): ManagedFile {
  if (scope === 'web') {
    const p = path.join(REPO_ROOT, 'apps', 'web', '.env.production')
    return { scope, path: p, exists: existsSync(p), requiresRebuild: true }
  }
  const candidates = [
    process.env.BLASTI_ENV_FILE,
    '/opt/blasti/.env',
    path.join(REPO_ROOT, '.env'),
  ].filter((p): p is string => Boolean(p))
  const found = candidates.find((p) => existsSync(p)) || candidates[candidates.length - 1]
  return { scope, path: found, exists: existsSync(found), requiresRebuild: false }
}

function backupsDir(file: ManagedFile): string {
  return path.join(path.dirname(file.path), '.env-backups')
}

const BACKUP_NAME_RE = /^\.env\.bak-\d{4}-\d{2}-\d{2}-\d{6}$/
const BACKUP_KEEP = 20

// ─── Parsing / serialization (comment & order preserving) ────────────────────

interface EnvLine {
  kind: 'pair' | 'comment' | 'blank' | 'raw'
  raw: string
  key?: string
  value?: string
  quoted?: boolean
}

const PAIR_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/

function parseEnvFile(text: string): EnvLine[] {
  const lines: EnvLine[] = []
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const match = PAIR_RE.exec(rawLine)
    if (!match) {
      lines.push({ kind: rawLine.trim() === '' ? 'blank' : 'comment', raw: rawLine })
      continue
    }
    const [, key, rest] = match
    let value = rest
    let quoted = false
    const dq = /^"(.*)"\s*(?:#.*)?$/.exec(rest)
    const sq = /^'(.*)'\s*(?:#.*)?$/.exec(rest)
    if (dq) {
      value = dq[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      quoted = true
    } else if (sq) {
      value = sq[1]
      quoted = true
    } else {
      const inline = /(?:^|\s)#.*$/.exec(value)
      if (inline) value = value.slice(0, inline.index).trimEnd()
    }
    lines.push({ kind: 'pair', raw: rawLine, key, value, quoted })
  }
  return lines
}

function quoteEnvValue(value: string): string {
  if (/^[\w@+./:\-]*$/.test(value) && value.length > 0) return value
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function serializeEnvLines(lines: EnvLine[]): string {
  return lines.map((l) => (l.kind === 'pair' ? `${l.key}=${quoteEnvValue(l.value || '')}` : l.raw)).join('\n').replace(/\s*$/, '') + '\n'
}

function currentValueMap(lines: EnvLine[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const line of lines) if (line.kind === 'pair' && line.key) map.set(line.key, line.value || '')
  return map
}

// ─── Masking (the ONLY form of secret that ever leaves this module) ──────────

export function maskEnvValue(value: string): string {
  const v = String(value || '')
  if (v.length <= 6) return '••••••'
  return `${v.slice(0, 2)}••••••••${v.slice(-2)}`
}

function displayValue(specSecret: boolean, value: string): { value?: string; maskedValue?: string } {
  if (!specSecret) return { value }
  return { maskedValue: maskEnvValue(value) }
}

// ─── Validation ──────────────────────────────────────────────────────────────

export function validateEnvValue(spec: { validation?: EnvValidation; multiline?: boolean } | undefined, key: string, value: string): { ok: boolean; message?: string } {
  const v = String(value || '').trim()
  if (!v) return { ok: true } // empty = unset (allowed unless required-delete rule applies elsewhere)
  if (!spec?.multiline && /[\r\n]/.test(value)) return { ok: false, message: `${key}: multi-line values are not allowed for this variable` }
  switch (spec?.validation) {
    case 'url-postgres':
      if (!/^postgres(ql)?:\/\//i.test(v) && !/^file:/i.test(v)) return { ok: false, message: `${key}: must start with postgresql:// (or file: for the local dev engine)` }
      break
    case 'url-file':
      break // path — anything goes
    case 'url-any':
      if (!/^https?:\/\//i.test(v)) return { ok: false, message: `${key}: must start with http:// or https://` }
      break
    case 'port': {
      const n = Number(v)
      if (!Number.isInteger(n) || n < 1 || n > 65535) return { ok: false, message: `${key}: must be a valid port (1-65535)` }
      break
    }
    case 'int': {
      const n = Number(v)
      if (!Number.isInteger(n) || n < 0) return { ok: false, message: `${key}: must be a non-negative integer` }
      break
    }
    case 'bool':
      if (!/^(true|false|1|0|yes|no)$/i.test(v)) return { ok: false, message: `${key}: must be true/false` }
      break
    case 'mode':
      if (!/^(test|live)$/i.test(v)) return { ok: false, message: `${key}: must be "test" or "live"` }
      break
    case 'comma-list':
      if (/,$/.test(v.trim())) return { ok: false, message: `${key}: comma-separated list must not end with a comma` }
      break
    default:
      break
  }
  return { ok: true }
}

// ─── Config view (the ONLY shape the API returns) ────────────────────────────

export interface ManagedVarView {
  key: string
  category: EnvVarCategory
  description?: { en: string; fr: string; ar: string }
  secret: boolean
  locked: boolean
  required: boolean
  deletable: boolean
  restart?: 'api' | 'web' | 'api+web'
  validation?: EnvValidation
  multiline?: boolean
  example?: string
  present: boolean
  /** Non-secret current value (secrets NEVER leave here in full). */
  value?: string
  /** Masked form for secrets. */
  maskedValue?: string
  /** Why a discovered variable is locked (security-sensitive material). */
  lockedReason?: string
}

export interface ManagedConfigView {
  file: ManagedFile
  categories: Array<{ id: EnvVarCategory; label: { en: string; fr: string; ar: string } }>
  variables: ManagedVarView[]
  /** Count of variables found in the file but not in the registry. */
  customCount: number
  auditTotal: number
}

function readManagedLines(file: ManagedFile): EnvLine[] {
  if (!file.exists) return []
  return parseEnvFile(readFileSync(file.path, 'utf8'))
}

export function readManagedConfig(scope: EnvScope): ManagedConfigView {
  const file = resolveManagedFile(scope)
  const values = currentValueMap(readManagedLines(file))
  const variables: ManagedVarView[] = ENV_VARIABLE_REGISTRY.map((spec) => {
    const present = values.has(spec.key)
    const raw = present ? values.get(spec.key) || '' : ''
    return {
      key: spec.key,
      category: spec.category,
      description: spec.description,
      secret: spec.secret,
      locked: Boolean(spec.locked) || FORBIDDEN_RE.test(spec.key),
      required: Boolean(spec.required),
      deletable: !spec.required && !spec.locked,
      restart: spec.restart,
      validation: spec.validation,
      multiline: spec.multiline,
      example: spec.example,
      present,
      ...(present && !spec.locked ? displayValue(spec.secret, raw) : {}),
      ...(present && spec.locked ? { lockedReason: 'security-sensitive — managed on the server (SSH only)' } : {}),
    }
  })
  // Discovered variables absent from the registry (not the file contents —
  // only NAMES + masked display, never the raw file).
  let customCount = 0
  for (const [key, value] of values) {
    if (envVarSpecOf(key)) continue
    customCount += 1
    const forbidden = FORBIDDEN_RE.test(key)
    variables.push({
      key,
      category: forbidden ? 'security' : 'custom',
      secret: SECRETISH_RE.test(key),
      locked: forbidden,
      required: false,
      deletable: !forbidden,
      present: true,
      ...(forbidden ? { lockedReason: 'SSH / private-key / deployment material — edit on the server via SSH only' } : displayValue(SECRETISH_RE.test(key), value)),
    })
  }
  const categories = Object.entries(ENV_CATEGORY_LABELS)
    .map(([id, label]) => ({ id: id as EnvVarCategory, label }))
    .filter((c) => variables.some((v) => v.category === c.id))
  return { file, categories, variables, customCount, auditTotal: 0 }
}

// ─── Backups ─────────────────────────────────────────────────────────────────

function timestampToken(d = new Date()): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

export interface EnvBackupMeta {
  file: string
  sizeBytes: number
  createdAt: string
}

export function createBackup(file: ManagedFile): EnvBackupMeta | null {
  if (!file.exists) return null
  const dir = backupsDir(file)
  mkdirSync(dir, { recursive: true })
  const name = `.env.bak-${timestampToken()}`
  copyFileSync(file.path, path.join(dir, name))
  // Keep only the newest BACKUP_KEEP backups.
  const all = listBackups(file)
  for (const old of all.slice(BACKUP_KEEP)) {
    try { unlinkSync(path.join(dir, old.file)) } catch { /* already gone */ }
  }
  return { file: name, sizeBytes: statSync(path.join(dir, name)).size, createdAt: new Date().toISOString() }
}

export function listBackups(file: ManagedFile): EnvBackupMeta[] {
  const dir = backupsDir(file)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((n) => BACKUP_NAME_RE.test(n))
    .map((name) => {
      const st = statSync(path.join(dir, name))
      return { file: name, sizeBytes: st.size, createdAt: st.mtime.toISOString() }
    })
    .sort((a, b) => b.file.localeCompare(a.file))
}

/** Variable-level diff between a backup and the current file (values masked). */
export interface BackupDiffRow {
  key: string
  inBackup: boolean
  inCurrent: boolean
  changed: boolean
  backupMasked?: string
  currentMasked?: string
}

export function diffBackup(file: ManagedFile, backupName: string): BackupDiffRow[] {
  if (!BACKUP_NAME_RE.test(backupName)) throw new Error('invalid backup file name')
  const dir = backupsDir(file)
  const target = path.join(dir, backupName)
  if (!existsSync(target)) throw new Error('backup not found')
  const current = currentValueMap(readManagedLines(file))
  const backup = currentValueMap(parseEnvFile(readFileSync(target, 'utf8')))
  const rows: BackupDiffRow[] = []
  const keys = Array.from(new Set([...backup.keys(), ...current.keys()])).sort()
  for (const key of keys) {
    const spec = envVarSpecOf(key)
    const secret = spec?.secret ?? SECRETISH_RE.test(key)
    const bv = backup.get(key)
    const cv = current.get(key)
    const changed = bv !== cv
    rows.push({
      key,
      inBackup: bv !== undefined,
      inCurrent: cv !== undefined,
      changed,
      ...(changed && bv !== undefined ? (secret ? { backupMasked: maskEnvValue(bv) } : { backupMasked: bv }) : {}),
      ...(changed && cv !== undefined ? (secret ? { currentMasked: maskEnvValue(cv) } : { currentMasked: cv }) : {}),
    })
  }
  return rows
}

// ─── Apply changes ───────────────────────────────────────────────────────────

export interface EnvChange {
  key: string
  action: 'set' | 'delete'
  value?: string
}

export interface ApplyResult {
  applied: Array<{ key: string; action: 'set' | 'delete'; oldMasked?: string; newMasked?: string }>
  restart: { api: boolean; web: boolean }
  requiresRebuild: boolean
  backupFile: string | null
}

export function applyChanges(scope: EnvScope, changes: EnvChange[]): ApplyResult {
  const file = resolveManagedFile(scope)
  if (!file.exists) {
    // First write creates the file (backup skipped — nothing to back up yet).
    mkdirSync(path.dirname(file.path), { recursive: true })
  }
  const lines = file.exists ? readManagedLines(file) : []
  const values = currentValueMap(lines)
  const applied: ApplyResult['applied'] = []

  for (const change of changes) {
    const key = String(change.key || '').trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid variable name: ${key}`)
    const spec = envVarSpecOf(key)
    const forbidden = (spec?.locked ?? false) || FORBIDDEN_RE.test(key)
    if (forbidden) throw new Error(`${key} is security-sensitive and cannot be edited here (SSH only)`)
    const isRegistryRequired = Boolean(spec?.required)
    if (change.action === 'delete') {
      if (isRegistryRequired) throw new Error(`${key} is a required core variable and cannot be deleted`)
      if (!values.has(key)) continue
      const oldMasked = spec?.secret || SECRETISH_RE.test(key) ? maskEnvValue(values.get(key) || '') : (values.get(key) || '')
      values.delete(key)
      applied.push({ key, action: 'delete', oldMasked })
      continue
    }
    // set
    const value = String(change.value ?? '')
    const validation = validateEnvValue(spec, key, value)
    if (!validation.ok) throw new Error(validation.message)
    const oldRaw = values.get(key) || ''
    const secret = spec?.secret ?? SECRETISH_RE.test(key)
    const oldMasked = values.has(key) ? (secret ? maskEnvValue(oldRaw) : oldRaw) : undefined
    const newMasked = secret ? maskEnvValue(value) : value
    if (values.has(key) && oldRaw === value) continue // no-op
    values.set(key, value)
    applied.push({ key, action: 'set', ...(oldMasked !== undefined ? { oldMasked } : {}), newMasked })
  }

  // Backup BEFORE writing (only when a file already exists).
  const backup = file.exists ? createBackup(file) : null

  // Rebuild the ordered line list: update existing pairs in place, append
  // new ones at the end under a managed comment.
  const newKeys = new Set(applied.filter((a) => a.action === 'set').map((a) => a.key))
  const deletedKeys = new Set(applied.filter((a) => a.action === 'delete').map((a) => a.key))
  const rebuilt: EnvLine[] = []
  for (const line of lines) {
    if (line.kind === 'pair' && line.key && (newKeys.has(line.key) || deletedKeys.has(line.key))) {
      if (deletedKeys.has(line.key)) continue // drop the pair (comment lines stay)
      rebuilt.push({ kind: 'pair', raw: line.raw, key: line.key, value: values.get(line.key) || '' })
      continue
    }
    rebuilt.push(line)
  }
  const appended = [...newKeys].filter((k) => !lines.some((l) => l.kind === 'pair' && l.key === k))
  if (appended.length > 0) {
    if (rebuilt.length > 0 && rebuilt[rebuilt.length - 1].kind !== 'blank') rebuilt.push({ kind: 'blank', raw: '' })
    rebuilt.push({ kind: 'comment', raw: '# ── added via Environment Manager (super admin) ──' })
    for (const key of appended) rebuilt.push({ kind: 'pair', raw: `${key}=`, key, value: values.get(key) || '' })
  }
  writeFileSyncStrict(file.path, serializeEnvLines(rebuilt))

  // Which services need a restart / rebuild?
  let restartApi = false
  let restartWeb = file.requiresRebuild && applied.length > 0
  for (const change of changes) {
    const spec = envVarSpecOf(change.key)
    const r = spec?.restart
    if (r === 'api' || r === 'api+web') restartApi = true
    if (r === 'web' || r === 'api+web') restartWeb = true
    if (!spec) restartApi = true // custom variable — assume the API reads it
  }
  return { applied, restart: { api: restartApi, web: restartWeb }, requiresRebuild: file.requiresRebuild, backupFile: backup?.file ?? null }
}

function writeFileSyncStrict(target: string, text: string): void {
  // Atomic-enough write: temp file + rename into place, owner-only perms.
  const tmp = `${target}.tmp-envmgr`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, target)
}

// ─── Restore ─────────────────────────────────────────────────────────────────

export function restoreBackup(scope: EnvScope, backupName: string): ApplyResult['applied'] {
  const file = resolveManagedFile(scope)
  if (!BACKUP_NAME_RE.test(backupName)) throw new Error('invalid backup file name')
  const dir = backupsDir(file)
  const target = path.join(dir, backupName)
  if (!existsSync(target)) throw new Error('backup not found')
  // Capture the CURRENT state BEFORE anything is written.
  const before = file.exists ? currentValueMap(readManagedLines(file)) : new Map<string, string>()
  if (file.exists) createBackup(file) // back up the CURRENT state first
  const restoredText = readFileSync(target, 'utf8')
  const restoredValues = currentValueMap(parseEnvFile(restoredText))
  writeFileSyncStrict(file.path, restoredText)
  // Report what changed (masked).
  return Array.from(new Set([...restoredValues.keys(), ...before.keys()])).sort().map((key) => {
    const spec = envVarSpecOf(key)
    const secret = spec?.secret ?? SECRETISH_RE.test(key)
    const bv = restoredValues.get(key)
    const cv = before.get(key)
    if (cv === undefined && bv !== undefined) return { key, action: 'set' as const, newMasked: secret ? maskEnvValue(bv) : bv }
    if (cv !== undefined && bv === undefined) return { key, action: 'delete' as const, oldMasked: secret ? maskEnvValue(cv) : cv }
    if (bv !== cv && bv !== undefined && cv !== undefined) {
      return { key, action: 'set' as const, oldMasked: secret ? maskEnvValue(cv) : cv, newMasked: secret ? maskEnvValue(bv) : bv }
    }
    return { key, action: 'set' as const } // unchanged — harmless filler
  })
}

// ─── Connectivity tests (database / email / payments) ────────────────────────

export type EnvTestTarget = 'database' | 'email' | 'payments'

export interface EnvTestResult {
  ok: boolean
  message: string
  target: EnvTestTarget
}

function tcpProbe(host: string, port: number, timeoutMs = 5000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port })
    const done = (ok: boolean) => {
      try { socket.destroy() } catch { /* already closed */ }
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.on('connect', () => done(true))
    socket.on('timeout', () => done(false))
    socket.on('error', () => done(false))
  })
}

/** Live test using the PENDING values (form) falling back to the managed file. */
export async function runEnvTest(scope: EnvScope, target: EnvTestTarget, overrides?: Record<string, string>): Promise<EnvTestResult> {
  const file = resolveManagedFile(scope)
  const stored = currentValueMap(readManagedLines(file))
  const pick = (key: string): string => {
    const ov = String(overrides?.[key] ?? '').trim()
    if (ov) return ov
    return stored.get(key) || ''
  }
  try {
    if (target === 'database') {
      const url = pick('DATABASE_URL') || process.env.DATABASE_URL || ''
      if (!url) return { ok: false, target, message: 'DATABASE_URL is not set' }
      if (/^file:/i.test(url)) {
        const dbPath = url.slice('file:'.length).trim()
        const ok = existsSync(dbPath)
        return { ok, target, message: ok ? `SQLite-style file exists: ${dbPath}` : `file not found: ${dbPath}` }
      }
      const parsed = new URL(url)
      const host = parsed.hostname
      const port = Number(parsed.port || 5432)
      const reachable = await tcpProbe(host, port)
      return {
        ok: reachable,
        target,
        message: reachable
          ? `PostgreSQL host reachable at ${host}:${port} (credentials not verified — a full connection test runs on API restart)`
          : `could NOT reach ${host}:${port} within 5s`,
      }
    }
    if (target === 'email') {
      const resendKey = pick('RESEND_API_KEY')
      if (resendKey) {
        const res = await fetch('https://api.resend.com/domains', {
          headers: { Authorization: `Bearer ${resendKey}` },
          signal: AbortSignal.timeout(8000),
        })
        return {
          ok: res.ok,
          target,
          message: res.ok ? 'Resend key accepted (domains endpoint replied)' : `Resend rejected the key (HTTP ${res.status})`,
        }
      }
      const host = pick('SMTP_HOST')
      const port = Number(pick('SMTP_PORT') || 0)
      if (host && port > 0) {
        const reachable = await tcpProbe(host, port)
        return { ok: reachable, target, message: reachable ? `SMTP host reachable at ${host}:${port}` : `could NOT reach ${host}:${port} within 5s` }
      }
      return { ok: false, target, message: 'no email configuration to test — set RESEND_API_KEY or SMTP_HOST/SMTP_PORT first' }
    }
    // payments — Chargily
    const key = pick('CHARGILY_SECRET_KEY')
    if (!key) return { ok: false, target: 'payments', message: 'CHARGILY_SECRET_KEY is not set (the Payment Center in Platform Settings may hold the primary keys)' }
    const mode = /^(live)$/i.test(pick('CHARGILY_MODE')) ? 'live' : 'test'
    const res = await fetch(`https://pay.chargily.net/${mode}/api/v1/balance`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    })
    return {
      ok: res.ok,
      target: 'payments',
      message: res.ok ? `Chargily ${mode} key accepted (balance endpoint replied)` : `Chargily rejected the key (HTTP ${res.status} on ${mode})`,
    }
  } catch (error) {
    return { ok: false, target, message: (error as Error)?.message || 'test failed' }
  }
}

// ─── Audit trail ─────────────────────────────────────────────────────────────

export interface EnvAuditEntry {
  actorId: string
  actorName: string
  action: 'save' | 'restore' | 'test' | 'restart'
  variables: Array<{ key: string; change?: string; oldMasked?: string; newMasked?: string }>
  success: boolean
  detail?: string
}

export async function logEnvAction(entry: EnvAuditEntry): Promise<void> {
  try {
    await db.envChangeAudit.create({
      data: {
        actorId: entry.actorId,
        actorName: entry.actorName.slice(0, 120),
        action: entry.action,
        variables: JSON.stringify(entry.variables).slice(0, 60000),
        success: entry.success,
        detail: entry.detail?.slice(0, 1000),
      },
    })
  } catch {
    // audit write must never break the action itself; boot seeds the table via db push
  }
}

export async function listEnvAudit(limit = 50) {
  return db.envChangeAudit.findMany({ orderBy: { createdAt: 'desc' }, take: Math.min(Math.max(limit, 1), 200) })
}

// ─── Restart policy ──────────────────────────────────────────────────────────

/**
 * Controlled restart: when the process supervisor explicitly allows it
 * (BLASTI_ALLOW_PROCESS_RESTART=1) the API schedules its own exit (the
 * supervisor — pm2/systemd/daemon-start.sh — brings it back with the NEW env).
 * Otherwise the caller gets the exact commands instead of a blind kill.
 */
export function restartAllowed(): boolean {
  return process.env.BLASTI_ALLOW_PROCESS_RESTART === '1'
}

export function restartInstructions(service: 'api' | 'web'): string {
  if (service === 'api') {
    return restartAllowed()
      ? 'the API process will exit and its supervisor restarts it with the new environment'
      : 'restart the API from the server: sudo systemctl restart blasti-api (or pm2 restart blasti-api / ./daemon-start.sh)'
  }
  return 'the web app is a static export — values from apps/web/.env.production are baked at BUILD time: rebuild with `bun run build:mobile` / `build:export` and redeploy'
}
