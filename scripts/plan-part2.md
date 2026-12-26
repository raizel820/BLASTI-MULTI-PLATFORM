
---

## 2. المخرَج A — المعمارية المقترحة

التصور البصري الكامل في [backup-architecture-v2-target.png](./backup-architecture-v2-target.png) — والواقع القائم الموثق في [backup-architecture.png](./backup-architecture.png).

### 2-1. المخطط الطبقي

```
              ADMIN UI (التبويبات الحالية + تبويب Sources & Policies + RPO/RTO مقاس)
                                        │
      REST v1 (15 مساراً كما هي — توافق خلفي) + REST v2 (sources/policies/jobs) + CLI تشغيلي
                                        │
                        ┌───────────────▼────────────────┐
                        │       BACKUP ORCHESTRATOR       │
                        │  سياسة لكل مصدر · Job Queue دائم │
                        │  lease بمهلة · sweep إقلاع      │
                        │  retry/backoff · إلغاء/إيقاف     │
                        │  GC بعدّ مرجعي · حصص وتنبيهات   │
                        └──────┬──────────────────┬──────┘
              المصادر          │                  │          الوجهات
   ┌───────────────────────────▼──┐   ┌───────────▼─────────────────────────┐
   │ SourceRegistry                │   │ StorageProviderRegistry              │
   │  ├─ DatabaseSource            │   │  OBJECT_STORE:                       │
   │  │   ├─ PostgresAdapter (1)   │   │   ├─ GDriveProvider (كما هو + تحسينات)│
   │  │   ├─ SQLiteAdapter (2)     │   │   ├─ S3Provider (S3/R2/Wasabi/Minio) │
   │  │   └─ MySQL/MariaDB/Mongo/  │   │   ├─ AzureBlobProvider               │
   │  │       Redis/MSSQL لاحقاً   │   │   └─ LocalStorageProvider (جديد)     │
   │  ├─ MediaSource→ContentStore  │   │  REPLICATION_TARGET (فئة منفصلة):    │
   │  │   (SHA-256 هوية · dedup ·  │   │   ├─ D1Target                        │
   │  │    إصدارات · grace 30يوم)  │   │   └─ ExternalPostgresTarget          │
   │  ├─ LogsSource (11 مصدراً     │   │  ★ نسخة ثانية مقاومة للعبث:          │
   │  │    + تنقية PII/أسرار)      │   │    مزود مستقل رفع-فقط / Object Lock  │
   │  └─ Config/AppSource          │   └───────────────┬─────────────────────┘
   │    (إصدارات منشورة+إعدادات)   │                   │
   └───────────────┬──────────────┘                   │
                   ▼                                  │
        ┌─────────────────────────────┐               │
        │ BACKUP PIPELINE              │               │
        │ ضغط متدفق → تشفير GCM        │──upload──────▶│
        │ → SHA-256 → Manifest v2      │◀─download─────│
        │ → بوابة تحقق قبل COMPLETE    │               │
        └─────────────┬───────────────┘               │
                      ▼                               │
        Backup Artifacts (blasti-backup/2)            │
                      ▲                               │
        ┌─────────────┴────────────────┐              │
        │ RESTORE PATH                  │              │
        │ preflight توافق → pre-restore │◀──import─────┘
        │ → استعادة ذرّية → verify      │
        │ (+ استعادة انتقائية: وسائط    │
        │  مستقلة · ملف مفرد · سجلات)   │
        └───────────────────────────────┘

  blasti-backup.service (المرحلة 3 — قرار D8):
  عملية مستقلة بجدولتها وقائمة مهامها وحدود مواردها — تكمل النسخ والمراقبة
  حتى عند توقف apps/api كلياً؛ apps/api تستهلكها عبر proxy (REST v2)

  DR BOOTSTRAP (مستقل تماماً عن BLASTI):
  scripts/dr/bootstrap-restore.mjs — يسحب من الوجهة → قاعدة نظيفة → استيراد → تحقق → منصة تعمل
  + Recovery Bundle (مفتاح التشفير + بيانات الوجهات + أسرار البناء) محفوظ خارج الخادم وخارج Drive
```

### 2-2. مسؤوليات الطبقات

| الطبقة | مسؤوليتها الحصرية | ما لا تفعله أبداً |
|---|---|---|
| **Orchestrator** | تسجيل المصادر، السياسات لكل مصدر، جدولة، قفل بـ lease، retry/backoff، إلغاء/إيقاف مؤقت، الاحتفاظ والـ GC، الحصص والتنبيهات، الفحص الدوري للسلامة، الـ sweep عند الإقلاع | لا تنفذ SQL ولا تعرف آلية اتساق أي محرك، ولا تتصل بوجهة مباشرة، ولا تحذف من تلقاء نفسها |
| **DatabaseAdapter** | اكتشاف المحرك وإصداره وقدراته، لقطة متسقة بآلية المحرك الصحيحة، استعادة ذرّية، preflight توافق، تحقق بعد الاستعادة | لا تعرف شيئاً عن الوجهات أو التشفير؛ تنتج مكوّنات عبر ArtifactSink فقط |
| **MediaSource/ContentStore** | هوية محتوى SHA-256، dedup مع عد مرجعي، إصدارات الملفات المعدلة، سماح المحذوفة ≥30 يوماً، فهرسة متدفقة، استعادة ملف/مجموعة مفردة | لا تطبق سياسات ولا تتصل بوجهات؛ لا تعيد ضغط الوسائط أصلاً (متطلب 14-5) |
| **LogsSource** | جمع 11 مصدراً قابلة للتوسيع، تنقية الأسرار/PII قبل الضغط، فصل التشغيلي عن الأمني/التدقيقي، ضغط حسب المصدر والتاريخ، تقرير المفقودات | لا تُفشل النسخة أبداً (فشلها = partial)؛ لا تطبق احتفاظاً بنفسها |
| **Config/AppSource** | أرشفة الإصدارات المنشورة وMigrations وبنية النشر والإعدادات، الأسرار مشفرة، استثناء build cache والاعتماديات القابلة لإعادة الإنشاء | لا تنسخ ما يمكن إعادة إنشائه دون داعٍ (متطلب 6-4) |
| **Pipeline** | ضغط، تشفير، حساب SHA-256 (قبل وبعد التشفير)، توليد manifest v2، **بوابة التحقق قبل COMPLETE** | لا تقرر الاحتفاظ ولا تعرف المزوّد |
| **StorageProvider** | رفع/تنزيل/سرد/حذف/تحقق + resumable حيث مدعوم + حصة + تجديد توكنات + backoff للمعدلات | لا تفسّر المحتوى، لا تحذف من تلقاء نفسها، لا تنفذ احتفاظاً |
| **ReplicationTarget** | إعادة بناء البيانات على هدف حي بلهجته (D1/SQLite، PostgreSQL خارجي) | ليست تخزيناً — لا تُحتسب نسخة أمان مستقلة بذاتها |
| **DR Bootstrap** | إحياء منصة كاملة على VPS نظيفة من الوجهة الخارجية دون BLASTI | لا يعتمد على apps/api ولا على state.json المحلي |
| **blasti-backup.service** | تشغيل الجدولة والمهام والمراقبة بعملية مستقلة بحدود مواردها | لا يشارك state.json مع apps/api — الملكية الكاملة له (D8) |

### 2-3. القرارات المعمارية المطلوب اعتمادها (D1–D9)

| # | القرار | التوصية | السبب |
|---|---|---|---|
| D1 | المحرك الحالي يصبح PostgresAdapter | تغليف وتحريك تدريجي للدوال الحالية إلى `backup/adapters/postgres.ts` بنفس السلوك | صفر مخاطرة سلوكية؛ الاختبارات T1/T2 تثبت التكافؤ |
| D2 | فئة منفصلة `REPLICATION_TARGET` لـ D1 والـ PostgreSQL الخارجي | نعم — لا يُحسبان نسخاً أماناً مستقلة | كلاهما يعيد كتابة البيانات على هدف حي، لا يحفظ تاريخاً؛ توصيفهما "تخزين" كان غلطاً مفاهيمياً كشفه التدقيق (س11) |
| D3 | إصلاح تعارض dedup/retention | تعطيل `skipIfSha` عند الرفع (كل نسخة تملك ملفاتها) + عدّ مرجعي في الحذف يغطي الملفات المشتركة القديمة الموجودة فعلاً على Drive | تعطيل الرفع المشترك أبسط وأوثق (توصية التدقيق 3)؛ **والـ dedup المطلوب في متطلبك 4-3 يتحقق أينما ينبغي: في ContentStore المحلي بهوية محتوى** (§4-4) — وبعد نضج GC يمكن إعادة تفعيل dedup الوجهة تحت العد المرجعي |
| D4 | مكان المفتاح | `BLASTI_BACKUP_ENC_KEY` في env الخادم + **نسخة escrow خارج الخادم وخارج Drive** (مدير أسرار أو خزنة رقمية) + keyId في الـ manifest | فقدان المفتاح = فقدان النسخ كلها نهائياً؛ escrow شرط لا رفاهية (متطلب 10-5/10-6) |
| D5 | مجلد Drive يبقى عادياً (لا appDataFolder) | البقاء كما هو | السيناريو الأهم (فقدان VPS كامل) يتطلب إمكانية سحب يدوي عبر متصفح Drive — appDataFolder يمنعها |
| D6 | قفل المهام يصبح lease بمهلة | `runningJob` + `startedAt` + `maxDurationMs` لكل نوع مهمة + مسح عند الإقلاع | يحل R3 نهائياً بدل الاعتماد على الانهيار النظيف |
| D7 | خزن الحالة | state.json يبقى ملف الحالة (بدون أسرار مكشوفة) + جدولان Prisma إضافيان للسياسات وسجل المهام | الترحيل قابل للتراجع (§6 M2)؛ لا إعادة بناء للسجل القائم |
| **D8 (جديد)** | **استقلالية العملية** | المرحلة 3: استخراج الأوركسترا إلى عملية مستقلة `blasti-backup.service` (systemd) بمدخل `backup/worker.ts` في نفس الكودباز، مع واجهة HTTP داخلية صغيرة (:3004) وproxy من apps/api، وحدود CPU/RAM مستقلة، وملكية كاملة لـ state.json وBACKUP_DIR | متطلب وثيقتك 1-1/1-2/1-8/14-9: العمل والمراقبة عند توقف خدمات BLASTI + فصل الثقيل عن عملية API + استعادة دون الاعتماد على BLASTI DB/API |
| **D9 (جديد)** | **نسخة مقاومة للعبث** | نسخة ثانية لكل Snapshot إلزامية على مزود مستقل عن Drive بحساب/صلاحيات منفصلة: S3 Object Lock (WORM) أو R2 بحساب منفصل بصلاحية رفع فقط + تعطيل الحذف البرمجي عليها (الحذف يمر عبر إجراء مُدقَّق بشري) | متطلب 10-11 (نسخة مقاومة للحذف/التعديل غير المصرح) + 10-9 (فصل صلاحية الرفع عن الحذف)؛ التشفير يحمي المحتوى لكنه لا يحمي الوجود |

### 2-4. بنية الملفات المقترحة (الجديدة فقط — الحالية تبقى أثناء الانتقال)

```
apps/api/src/backup/
  core/
    orchestrator.ts        # مهام، قفل lease، retry، إلغاء/إيقاف، sweep، إشعارات، حدود موارد
    registry-sources.ts    # SourceRegistry + SourcePolicy
    manifest.ts            # BackupManifest v2 + قارئ v1/v2 (dual-read)
    crypto.ts              # AES-256-GCM متدفق + keyId + غلاف أسرار state
    pipeline.ts            # ضغط → تشفير → SHA → manifest → بوابة تحقق
    retention.ts           # سياسات GFS + عدّ مرجعي + GC + pinned + حصص
    integrity-scan.ts      # فحص سلامة دوري للنسخ المخزنة (متطلب 13-2/13-3)
  adapters/
    postgres.ts            # تغليف backup-engine.ts الحالي (D1)
    sqlite.ts              # Online Backup API / VACUUM INTO + WAL/SHM
    mysql.ts ...           # لاحقاً وفق §5
  sources/
    content-store.ts       # مخزن متمايز المحتوى: SHA-256 + refcount + إصدارات + grace
    logs.ts                # ILogCollector + سجل المصادر الـ11
    logs-redaction.ts      # قواعد تنقية الأسرار/PII (متطلب 5-5)
    configs-apps.ts        # إصدارات منشورة + migrations + بنية نشر + أسرار مشفرة
  storage/
    registry.ts            # IStorageProvider Registry
    gdrive.ts  s3.ts  azure-blob.ts  local-storage.ts
  replication/
    d1.ts  external-postgres.ts
  worker.ts                # مدخل عملية blasti-backup.service المستقلة (D8 — المرحلة 3)
scripts/dr/
  bootstrap-restore.mjs    # مستقل عن BLASTI تماماً (F3.1)
  recovery-bundle.md       # runbook الموثق (متطلب §17: توثيق كامل)
```

---

## 3. المخرَج B — مطابقة المكوّنات الحالية بالمقترحة

| # | المكوّن الحالي (دليل التدقيق) | المقابل المقترح | الإجراء |
|---|---|---|---|
| 1 | backup-engine.ts — `createBackup` (551-641)، `listPublicTables`، `topoInsertOrder`، `getColumns`، `castFor`، `insertRows`، `copyAllTablesInTx` (793-829)، `realignSequences` | **PostgresAdapter** | Refactor تدريجي — نفس السلوك خلف IDatabaseAdapter؛ التحقق T1/T2 يثبت التكافؤ |
| 2 | backup-engine.ts — `createFilesArchive`/`extractFilesArchive`/`tarHeader` (421-537) | **MediaSource/ContentStore** (هوية محتوى) | tar الشامل يبقى في المرحلتين 0-1؛ يُستبدل تدريجياً بـ ContentStore في F2.8 ثم streaming في F3.3 |
| 3 | backup-engine.ts — `runBackupJob`/`runRestoreJob`/`runPushJob` (1017-1080) + `busy`/`runningJob` (293-301) | **Orchestrator (طبقة المهام)** | تطوير: نفس العقد لكن لكل مصدر، مع lease ومسح إقلاع (F0.2) وإلغاء/إيقاف (F3.9) |
| 4 | backup-engine.ts — `computeNextRun`/`scheduleNextRun` (986-1007) + backup-scheduler.ts — `tick` (56-104) | **Orchestrator Scheduler** (سياسات لكل مصدر) | Extend — يبقى حلقة 60 ثانية؛ تنتقل للعملية المستقلة في F3.7 |
| 5 | backup-engine.ts — `writeStateFile` (247-252) + BackupSettings المفردة (89-100) | **StateStore v2** (أسرار مشفرة) + SourceRegistry/PolicyStore | Migrate وفق §6-M2 |
| 6 | backup-engine.ts — `applyRetention` (958-967)/`deleteBackup` (944-956) | **RetentionService** لكل مصدر + GC + pinned | Extend — يضاف الاحتفاظ لـ pre-restore/manual/مستوردة + GFS (§10) |
| 7 | backup-targets.ts — `pushBackupToTarget` (1506-1555) بحالاته الخمس | **StorageProviderRegistry** + GDrive/S3/AzureBlob/LocalStorage | Refactor — الـ switch يصبح Registry lookup؛ إضافة LocalStorage كإثبات "مزود جديد دون تعديل المحرك" (§8-5.3) |
| 8 | backup-targets.ts — داخلية Drive: `gdriveAccessToken` (681-701)، `gdriveFetch` (703-722)، `gdUpload` (831-885)، `gdReadCatalog` (982)، `gdApplyRetention` (1282-1345)، `gdriveImportSnapshot` (1408-1488) | **GDriveProvider** (الدوال نفسها داخل المزوّد) | Keep + wrap؛ تحسينات موضعية (R1/R2، backoff، resumable في المرحلة 3) |
| 9 | backup-targets.ts — `pushToD1` (326-389)، `snapshotToSqliteDump` (291-324)، `migrateToExternalPostgres` (407-503)، `testExternalPostgres` (506-527) | **D1Target/ExternalPostgresTarget** خلف IReplicationTarget | إعادة تصنيف (D2) — خارج فئة "تخزين" |
| 10 | backup-targets.ts — `gdUpload` multipart كامل في الذاكرة + سقف `GD_MAX_COMPONENT_BYTES` 1.5GB (سطر 667) | **GDriveProvider.upload** بـ resumable متدفق | استبدال تدريجي في F3.2 (يسقط السقف الاصطناعي — متطلب 17: بلا حدود غير مبررة) |
| 11 | admin-backups.ts — 15 مسار REST (124-609) | تُبقى كما هي + مسارات v2 جديدة | Extend — لا كسر توافق (§6-M5) |
| 12 | admin-backup-manager.tsx (1,937 سطراً) | + تبويب "Sources & Policies" + قسم RPO/RTO المقاس والمنتظرة للرفع | Extend |
| 13 | encryption.ts الحالي (AES-256-CBC + scrypt لقيم الإعدادات) | **backup/core/crypto.ts** جديد (AES-256-GCM متدفق للمكوّنات) + إعادة استخدام نمط encryption.ts لغلاف أسرار state | New — لا يُستخدم CBC لمحمول النسخ |
| 14 | scripts/ops-embedded-pg-boot.mjs | حِزمة اختبار Adapters (T1/T2/T3/T5) | Reuse — أساس الاختبارات الموصى به في التدقيق |
| 15 | AuditLog — إجراءات BACKUP_* الستة | + إجراءات جديدة (BACKUP_GC، BACKUP_ENC_MIGRATE، BACKUP_JOB_LEASE، BACKUP_INTEGRITY_SCAN، BACKUP_PIN) | Extend — متطلب 9-3 (تنظيف مُدقَّق) و10-10 |
| 16 | أرشيف السجلات الحالي داخل مسار الدفع (backup-targets.ts:1196-1206 دور 'logs' — R12: مجلد واحد بلا تنقية) | **LogsSource** بعقد ILogCollector والمصادر الـ11 والتنقية | Refactor — يصبح مصدراً مستقلاً بأرشفة/تنقية/احتفاظ خاص |
| 17 | مجلد configs الصغير (تعليق backup-engine.ts:152 "tiny, default true") | **Config/AppSource** الكامل | Extend — يضاف ما ينقص: الإصدارات المنشورة، Migrations، بنية النشر، الأسرار المشفرة، الاستثناءات |
| 18 | مخزن app-versions في STORAGE_ROOT (storage.ts:14-31) | **AppSource** — الإصدارات المنشورة فعلياً مع حماية الإصدارات المهمة | Reuse — يفهرس ويؤرشف ضمن Config/AppSource مع pinned |
| 19 | `gdriveQuota` المصدَّرة (backup-targets.ts:908) | مراقبة الحصص في Orchestrator (متطلب 13-4) | Reuse — تُستدعى دورياً + تنبيه قبل التجاوز |

---

## 4. المخرَج C — واجهات Database Adapter وStorage Provider والمصادر

### 4-1. عقد DatabaseAdapter

```ts
export type EngineId = 'postgresql' | 'sqlite' | 'mysql' | 'mariadb' | 'mongodb' | 'redis' | 'mssql';

export interface EngineInfo {
  engine: EngineId;
  version: string;                 // مثال: "PostgreSQL 18.2" — يُسجَّل إلزامياً في الـ manifest (متطلب 2-5)
  capabilities: {
    consistentSnapshot: boolean;   // هل يوفر المحرك عزلاً ينتج لقطة متسقة؟
    pitr: boolean;                 // استعادة إلى نقطة زمنية (WAL/binlog/oplog)؟ — متطلب 3-5
    incremental: boolean;          // متطلب 3-4
    selectiveRestore: boolean;     // استعادة كائنات فردية؟
  };
}

export interface SourceRef {
  sourceId: string;                // مسجل في SourceRegistry — سياسة مستقلة لكل مصدر (متطلب 2-6)
  engine: EngineId;
  connection: string;              // DSN/مسار ملف — لا يُسلسل أبداً في الـ manifest ولا السجلات (متطلب 10-8)
}

export interface EntityDescriptor {
  name: string; kind: 'table' | 'collection' | 'keyspace';
  rows?: number; bytes?: number;
}

export interface IDatabaseAdapter {
  readonly engine: EngineId;

  /** اكتشاف نوع المحرك وإصداره وقدراته الفعلية (لا افتراضات) — متطلب 2-5/2-8 */
  detect(source: SourceRef): Promise<EngineInfo>;

  /** قائمة الكيانات القابلة للنسخ مع أحجام تقديرية — أساس بوابة التحقق بعد النسخ */
  listEntities(source: SourceRef): Promise<EntityDescriptor[]>;

  /** لقطة متسقة بآلية المحرك الصحيحة، تُكتب متدفقة عبر Sink — لا تراكم كامل في RAM */
  snapshot(req: {
    source: SourceRef;
    sink: ArtifactSink;
    progress?: (p: ProgressEvent) => void;
    deadlineMs?: number;
  }): Promise<SnapshotResult>;

  /** فحص التوافق قبل أي تدمير: إصدار/مخطط/وجود الكيانات — إلزامي قبل restore — متطلب 2-7 */
  preflightRestore(manifest: BackupManifest, target: SourceRef): Promise<CompatibilityReport>;

  /** استعادة ذرّية: الفشل = صفر تغيير على الهدف — متطلب 12 */
  restore(target: SourceRef, manifest: BackupManifest, opts: RestoreOptions): Promise<RestoreResult>;

  /** تحقق بعد الاستعادة: عدّ/محتوى/integrity — نتيجته إلزامية في تقرير الاستعادة — متطلب 3-8/3-9 */
  verifyRestore(target: SourceRef, manifest: BackupManifest): Promise<VerifyReport>;
}
```

**ما يعيد PostgresAdapter استخدامه حرفياً:** `listPublicTables` و`topoInsertOrder` و`getColumns` و`castFor` و`insertRows` و`copyAllTablesInTx` و`realignSequences` — مع التعديل الوحيد المعتمد: لف قراءة الجداول في معاملة `REPEATABLE READ` واحدة (إصلاح R4، توصية التدقيق 2).

### 4-2. ArtifactSink — العقد بين Adapter/Mصادر والـ Pipeline

```ts
export type ComponentRole = 'database' | 'media' | 'logs' | 'configs' | 'apps';
export type ComponentRequired = boolean;  // logs/configs اختيارية؛ database إلزامية (عزل الفشل — متطلب 5-6)

export interface ArtifactSink {
  /** فتح مكوّن للكتابة المتدفقة — يضغط ويشفر ويحسب SHA أثناء الكتابة، بلا تراكم في RAM */
  openComponent(role: ComponentRole, opts?: { compression?: 'gzip' | 'none'; required?: ComponentRequired })
    : WritableStream;
  /** تحديث metadata المانيفست أثناء التدفق (عدّ الصفوف، الإصدارات) */
  putMetadata(meta: Partial<BackupManifest>): Promise<void>;
  /**
   * إغلاق: يثبت bytes وsha256Plain وsha256Encrypted وencryption.iv لكل مكوّن،
   * ثم ينفذ بوابة التحقق: سلامة الأرشيف + مطابقة العدّ + اكتمال المكوّنات الإلزامية.
   * النتيجة: status = complete فقط إذا اجتازت البوابة؛ partial إذا فشل اختياري؛ failed إذا فشل إلزامي.
   */
  seal(): Promise<BackupManifest>;
}
```

### 4-3. عقد StorageProvider وReplicationTarget

```ts
export type ProviderKind = 'object_store' | 'replication_target';

export interface ProviderCapabilities {
  kind: ProviderKind;
  resumable: boolean;            // جلسات استئناف مدعومة؟ — متطلب 7-7/14-3
  multipart: boolean;
  maxObjectBytes?: number;       // undefined = بلا سقف اصطناعي
  serverSideVerify: boolean;     // يعيد checksum في استجابة الرفع؟
  rateLimitAware: boolean;       // ينفذ backoff/Retry-After؟ — متطلب 7-10
  immutable: boolean;            // Object Lock/WORM؟ — أساس قرار D9
}

export interface StoredRef {
  providerType: string;          // 'gdrive' | 's3' | 'azure-blob' | 'local-storage'
  key: string;                   // المسار المنطقي
  fileId?: string;               // معرف المزوّد (مثلاً Drive)
  bytes: number;
  sha256Encrypted: string;       // هـ.ش للمكوّن كما خُزّن (بعد التشفير)
  sha256Plain: string;           // هـ.ش للمحتوى الأصلي (من الـ manifest)
  encrypted: boolean;
}

export interface IStorageProvider {
  readonly type: string;
  readonly capabilities: ProviderCapabilities;

  probe(cfg: ProviderConfig): Promise<ProbeResult>;
  /** رفع متدفق؛ جلسة resumable عندما تدعمها الوجهة (Drive/S3/Azure) — متطلب 7-1/7-6 */
  upload(cfg: ProviderConfig, key: string, body: ReadableStream,
         opts: { sizeBytes?: number; sha256Encrypted?: string; resumable?: boolean }): Promise<StoredRef>;
  download(cfg: ProviderConfig, ref: StoredRef, out: WritableStream): Promise<void>;
  list(cfg: ProviderConfig, prefix?: string): Promise<StoredRef[]>;
  /** primitive فقط — الحذف الفعلي يمر إلزامياً عبر عدّ مرجعي في Orchestrator/RetentionService */
  delete(cfg: ProviderConfig, ref: StoredRef): Promise<void>;
  /** تحقق سلامة بعد الرفع/قبل الاستيراد + أساس الفحص الدوري — متطلب 7-5/13-3 */
  verify(cfg: ProviderConfig, ref: StoredRef, expectedSha256: string): Promise<IntegrityResult>;
  /** الحصة المتاحة والمستخدمة حيثما توفرت (gdriveQuota اليوم؛ S3/Azure بحساباتها) — متطلب 7-8/13-4 */
  quota?(cfg: ProviderConfig): Promise<QuotaInfo>;
  /** تجديد المصادقة صامتاً؛ فشل متكرر → حالة "يحتاج انتباه" + تنبيه — متطلب 7-9/13-5 */
  authenticate?(cfg: ProviderConfig): Promise<AuthStatus>;
}

/** فئة منفصلة لأهداف إعادة الكتابة الحية (ليست نسخاً أماناً — قرار D2) */
export interface IReplicationTarget {
  readonly type: 'd1' | 'external-postgres';
  probe(cfg: ProviderConfig): Promise<ProbeResult>;
  /** يستقبل manifest + مكونات ويعيد بناءها على الهدف بلهجته الخاصة */
  replicate(cfg: ProviderConfig, manifest: BackupManifest,
            artifacts: StoredRef[]): Promise<ReplicationResult>;
}
```

### 4-4. جديد: عقد ContentStore (الوسائط) وعقد السجلات والإعدادات

هذا هو الإغلاق المعماري لمتطلبات الوثيقة §4 و§5 و§6 — مصادر مستقلة عن قواعد البيانات وعن بعضها، وكلها تنتج مكوّنات عبر نفس الـ ArtifactSink:

```ts
/** هوية الملف = SHA-256 المحتوى، لا مساره (متطلب 4-2/4-3/4-4) */
export interface MediaEntry {
  relPath: string; sha256: string; bytes: number;
  mtimeUtc: string;
  versions?: Array<{ sha256: string; capturedAtUtc: string }>; // إصدارات الملف المعدل (متطلب 4-5)
}

export interface IContentStore {
  /** فهرسة متدفقة للجذر مع استثناءات (build cache، اعتماديات) — لا تحميل كامل في RAM */
  indexRoot(root: string, opts: { excludes: string[]; onProgress?: (p: ProgressEvent) => void })
    : Promise<IndexReport>;
  /** استيعاب كائن بلا تكرار: نفس SHA-256 = نفس الكائن مهما تغير الاسم/المسار */
  put(stream: ReadableStream, sha256: string): Promise<StoredBlob>;
  /** فتح كائن للقراءة المتدفقة — أساس استعادة ملف مفرد أو مجزأة (متطلب 4-11) */
  open(sha256: string, range?: { offset: number; length: number }): Promise<ReadableStream>;
  /** تسجيل مرجع نسخة على كائن — العد المرجعي هو حاجز الحذف (متطلب 4-7) */
  ref(sha256: string, snapshotId: string): Promise<void>;
  /**
   * GC آمن ومُدقَّق: يحذف فقط ما صفر مراجعه، ويحفظ الملفات المحذوفة من المصدر
   * بفترة سماح لا تقل عن 30 يوماً (deletedAtUtc) قبل الشطب — متطلب 4-6/9-1/9-2/9-6
   */
  gc(policy: { graceDays?: number; dryRun?: boolean }): Promise<GcReport>;
}

export interface LogSourceDescriptor {
  id: string;                    // 'server' | 'journald' | 'docker' | 'caddy' | 'postgres' | 'api'
                                 // | 'web' | 'android' | 'windows' | 'security' | 'audit'
  required: boolean;             // false لكل التشغيلية؛ security/audit إلزامية عند تفعيلها
  retentionDays: number;         // افتراضي: 30 تشغيلية، 180 أمنية/تدقيقية (§10)
  classification: 'operational' | 'security' | 'audit';  // فصل إلزامي (متطلب 5-2)
}

export interface ILogCollector {
  /** مصادر قابلة للتوسيع دون تعديل المحرك — تسجيل جديد في Registry فقط (متطلب 5-1) */
  descriptor(): LogSourceDescriptor;
  /** جمع حسب المصدر والتاريخ + ضغط + تنقية الأسرار/PII قبل الأرشفة (متطلب 5-3/5-4/5-5) */
  collect(sinceUtc: string, sink: ArtifactSink): Promise<LogCollectReport>; // يتضمن قائمة الملفات المفقودة (متطلب 5-7)
  redactionRules(): RedactionRule[];  // passwords/tokens/api-keys/PII — تُختبر آلياً (T19)
}
```

وقاعدة **Config/AppSource** (متطلب §6): تسجل مصادرها في Registry (إصدارات منشورة، Migrations، compose/caddy/pg/systemd/cron/skripty/شبكة، أسرار)، الأسرار تُشفَّر قبل دخولها أي مكوّن، وتستثني صراحةً `build cache` و`node_modules` وأي شيء قابل لإعادة الإنشاء، وتثبت `appRelease` لكل Snapshot في الـ manifest (متطلب 6-2).

### 4-5. BackupManifest v2 (والقراءة المزدوجة v1)

```jsonc
{
  "manifestVersion": 2,
  "format": "blasti-backup/2",
  "snapshotId": "BLASTI_20261224T103000Z_ab12cd",
  "createdAtUtc": "2026-12-24T10:30:00Z",
  "appVersion": "0.7.24",
  "status": "complete",                 // complete | partial | failed | pending-upload — متطلب 8-8
  "pinned": false,                      // استثناء من الحذف التلقائي — متطلب 9-4
  "source": {
    "sourceId": "pg-main",
    "kind": "database",
    "engine": "postgresql",
    "engineVersion": "PostgreSQL 18.2", // متطلب 2-5
    "adapter": "postgres-logical-v1",
    "backupMethod": "logical-full",     // كل Adapter يوثق آليته هو (متطلب 2 آخر الوثيقة)
    "consistency": "repeatable-read-tx" // وآلية اتساقه هو (متطلب 3)
  },
  "components": [
    {
      "role": "database",
      "file": "data.json.gz.enc",
      "bytes": 1234567,
      "sha256Plain": "…",
      "sha256Encrypted": "…",
      "required": true,
      "compression": "gzip",
      "encryption": { "algo": "AES-256-GCM", "keyId": "bkenc-2026-12", "iv": "…", "authTag": "…" },
      "rowsByTable": { "User": 1204, "Agency": 47 }
    }
    // … media / logs (لكل تصنيف) / configs / apps بنفس البنية
  ],
  "consistency": { "method": "repeatable-read-tx", "startedAtUtc": "…", "finishedAtUtc": "…" },
  "verification": {                      // بوابة التحقق (متطلب 3-9/3-10)
    "passed": true, "checkedAtUtc": "…",
    "archiveIntegrity": true, "rowCountsMatched": true, "mandatoryComponentsPresent": true
  },
  "dependencies": {                      // متطلب 8-3/8-6: معرفة كل ما يلزم لاستعادة تاريخ محدد
    "appRelease": "0.7.24", "schemaHash": "…",
    "migrationsHead": "20260101000000_eta_e12_sds_unique",
    "linkedSnapshotIds": []              // ربط Snapshot وسائط/إعدادات مستقلة إن انفصلت
  },
  "retention": { "policy": "tiered-default", "expiresAtUtc": "…", "pinned": false },
  "copies": [                            // متطلب 7-آخر: نسخة واحدة → عدة مزودين مستقلين
    { "providerType": "gdrive", "fileId": "…", "uploadedAtUtc": "…", "verified": true },
    { "providerType": "s3", "key": "…", "uploadedAtUtc": "…", "verified": true, "immutable": true }
  ],
  "compat": { "schemaHash": "…", "minRestoreAdapter": "postgres-logical-v1" }
}
```

**قاعدة القراءة المزدوجة:** `manifestVersion: 1` (البنية الحالية BackupManifest أسطر 162-180 في backup-engine.ts) يُطبَّع في الذاكرة إلى v2 (`source = postgresql/adapter=postgres-logical-v1`، `encryption = null`، `status = complete` إن صحت سلامته). ملفات v1 لا تُعاد كتابتها أبداً؛ الكتالوج على Drive يبقى متوافقاً إضافياً فقط (§6-M4).

### 4-6. Orchestrator وسياسات كل مصدر

```ts
export interface RetentionTiered {                 // متطلب §9 + الجدول الافتراضي في §10
  hourlyKeepDays?: number;      // 3
  dailyKeepDays?: number;       // 14
  weeklyKeepWeeks?: number;     // 8
  monthlyKeepMonths?: number;   // 6
  keepLastN?: number;
  graceDaysDeletedFiles?: number; // 30 — ملفات المستخدمين المحذوفة
}
export interface SourcePolicy {
  sourceId: string;
  schedule: { mode: 'interval' | 'dailyAt' | 'tiered'; intervalHours?: number; dailyAt?: string };
  includeComponents: Array<ComponentRole>;  // database إلزامي دائماً؛ البقية اختيارية
  retention: RetentionTiered;
  autoPushTargetIds: string[];              // متطلب 7-آخر: عدة وجهات مستقلة لنفس النسخة
  immutableCopyTargetId?: string;           // D9 — الوجهة المقاومة للعبث
  storageQuotaAlertPct?: number;            // تنبيه قبل تجاوز الحد (متطلب 9-5)
  resourceCaps?: { maxRssMb?: number; cpuNice?: boolean };  // متطلب 11-12/14-9
  preRestoreKeep: number;                   // مقترح: 3 (يغلق تراكم R7)
}

export interface JobHandle {                       // متطلب 11-7: إيقاف/إلغاء حيث تسمح العملية
  readonly jobId: string;
  status(): Promise<JobStatus>;                    // queued | running | upload_pending | partial | complete | failed | cancelled
  cancel(): Promise<void>;
  pause?(): Promise<void>; resume?(): Promise<void>; // حيثما تكون العملية قابلة للاستئناف (رفع resumable)
}

export interface BackupOrchestrator {
  listSources(): RegisteredSource[];
  runBackup(sourceId: string, trigger: 'manual' | 'scheduled'): Promise<JobHandle>;
  runRestore(snapshotId: string, opts: RestoreOptions): Promise<JobHandle>;   // كامل أو انتقائي (F3.8)
  runPush(snapshotId: string, targetIds: string[]): Promise<JobHandle>;
  /** عند إقلاع الخادم/الـ worker: يفكّ runningJob العالق، يمسح المجلدات اليتيمة، ويسجل تقرير */
  sweepOnBoot(): Promise<BootSweepReport>;
  /** فحص سلامة دوري للنسخ المخزنة على كل الوجهات (متطلب 13-2/13-3) — جدولة داخلية */
  scheduleIntegrityScan(policy: { intervalHours: number; samplePct: number }): void;
  status(): OrchestratorStatus;                    // آخر نسخة ناجحة لكل مصدر، المنتظرة، الحصص (متطلب 13-7/8/9)
}
```

### 4-7. قواعد العقد (Invariants) — غير قابلة للتفاوض

1. **الـ Adapter يملك اتساقه:** الأوركسترا لا تعرف كيف تُنتج لقطة متسقة — تعرف فقط أن النتيجة إما مكتملة سليمة أو فشل بلا أثر.
2. **الـ Provider لا يفسر المحتوى:** يخزن بايتات + metadata؛ الضغط والتشفير والـ manifest من صلاحيات الـ Pipeline.
3. **الحذف ليس قرار مزوّد:** كل حذف على أي وجهة يمر عبر عدّ مرجعي في RetentionService (يغلق R2 حتى على الملفات المشتركة الموجودة سلفاً) — وكل حذف مُدقَّق (متطلب 9-3).
4. **لا مكوّن بلا manifest:** أي مكوّن بلا مدخل = يتيمة تُشطبها دورة GC (يغلق R7)؛ ولا تعتمد استعادة على ملف خارج الـ manifest (متطلب 8-9).
5. **الـ manifest يسبق الأرتفاق ويتبع الحذف:** يُرفع قبل مكونات النسخة ويُحذف أخيراً بعد حذف المكونات (قاعدة catalog-first).
6. **التشفير افتراضي:** كل مكوّن جديد يُشفَّر؛ الاستثناء الصريح يُسجل في الـ manifest مع السبب.
7. **عزل الفشل:** فشل مكوّن اختياري (سجلات تشغيلية) → partial؛ فشل إلزامي (قاعدة بيانات، أمنية/تدقيقية) → failed بلا اعتماد أي نتيجة جزئية — متطلب 5-6.
8. **لا COMPLETE بلا بوابة تحقق:** عدد/سلامة/مكوّنات إلزامية — وإلا partial أو failed — متطلب 3-10.

---

## 5. المخرَج D — مصفوفة توافق قواعد البيانات

**القاعدة الحاكمة:** كل صف يوثق آلية المحرك الفعلية — الـ Adapter ممنوع من تمثيل آلية غير موجودة في المحرك (مثلاً: لا PITR لـ Redis مهما طلبت الواجهة) — هذا هو تنفيذ متطلب الوثيقة: "لا يُشترط أن تستخدم جميع قواعد البيانات طريقة النسخ نفسها".

| المحرك | آلية النسخ الصحيحة للـ Adapter | الاتساق أثناء الكتابة | التدريجي/PITR | الاستعادة | فحص ما قبل الاستعادة | الصعوبة | الأولوية |
|---|---|---|---|---|---|---|---|
| **PostgreSQL** | لقطة منطقية JSON (الحالية مغلّفة) + خيار pg_dump-custom لاحقاً؛ فيزيائي: base backup + أرشفة WAL | معاملة `REPEATABLE READ` واحدة أو `pg_export_snapshot()` | تدريجي عبر WAL؛ PITR ممكن (لاحقاً اختياري F3.5) | المسار الذرّي الحالي (`copyAllTablesInTx`) | مقارنة `server_version` + schemaHash | — (موجود) | 1 (F2.1) |
| **SQLite** | Online Backup API (`sqlite3_backup_step`) أو `VACUUM INTO` — لا نسخ ملف خام أثناء كتابة؛ معالجة WAL/SHM بالـ checkpoint قبل الإغلاق | نسخ عبر Backup API آمن مع اتصالات متزامنة | لا PITR أصلاً؛ النقطة الزمنية = آخر نسخة | استبدال الملف + `PRAGMA integrity_check` + إعادة فتح | فحص `PRAGMA quick_check` + مطابقة `user_version` | منخفضة-متوسطة | 2 (F2.2 — قاعدة سطح المكتب) |
| **MySQL** | `mysqldump --single-transaction` (InnoDB MVCC) أو mydumper؛ فيزيائي: XtraBackup | `--single-transaction` يفتح لقطة MVCC واحدة | ثنائي full/incremental عبر binlog؛ PITR ممكن | `mysql < dump` أو XtraBackup copy-back | مقارنة إصدار + وجود المخططات | متوسطة | 3 (لاحقاً) |
| **MariaDB** | `mariadb-dump --single-transaction`؛ فيزيائي: Mariabackup | مثل MySQL | binlog | مثل MySQL | مثل MySQL | متوسطة | 3 (لاحقاً — يشارك أساس MySQL Adapter) |
| **MongoDB** | `mongodump` من secondary مفضّل (Replica Set) أو `db.fsyncLock()` على standalone | لقطة oplog متسقة على الـ Replica Set | PITR عبر oplog (`--oplogReplay`) | `mongorestore` (مع `--drop` تحت قفل) | مقارنة buildInfo + قوائم collections | متوسطة-عالية (نموذج مستندات مختلف) | 4 (لاحقاً) |
| **Redis** | `BGSAVE` ثم نسخ `dump.rdb` (fork آمن)؛ أو AOF `--everysec` مع rewrite | BGSAVE لا يجمّد الكتابة (fork-on-write) | لا PITR — النقطة = آخر snapshot | وضع الملف + restart + `redis-check-rdb` | `redis-check-rdb` قبل الاعتماد | منخفضة (أسهل Adapter) | 5 (اختياري مبكر) |
| **SQL Server** | `BACKUP DATABASE … WITH CHECKSUM` (FULL/DIFF/LOG) + `RESTORE VERIFYONLY` | أصلية ونظيفة (snapshot isolation) | أصلية بالكامل | `RESTORE DATABASE WITH REPLACE` | `RESTORE VERIFYONLY` + DBCC CHECKDB | عالية (sqlcmd/Windows/وكيل) | 6 (الأخيرة) |

**ملاحظات إلزامية:**
- ترتيب الأولوية المعتمد من تعليماتك: PostgreSQL أولاً ثم SQLite — وقد أُبقي Redis خامساً رغم أنه الأكثر سهولة، لأن طلبك المعماري (قاعدة سطح المكتب كثاني Adapter) أنسب قيمة فورية.
- SQLite **المصدر** يعني قاعدة سطح المكتب (apps/desktop/prisma/schema.prisma) التي أكد التدقيق (س11) أنها خارج النظام كلياً — تكاملها يتطلب وحدة في local-api تنفذ Backup API وترفع عبر نفس الـ Pipeline (السياسة: نسخ محلي + دفع يدوي، لا جدولة تلقائية على الأجهزة العميلة).
- كل Adapter يوثق في `source.backupMethod` و`source.consistency` آليته الفعلية — هذا هو ما يمنع "مجرد تغيير اسم نوع قاعدة البيانات".
- إمكانيات كل Adapter وحدوده تُسجل إلزامياً في `EngineInfo.capabilities` وتظهر في الواجهة (متطلب 2-8) — الجدولة تعرض "النسخ التدريجي غير متاح لهذا المحرك" بدلاً من ادعائه.
