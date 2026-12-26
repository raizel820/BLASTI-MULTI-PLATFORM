import type { TranslationKeys } from './ar';

/**
 * 0.7.25 — Performance Monitoring Engine (UI strings).
 *
 * Three feature groups ship together:
 *  1. ADMIN MONITORING CONSOLE — live request metrics (count / avg / P50 /
 *     P95 / P99 / RPS / 4xx-5xx rates), saturation + resource gauges,
 *     realtime E2E event latency, connection stability with planned-outage
 *     exclusion, and the k6 LOAD/STRESS/SPIKE/SOAK runner with automatic
 *     residue cleanup. Every metric carries a "?" MetricHint tooltip.
 *  2. ADMIN DASHBOARD STATS CARD — the home-page statistics & KPI block
 *     (homeStats.*) polling /api/admin/monitoring/overview + /api/admin/backups.
 *  3. LOGS MANAGER "MONITORING" TAB — the durable _monitoring stream
 *     (maintenance windows, unexpected disconnects, k6 lifecycle + cleanup
 *     verdicts, backup/restore/push outcomes).
 *
 * Standalone-additions pattern: `ar|fr|en` pipe format, merged into EVERY
 * dictionary at load time (see i18n/index.ts).
 */
const I18N_ADDITIONS_07250 = {
  // ─── perfMon — console shell ──
  'perfMon.title':
    'مراقبة الأداء|Supervision des performances|Performance monitoring',
  'perfMon.subtitle':
    'قياس حي لطلبات الخادم، زمن الاستجابة، التشبع، وزمن الوصول الفعلي للخدمات|Mesure en direct des requêtes serveur, de la latence, de la saturation et de la latence réelle des services|Live measurement of server requests, latency, saturation and real service latency',
  'perfMon.liveBadge':
    'مباشر|En direct|Live',
  'perfMon.updatedAt':
    'آخر تحديث|Dernière mise à jour|Last updated',
  'perfMon.range.label':
    'المدى|Période|Range',
  'perfMon.range.1h':
    'آخر ساعة|Dernière heure|Last hour',
  'perfMon.range.6h':
    'آخر 6 ساعات|6 dernières heures|Last 6h',
  'perfMon.range.24h':
    'آخر 24 ساعة|24 dernières heures|Last 24h',
  'perfMon.dayAvgNote':
    'متوسط 24 ساعة|Moyenne 24 h|24h avg',
  'perfMon.windowNote':
    'النافذة الحية آخذة في الامتلاء — عينات الدقيقة تظهر بعد إغلاق أول دقيقة قياس.|La fenêtre live se remplit — les échantillons arrivent à la clôture de la première minute.|The live window is filling in — samples appear once the first minute closes.',
  'perfMon.retry':
    'إعادة المحاولة|Réessayer|Retry',
  'perfMon.error.title':
    'تعذّر تحميل بيانات المراقبة|Impossible de charger les données de supervision|Failed to load monitoring data',
  'perfMon.error.body':
    'حدث خطأ أثناء جلب المقاييس. تُعرض آخر بيانات سليمة حتى تنجح المحاولة التالية.|Une erreur est survenue lors de la récupération des métriques. Les dernières données valides restent affichées.|Fetching metrics failed. The last good data stays on screen until the next poll succeeds.',
  'perfMon.error.saveFailed':
    'فشل الحفظ|Échec de l’enregistrement|Save failed',

  // ─── perfMon — tabs ──
  'perfMon.tab.overview':
    'النظرة العامة|Vue d’ensemble|Overview',
  'perfMon.tab.events':
    'زمن الأحداث|Latence des événements|Event latency',
  'perfMon.tab.connections':
    'الاتصالات|Connexions|Connections',
  'perfMon.tab.loadtest':
    'اختبارات الحمل|Tests de charge|Load tests',
  'perfMon.tab.tracesLogs':
    'التتبع والسجلات|Traces & journaux|Traces & logs',

  // ─── perfMon — KPI labels ──
  'perfMon.kpi.requests':
    'الطلبات|Requêtes|Requests',
  'perfMon.kpi.avgMs':
    'متوسط الاستجابة|Réponse moyenne|Avg response',
  'perfMon.kpi.rps':
    'طلبات/ثانية|Requêtes/s|RPS',
  'perfMon.kpi.errorRate':
    'نسبة الأخطاء|Taux d’erreur|Error rate',
  'perfMon.kpi.errors4xx':
    'أخطاء العميل (4xx)|Erreurs client (4xx)|Client errors (4xx)',
  'perfMon.kpi.errors5xx':
    'أخطاء الخادم (5xx)|Erreurs serveur (5xx)|Server errors (5xx)',
  'perfMon.kpi.cpu':
    'المعالج|Processeur|CPU',
  'perfMon.kpi.ram':
    'الذاكرة|Mémoire|RAM',
  'perfMon.kpi.eventLoop':
    'حلقة الأحداث|Boucle d’événements|Event loop',
  'perfMon.kpi.dbLatency':
    'زمن قاعدة البيانات|Latence BDD|DB latency',
  'perfMon.kpi.inflight':
    'الطلبات الجارية|Requêtes en cours|In-flight requests',
  'perfMon.kpi.sockets':
    'الاتصالات الحية|Sockets actifs|Live sockets',

  // ─── perfMon — saturation panel ──
  'perfMon.saturationTitle':
    'التشبع واستهلاك الموارد|Saturation et consommation des ressources|Saturation & resource usage',

  // ─── perfMon — charts ──
  'perfMon.chart.latencyTitle':
    'زمن الاستجابة (المتوسط / P95 / P99)|Latence de réponse (moyenne / P95 / P99)|Response latency (avg / P95 / P99)',
  'perfMon.chart.saturationTitle':
    'التشبع والأخطاء عبر الزمن|Saturation et erreurs dans le temps|Saturation & errors over time',
  'perfMon.chart.metric.p95':
    'P95|P95|P95',
  'perfMon.chart.metric.p99':
    'P99|P99|P99',
  'perfMon.chart.metric.avg':
    'المتوسط|Moyenne|Average',
  'perfMon.chart.metric.rps':
    'طلبات/ثانية|Requêtes/s|Requests/s',
  'perfMon.chart.empty':
    'لا توجد عينات بعد — انتظر إغلاق أول دقيقة قياس.|Aucun échantillon pour l’instant — attendez la première minute.|No samples yet — wait for the first minute to close.',
  'perfMon.series.cpu':
    'المعالج %|CPU %|CPU %',
  'perfMon.series.ram':
    'الذاكرة (م.ب)|RAM (Mo)|RAM (MB)',
  'perfMon.series.lag':
    'تأخر الحلقة (م.ث)|Lag boucle (ms)|Loop lag (ms)',
  'perfMon.series.err':
    'أخطاء/دقيقة|Erreurs/min|Errors/min',

  // ─── perfMon — routes ──
  'perfMon.slowestRoutes':
    'أبطأ المسارات|Routes les plus lentes|Slowest routes',
  'perfMon.route.path':
    'المسار|Chemin|Path',
  'perfMon.route.count':
    'العدد|Nombre|Count',
  'perfMon.route.errors':
    'الأخطاء|Erreurs|Errors',
  'perfMon.route.avgMs':
    'المتوسط (م.ث)|Moy. (ms)|Avg (ms)',
  'perfMon.route.maxMs':
    'الأقصى (م.ث)|Max (ms)|Max (ms)',
  'perfMon.routes.empty':
    'لا مسارات بطيئة مسجلة بعد.|Aucune route lente enregistrée.|No slow routes recorded yet.',

  // ─── perfMon — E2E events tab ──
  'perfMon.events.pendingTitle':
    'بانتظار تأكيد الاستلام|En attente d’accusé de réception|Pending acknowledgment',
  'perfMon.events.ackTitle':
    'مهلة التأكيد|Délai d’accusé|Ack timeout',
  'perfMon.events.socketsTitle':
    'الاتصالات الحية|Sockets actifs|Live sockets',
  'perfMon.events.avgMs':
    'متوسط الوصول (م.ث)|Latence moy. (ms)|Avg latency (ms)',
  'perfMon.events.count':
    'عدد الأحداث|Événements|Events',
  'perfMon.events.delivered':
    'مُسلَّم|Livrés|Delivered',
  'perfMon.events.undelivered':
    'غير مُسلَّم|Non livrés|Undelivered',
  'perfMon.events.lastMs':
    'آخر قياس (م.ث)|Dernier (ms)|Last (ms)',
  'perfMon.events.recent':
    'القياسات الأخيرة|Mesures récentes|Recent measurements',
  'perfMon.events.empty.title':
    'لم تُبثَّ أحداث حساسة للزمن بعد.|Aucun événement sensible à la latence diffusé.|No latency-sensitive events broadcast yet.',
  'perfMon.events.empty.body':
    'سيظهر قياس زمن الوصول فور ضغط «الاتصال بالتالي» أو حدوث حجز إلكتروني جديد.|La mesure apparaîtra dès qu’un « appeler le suivant » ou une réservation en ligne aura lieu.|Measurements appear as soon as “call next” is pressed or an online booking is created.',
  'perfMon.events.kind.queue-called':
    'الاتصال بالتالي → هاتف العميل|Appel suivant → téléphone client|Call next → customer phone',
  'perfMon.events.kind.notification-your-turn':
    'إشعار «دورك» → الهاتف|Notification « à vous » → téléphone|“Your turn” push → phone',
  'perfMon.events.kind.notification-turn-approaching':
    'إشعار «اقترب دورك» → الهاتف|Notification « tour proche » → téléphone|“Turn approaching” push → phone',
  'perfMon.events.kind.reservation-created':
    'الحجز الإلكتروني → سطح المكتب|Réservation en ligne → bureau|Online booking → agency desktop',

  // ─── perfMon — connections tab ──
  'perfMon.conn.activeTitle':
    'الاتصالات المفتوحة الآن|Connexions actives|Active connections',
  'perfMon.conn.total':
    'الإجمالي|Total|Total',
  'perfMon.conn.connects':
    'اتصالات (آخر دقيقة)|Connexions (1 min)|Connects (last min)',
  'perfMon.conn.disconnects':
    'انقطاعات (آخر دقيقة)|Déconnexions (1 min)|Disconnects (last min)',
  'perfMon.conn.unexpected':
    'انقطاعات غير متوقعة|Déconnexions inattendues|Unexpected disconnects',
  'perfMon.conn.recentTitle':
    'الانقطاعات الأخيرة|Déconnexions récentes|Recent disconnects',
  'perfMon.conn.empty':
    'لا انقطاعات مسجلة.|Aucune déconnexion enregistrée.|No disconnects recorded.',
  'perfMon.conn.unexpectedBadge':
    'غير متوقعة|Inattendue|Unexpected',
  'perfMon.conn.expected':
    'متوقعة|Attendue|Expected',
  'perfMon.conn.kind.device':
    'جهاز / شاشة عرض|Appareil / écran|Device / screen',
  'perfMon.conn.kind.admin':
    'مسؤول المنصة|Admin plateforme|Platform admin',
  'perfMon.conn.kind.owner':
    'صاحب الوكالة|Propriétaire d’agence|Agency owner',
  'perfMon.conn.kind.staff':
    'موظف الوكالة|Personnel d’agence|Agency staff',
  'perfMon.conn.kind.customer':
    'عميل|Client|Customer',
  'perfMon.conn.kind.anon':
    'زائر / كيوسك|Anonyme / kiosque|Anon / kiosk',

  // ─── perfMon — maintenance window ──
  'perfMon.maintenance.title':
    'نافذة الصيانة المخططة|Fenêtre de maintenance planifiée|Planned maintenance window',
  'perfMon.maintenance.desc':
    'أثناء تفعيلها تُستثنى كل انقطاعات الاتصال من عدّاد «غير المتوقع» — انقطاع مُخطط (outage) معلن مسبقاً.|Pendant la fenêtre, toutes les déconnexions sont comptées « attendues » — une panne planifiée et déclarée.|While enabled every disconnect is excluded from the “unexpected” counter — a declared, planned outage.',
  'perfMon.maintenance.banner':
    'نافذة صيانة مفعلة الآن — مراقبة الانقطاعات غير المتوقعة معطّلة مؤقتاً.|Fenêtre de maintenance ACTIVE — la surveillance des déconnexions inattendues est suspendue.|Maintenance window ACTIVE — unexpected-disconnect monitoring is suspended.',
  'perfMon.maintenance.enable':
    'تفعيل نافذة الصيانة|Activer la fenêtre de maintenance|Enable maintenance window',
  'perfMon.maintenance.note':
    'سبب الصيانة (يُسجَّل في سجل المراقبة)|Motif de la maintenance (journalisé)|Maintenance reason (logged to the monitoring stream)',
  'perfMon.maintenance.notePlaceholder':
    'مثال: ترقية الخادم الساعة 02:00|Ex. : mise à jour du serveur à 02:00|e.g. server upgrade at 02:00',
  'perfMon.maintenance.updatedAt':
    'آخر تحديث|Mise à jour|Updated',
  'perfMon.maintenance.save':
    'حفظ|Enregistrer|Save',
  'perfMon.maintenance.saved':
    'تم حفظ حالة نافذة الصيانة|État de la fenêtre de maintenance enregistré|Maintenance window state saved',

  // ─── perfMon — load tests ──
  'perfMon.loadtest.title':
    'محرك اختبارات الحمل (k6)|Moteur de tests de charge (k6)|Load-test engine (k6)',
  'perfMon.loadtest.desc':
    'أربعة سيناريوهات جاهزة تشتغل داخل المنصة ضد الخادم الحقيقي، وبمجرد جمع النتائج تُنظَّف كل بقايا الاختبار تلقائياً وبتحقق.|Quatre scénarios prêts, exécutés en plateforme contre le vrai serveur ; dès que les résultats sont collectés, toutes les traces sont nettoyées automatiquement avec vérification.|Four ready-made scenarios run in-platform against the real server; once results are collected, every residue is cleaned automatically and verified.',
  'perfMon.loadtest.islandNote':
    'كل بيانات الاختبار تُنشأ داخل جزيرة [LOADTEST] معزولة ولا تختلط ببيانات العملاء أبداً، وتُحذف بالكامل بعد كل تشغيل.|Toutes les données de test vivent dans l’îlot [LOADTEST] isolé — jamais mélangées aux données clients — et sont supprimées après chaque exécution.|All test data lives inside an isolated [LOADTEST] island, never mixed with customer data, and is fully deleted after every run.',
  'perfMon.loadtest.type.STRESS':
    'اختبار الإجهاد|Test de stress|Stress test',
  'perfMon.loadtest.type.LOAD':
    'اختبار الحمل|Test de charge|Load test',
  'perfMon.loadtest.type.SPIKE':
    'اختبار القفزة|Test de pic|Spike test',
  'perfMon.loadtest.type.SOAK':
    'اختبار التحمل الطويل|Test d’endurance|Soak test',
  'perfMon.loadtest.desc.STRESS':
    'زيادة متدرجة حتى 300% من الهدف لمعرفة نقطة الانهيار.|Montée par paliers jusqu’à 300 % de la cible pour trouver le point de rupture.|Escalating steps up to 300% of target to find the breaking point.',
  'perfMon.loadtest.desc.LOAD':
    'ارتفاع إلى الحمل المستهدف، ثبات، ثم هبوط — القياس المرجعي.|Montée à la charge cible, palier, puis redescente — la mesure de référence.|Ramp to target load, hold, then ramp down — the reference measurement.',
  'perfMon.loadtest.desc.SPIKE':
    'قفزة مفاجئة ثلاثية ثم عودة للأساس — هل يتعافى الخادم؟|Pic soudain ×3 puis retour à la base — le serveur récupère-t-il ?|Sudden 3× spike then back to baseline — does the server recover?',
  'perfMon.loadtest.desc.SOAK':
    'حمل متوسط مستمر طوال النافذة لكشف التسريبات والتحلل البطيء.|Charge modérée soutenue pour détecter fuites mémoire et dégradation lente.|Sustained moderate load to expose memory leaks and slow degradation.',
  'perfMon.loadtest.vus':
    'مستخدمون افتراضيون|Utilisateurs virtuels|Virtual users',
  'perfMon.loadtest.duration':
    'المدة (ثانية)|Durée (s)|Duration (s)',
  'perfMon.loadtest.rpsTarget':
    'هدف الطلبات/ثانية|Cible requêtes/s|RPS target',
  'perfMon.loadtest.start':
    'بدء الاختبار|Lancer le test|Start test',
  'perfMon.loadtest.fixtures':
    'بيانات جزيرة الاختبار|Données de l’îlot de test|Test island data',
  'perfMon.loadtest.started':
    'بدأ الاختبار — النتائج ستظهر عند الاكتمال|Test lancé — les résultats arriveront à la fin|Test started — results arrive on completion',
  'perfMon.loadtest.alreadyRunning':
    'هناك اختبار جارٍ بالفعل — ألغه أولاً|Un test est déjà en cours — annulez-le d’abord|A test is already running — cancel it first',
  'perfMon.loadtest.startFailed':
    'فشل بدء الاختبار|Échec du lancement du test|Failed to start the test',
  'perfMon.loadtest.progress.title':
    'اختبار جارٍ الآن…|Test en cours…|Test running…',
  'perfMon.loadtest.cancel':
    'إلغاء وتنظيف البيانات|Annuler et nettoyer|Cancel & clean up',
  'perfMon.loadtest.cancelled':
    'أُلغي الاختبار ونُظفت بياناته|Test annulé et données nettoyées|Test cancelled and cleaned up',
  'perfMon.loadtest.cancelFailed':
    'فشل إلغاء الاختبار|Échec de l’annulation du test|Failed to cancel the test',
  'perfMon.loadtest.results.title':
    'نتائج آخر تشغيل|Résultats de la dernière exécution|Latest run results',
  'perfMon.loadtest.history':
    'سجل التشغيلات|Historique des exécutions|Run history',
  'perfMon.loadtest.empty':
    'لا تشغيلات بعد — ابدأ بأول اختبار حمل.|Aucune exécution — lancez un premier test.|No runs yet — start with a first load test.',
  'perfMon.loadtest.col.type':
    'النوع|Type|Type',
  'perfMon.loadtest.col.engine':
    'المحرك|Moteur|Engine',
  'perfMon.loadtest.col.status':
    'الحالة|Statut|Status',
  'perfMon.loadtest.col.requests':
    'الطلبات|Requêtes|Requests',
  'perfMon.loadtest.col.p95':
    'P95|P95|P95',
  'perfMon.loadtest.col.failPct':
    'فشل %|Échec %|Fail %',
  'perfMon.loadtest.col.duration':
    'المدة|Durée|Duration',
  'perfMon.loadtest.col.cleanup':
    'التنظيف|Nettoyage|Cleanup',
  'perfMon.loadtest.col.startedAt':
    'البداية|Début|Started',
  'perfMon.loadtest.kpi.requests':
    'الطلبات|Requêtes|Requests',
  'perfMon.loadtest.kpi.rpsAvg':
    'طلبات/ثانية|Requêtes/s|RPS',
  'perfMon.loadtest.kpi.failures':
    'الإخفاقات|Échecs|Failures',
  'perfMon.loadtest.cleanup.DONE':
    'تم التنظيف ✓|Nettoyé ✓|Cleaned ✓',
  'perfMon.loadtest.cleanup.FAILED':
    'فشل التنظيف|Nettoyage échoué|Cleanup failed',
  'perfMon.loadtest.cleanup.PENDING':
    'قيد التنظيف…|Nettoyage en cours…|Cleaning…',
  'perfMon.loadtest.detail.checks':
    'الفحوص|Vérifications|Checks',
  'perfMon.loadtest.detail.cleanup':
    'التنظيف التلقائي|Nettoyage automatique|Automatic cleanup',
  'perfMon.loadtest.detail.deleted':
    'المحذوف|Supprimé|Deleted',
  'perfMon.loadtest.detail.remaining':
    'المتبقي|Restant|Remaining',
  'perfMon.loadtest.detail.error':
    'الخطأ|Erreur|Error',
  'perfMon.loadtest.detail.triggeredBy':
    'بواسطة|Par|By',
  'perfMon.loadtest.danger.title':
    'منطقة خطرة|Zone dangereuse|Danger zone',
  'perfMon.loadtest.danger.desc':
    'حذف جزيرة [LOADTEST] بالكامل: الوكالة، الحسابات، الخدمات، وكل بيانات الاختبار المتبقية.|Supprimer tout l’îlot [LOADTEST] : agence, comptes, services et données restantes.|Delete the whole [LOADTEST] island: agency, accounts, services and leftover test data.',
  'perfMon.loadtest.danger.button':
    'حذف جزيرة الاختبار نهائياً|Supprimer définitivement l’îlot de test|Delete test island permanently',
  'perfMon.loadtest.danger.confirmTitle':
    'تأكيد حذف جزيرة الاختبار|Confirmer la suppression de l’îlot|Confirm test island deletion',
  'perfMon.loadtest.danger.confirmBody':
    'سيُحذف كل ما يخص [LOADTEST] نهائياً. العملية لا رجعة فيها.|Tout le contenu de [LOADTEST] sera supprimé définitivement. Action irréversible.|Everything under [LOADTEST] will be permanently deleted. This cannot be undone.',
  'perfMon.loadtest.danger.confirmAction':
    'حذف نهائي|Supprimer définitivement|Delete permanently',
  'perfMon.loadtest.danger.done':
    'حُذفت جزيرة الاختبار بالكامل|Îlot de test entièrement supprimé|Test island fully deleted',
  'perfMon.loadtest.danger.failed':
    'فشل حذف جزيرة الاختبار|Échec de la suppression de l’îlot|Failed to delete the test island',

  // ─── perfMon — traces & logs tab ──
  'perfMon.traces.title':
    'تتبع الطلبات البطيئة والفاشلة|Traces des requêtes lentes et échouées|Slow & failed request traces',
  'perfMon.traces.desc':
    'آخر الطلبات التي استغرقت ثانية كاملة أو أكثر أو فشلت — لماذا تأخر الرد؟|Les dernières requêtes ≥ 1 s ou en échec — pourquoi la réponse a tardé ?|Recent requests that took ≥1s or failed — why the response was late.',
  'perfMon.traces.slowBadge':
    'بطيء|Lent|Slow',
  'perfMon.traces.failedBadge':
    'فاشل|Échec|Failed',
  'perfMon.traces.empty':
    'لا تتبع بعد — لا طلبات بطيئة ولا فاشلة.|Aucune trace — rien de lent ni d’échoué.|No traces yet — nothing slow or failed.',
  'perfMon.logs.title':
    'سجل العملية الحي|Journal du processus en direct|Live process log',
  'perfMon.logs.desc':
    'أسطر console الخادم الأخيرة مع تصفية المستوى (الأرشيف الكامل في مدير السجلات).|Dernières lignes console du serveur avec filtre de niveau (l’archive complète vit dans le gestionnaire de journaux).|Recent server console lines with level filter (the full archive lives in the Logs Manager).',
  'perfMon.logs.level.all':
    'الكل|Tout|All',
  'perfMon.logs.level.info':
    'معلومات|Info|Info',
  'perfMon.logs.level.warn':
    'تحذير|Avertissement|Warn',
  'perfMon.logs.level.error':
    'خطأ|Erreur|Error',
  'perfMon.logs.empty':
    'لا أسطر بعد.|Aucune ligne.|No lines yet.',

  // ─── perfMon — MetricHint tooltips (the "?" on every metric) ──
  'perfMon.hint.requests':
    'عدد طلبات HTTP المكتملة خلال آخر دقيقة تقريباً (كل مسارات /api ما عدا فحوص الصحة).|Nombre de requêtes HTTP terminées sur la dernière minute environ (tous les chemins /api hors sondes de santé).|Completed HTTP requests over roughly the last minute (all /api paths except health probes).',
  'perfMon.hint.avgMs':
    'متوسط زمن استجابة الطلب بالمللي ثانية خلال النافذة الحية.|Durée moyenne de réponse en millisecondes sur la fenêtre live.|Average request response time in milliseconds over the live window.',
  'perfMon.hint.p50':
    'الوسيط: نصف الطلبات أسرع من هذا الزمن — ما يشعر به العميل المعتاد.|Médiane : la moitié des requêtes sont plus rapides — ce que ressent le client habituel.|Median: half of the requests are faster — what the typical customer feels.',
  'perfMon.hint.p95':
    '95% من الطلبات أسرع من هذا الزمن — المؤشر الأساسي لجودة التجربة.|95 % des requêtes sont plus rapides — l’indicateur clé de la qualité perçue.|95% of requests are faster than this — the key user-experience indicator.',
  'perfMon.hint.p99':
    '99% من الطلبات أسرع من هذا الزمن — يكشف الذيل البطيء وأسوأ تجربة عميل.|99 % des requêtes sont plus rapides — révèle la traîne lente et la pire expérience.|99% of requests are faster — exposes the slow tail and worst-case experience.',
  'perfMon.hint.rps':
    'معدل الطلبات في الثانية خلال النافذة الحية — نبض الحمل على الخادم.|Taux de requêtes par seconde sur la fenêtre live — le pouls de la charge serveur.|Requests-per-second rate over the live window — the server load pulse.',
  'perfMon.hint.errorRate':
    'نسبة الطلبات المنتهية بخطأ 4xx أو 5xx خلال النافذة الحية.|Part des requêtes terminées en 4xx ou 5xx sur la fenêtre live.|Share of requests ending in 4xx or 5xx over the live window.',
  'perfMon.hint.errors4xx':
    'طلبات فشلت بسبب العميل: تحقق ناقص، صلاحيات، طلب غير صالح، أو مورد غير موجود.|Requêtes échouées côté client : validation, permissions, requête invalide ou ressource absente.|Requests failed client-side: validation, permissions, bad request or missing resource.',
  'perfMon.hint.errors5xx':
    'طلبات فشلت بسبب الخادم نفسه — كل واحدة منها تستحق النظر فوراً.|Requêtes échouées côté serveur — chacune mérite d’être examinée immédiatement.|Requests failed server-side — each one deserves immediate attention.',
  'perfMon.hint.cpu':
    'نسبة استخدام المعالج على مستوى العملية خلال آخر عشر ثوانٍ.|Utilisation du processeur au niveau du processus sur les 10 dernières secondes.|Process-level CPU utilisation over the last ten seconds.',
  'perfMon.hint.ram':
    'الذاكرة المقيمة للعملية (RSS) بالميغابايت — نموها المستمر يعني تسرباً.|Mémoire résidente du processus (RSS) en Mo — une croissance continue signale une fuite.|Process resident memory (RSS) in MB — continuous growth means a leak.',
  'perfMon.hint.eventLoop':
    'تأخر حلقة الأحداث: ارتفاعه يعني خادماً مشبعاً لا يواكب الطلبات (أشهر سبب لـ«شاشة التحميل»).|Lag de la boucle d’événements : élevé = serveur saturé qui ne suit plus (la cause n°1 de l’écran de chargement).|Event-loop lag: high means a saturated server that can’t keep up (the classic stuck-loading cause).',
  'perfMon.hint.dbLatency':
    'زمن استعلام SELECT 1 على قاعدة البيانات — مقياس صحة الاتصال والشبكة الداخلية.|Latence d’un SELECT 1 sur la base — santé de la connexion et du réseau interne.|Latency of a SELECT 1 probe — database connection and internal network health.',
  'perfMon.hint.inflight':
    'الطلبات المفتوحة حالياً التي لم تُجب بعد؛ التصاقها فوق قيمة عالية يعني اختناقاً.|Requêtes actuellement ouvertes sans réponse ; bloquées longtemps = saturation.|Requests currently open without a response; stuck high = bottleneck.',
  'perfMon.hint.sockets':
    'عدد اتصالات Socket.IO المفتوحة الآن عبر كل الأجهزة والعملاء.|Nombre de sockets Socket.IO actuellement ouverts, tous appareils et clients.|Open Socket.IO connections right now across all devices and clients.',
  'perfMon.hint.routeAvg':
    'أبطأ المسارات حسب إجمالي الوقت المستهلك (العدد × المتوسط) — أين يذهب وقت الخادم؟|Routes les plus coûteuses en temps total (nombre × moyenne) — où passe le temps serveur ?|Slowest routes by total time spent (count × avg) — where the server time goes.',
  'perfMon.hint.dayAvg':
    'متوسط آخر 24 ساعة محسوب من عينات الدقيقة المحفوظة في قاعدة البيانات.|Moyenne des 24 dernières heures, calculée depuis les échantillons minute conservés en base.|24-hour average computed from the persisted per-minute samples in the database.',
  'perfMon.hint.eventLatency':
    'الزمن من لحظة بث الحدث من الخادم حتى تأكيد العميل استلامه — مقاس بساعة الخادم، بلا انحراف ساعات الأجهزة.|Temps entre la diffusion serveur et l’accusé du client — mesuré à l’horloge du serveur, sans décalage d’horloges.|Time from server broadcast to client acknowledgment — measured on the server clock, no device clock skew.',
  'perfMon.hint.pendingNow':
    'أحداث أُرسلت وما زالت تنتظر تأكيد الاستلام من العميل.|Événements diffusés encore en attente d’accusé du client.|Events broadcast and still awaiting the client’s acknowledgment.',
  'perfMon.hint.ackTimeout':
    'المهلة (30 ثانية) قبل اعتبار الحدث غير مُسلَّم — عميل مغلق أو شبكة مقطوعة.|Délai (30 s) avant de déclarer l’événement non livré — client fermé ou réseau coupé.|Timeout (30s) before an event counts as undelivered — closed client or dead network.',
  'perfMon.hint.delivered':
    'أكد العميل استلام الحدث ومعالجته خلال المهلة.|Le client a accusé réception (et traitement) dans le délai.|The client acknowledged receiving and processing the event within the timeout.',
  'perfMon.hint.undelivered':
    'لم يصل أي تأكيد قبل المهلة — الهاتف مغلق أو الاتصال انقطع أو الإشعار لم يُعرض.|Aucun accusé avant le délai — téléphone éteint, connexion perdue ou notification non affichée.|No acknowledgment before the timeout — phone closed, connection lost, or notification never displayed.',
  'perfMon.hint.lastMs':
    'آخر زمن وصول مقاس لهذا النوع من الأحداث.|Dernière latence mesurée pour ce type d’événement.|Most recent measured latency for this event kind.',
  'perfMon.hint.activeSockets':
    'الاتصالات المفتوحة الآن موزعة حسب نوع العميل (جهاز، مسؤول، مالك، موظف، عميل، زائر).|Connexions ouvertes par type de client (appareil, admin, propriétaire, personnel, client, anonyme).|Open connections broken down by client kind (device, admin, owner, staff, customer, anon).',
  'perfMon.hint.connects':
    'اتصالات جديدة خلال الدقيقة الأخيرة — قفزاتها المتكررة قد تعني إعادة اتصال قسرية.|Nouvelles connexions sur la dernière minute — des pics répétés trahissent des reconnexions forcées.|New connections in the last minute — repeated spikes hint at forced reconnects.',
  'perfMon.hint.disconnects':
    'إغلاقات اتصال خلال الدقيقة الأخيرة من كل الأنواع.|Fermetures de connexion sur la dernière minute, tous types.|Connection closures in the last minute, all kinds.',
  'perfMon.hint.unexpected':
    'انقطاعات خارج نوافذ الصيانة المعلنة — أي فقدان اتصال حقيقي لم يكن مخططاً له. أثناء نافذة الصيانة تُستثنى تلقائياً.|Déconnexions hors fenêtres de maintenance déclarées — toute perte réelle non planifiée. Pendant la maintenance, elles sont exclues automatiquement.|Disconnects outside declared maintenance windows — real unplanned connection loss. During a maintenance window they are excluded automatically.',
  'perfMon.hint.durationSec':
    'مدة جلسة الاتصال قبل الانقطاع بالثواني.|Durée de la session avant déconnexion, en secondes.|Session duration before the disconnect, in seconds.',
  'perfMon.hint.vus':
    'المستخدمون الافتراضيون — أقصى تزامن محاكى في الاختبار.|Utilisateurs virtuels — concurrence simulée maximale du test.|Virtual users — the test’s maximum simulated concurrency.',
  'perfMon.hint.duration':
    'المدة الكلية للاختبار بالثواني (20 ثانية إلى 60 دقيقة).|Durée totale du test en secondes (20 s à 60 min).|Total test duration in seconds (20s to 60min).',
  'perfMon.hint.rpsTarget':
    'الهدف الأقصى للطلبات/ثانية في ذروة منحنى الاختبار.|Cible maximale de requêtes/s au pic de la courbe du test.|Peak requests/second target of the test curve.',
  'perfMon.hint.fixtures':
    'الحجوزات الموجودة حالياً داخل جزيرة [LOADTEST] المعزولة — تُحذف كلها بعد كل تشغيل.|Réservations actuellement dans l’îlot [LOADTEST] isolé — toutes supprimées après chaque exécution.|Reservations currently inside the isolated [LOADTEST] island — all removed after every run.',
  'perfMon.hint.loadtestRequests':
    'إجمالي طلبات HTTP التي أدّاها الاختبار عبر كل السيناريو.|Total de requêtes HTTP générées par le test sur tout le scénario.|Total HTTP requests the test issued across the whole scenario.',
  'perfMon.hint.loadtestRps':
    'متوسط الطلبات/ثانية المحقق فعلياً أثناء الاختبار.|Débit moyen réel (requêtes/s) atteint pendant le test.|Average requests/second actually achieved during the test.',
  'perfMon.hint.failures':
    'الطلبات الفاشلة (أخطاء شبكة أو 5xx) ونسبتها من الإجمالي.|Requêtes en échec (erreurs réseau ou 5xx) et leur part du total.|Failed requests (network errors or 5xx) and their share of the total.',
  'perfMon.hint.logs':
    'أسطر سجل العملية الحية (info/warn/error) — اللقطة الفورية لما يطبعه الخادم.|Lignes de journal du processus en direct (info/warn/error) — l’instantané de ce que le serveur affiche.|Live process log lines (info/warn/error) — the instant snapshot of server output.',

  // ─── homeStats — admin dashboard stats & KPI card (home page) ──
  homeStatsTitle:
    'مؤشرات الأداء الحية|Indicateurs de performance en direct|Live performance indicators',
  homeStatsSubtitle:
    'صحة الخادم وجودة الخدمة في الوقت الحقيقي|Santé serveur et qualité de service en temps réel|Real-time server health & service quality',
  homeStatsRefresh:
    'تحديث|Actualiser|Refresh',
  homeStatsUpdated:
    'آخر تحديث|Dernière mise à jour|Updated',
  homeStatsViewDetails:
    'لوحة المراقبة الكاملة|Console de supervision complète|Full monitoring console',
  homeStatsRequests:
    'الطلبات (الدقيقة)|Requêtes (1 min)|Requests (1 min)',
  homeStatsAvgMs:
    'متوسط الاستجابة|Réponse moyenne|Avg response',
  homeStatsErrorRate:
    'نسبة الأخطاء|Taux d’erreur|Error rate',
  homeStatsE2eCall:
    'الاتصال → الهاتف|Appel → téléphone|Call → phone',
  homeStatsE2eBooking:
    'الحجز → سطح المكتب|Réservation → bureau|Booking → desktop',
  homeStatsDisconnects:
    'انقطاعات غير متوقعة (24س)|Déconnexions inattendues (24 h)|Unexpected disconnects (24h)',
  homeStatsBackupTitle:
    'آخر نسخة احتياطية|Dernière sauvegarde|Last backup',
  homeStatsBackupNone:
    'لا نسخ احتياطية بعد|Aucune sauvegarde|No backups yet',
  homeStatsBackupNext:
    'النسخ التلقائي القادم|Prochaine sauvegarde auto|Next auto backup',
  homeStatsBackupAutoOff:
    'النسخ التلقائي معطّل|Sauvegarde auto désactivée|Auto backup disabled',
  homeStatsBackupRunning:
    'جارٍ النسخ الاحتياطي الآن…|Sauvegarde en cours…|Backup running now…',
  homeStatsMaintenanceActive:
    'نافذة صيانة مفعلة|Fenêtre de maintenance active|Maintenance window active',
  homeStatsNoDataYet:
    'لا قياسات بعد — تظهر المؤشرات بعد أول استخدام فعلي.|Aucune mesure — les indicateurs apparaîtront après la première utilisation.|No measurements yet — indicators appear after the first real usage.',
  homeStatsUnavailable:
    'خدمة المراقبة غير متاحة|Service de supervision indisponible|Monitoring service unavailable',
  homeStatsHintRequests:
    'الطلبات المكتملة خلال آخر دقيقة تقريباً؛ وبجانبها متوسط 24 ساعة من العينات المحفوظة.|Requêtes terminées sur la dernière minute ; à côté, la moyenne 24 h des échantillons conservés.|Completed requests over the last minute; beside it, the 24h average from persisted samples.',
  homeStatsHintE2eCall:
    'الزمن من ضغط زر «الاتصال بالتالي» في جهاز الوكالة حتى تأكيد ظهور الإشعار على هاتف العميل.|Temps entre le clic « appeler le suivant » côté agence et la confirmation d’affichage sur le téléphone du client.|Time from pressing “call next” at the agency until the notification is confirmed displayed on the customer’s phone.',
  homeStatsHintE2eBooking:
    'الزمن من تأكيد الحجز الإلكتروني في تطبيق العميل حتى ظهوره المؤكد على شاشة الوكالة.|Temps entre la réservation en ligne du client et son apparition confirmée sur l’écran de l’agence.|Time from the online booking confirmation until it is confirmed visible on the agency screen.',
  homeStatsHintDisconnects:
    'انقطاعات اتصال حقيقية خارج نوافذ الصيانة خلال 24 ساعة — كل واحدة تعني جهازاً أو عميلاً فقد الاتصال فجأة.|Déconnexions réelles hors fenêtres de maintenance sur 24 h — chacune = un appareil ou client perdu subitement.|Real disconnects outside maintenance windows in 24h — each one is a device or client that suddenly lost connection.',
  homeStatsHintBackup:
    'آخر نسخة احتياطية مكتملة: نوعها، وقتها، مدتها وحجمها — وإن كان النسخ التلقائي مفعلاً يظهر موعده القادم.|Dernière sauvegarde terminée : type, horodatage, durée et taille — si la sauvegarde auto est activée, la prochaine échéance s’affiche.|Last completed backup: type, timestamp, duration and size — when auto backup is enabled, the next scheduled run is shown.',
  homeStatsHintMaintenance:
    'أثناء نافذة الصيانة المعلنة تُستثنى انقطاعات الاتصال من عدّاد «غير المتوقع» (outage مخطط له).|Pendant une fenêtre de maintenance déclarée, les déconnexions sont exclues du compteur « inattendu » (panne planifiée).|During a declared maintenance window, disconnects are excluded from the “unexpected” counter (planned outage).',

  // ─── Logs Manager: "Monitoring" tab (the _monitoring stream) ──
  logsManagerTabMonitoring:
    'المراقبة|Surveillance|Monitoring',
  monLogsTitle:
    'أحداث محرك المراقبة|Événements du moteur de supervision|Monitoring engine events',
  monLogsDesc:
    'نوافذ الصيانة، الانقطاعات غير المتوقعة، دورة اختبارات k6 ونتائج التنظيف التلقائي، وحالة النسخ الاحتياطي والاستعادة والدفع الخارجي.|Fenêtres de maintenance, déconnexions inattendues, cycle des tests k6 et verdicts de nettoyage automatique, état des sauvegardes, restaurations et envois externes.|Maintenance windows, unexpected disconnects, k6 test lifecycle + automatic-cleanup verdicts, and backup/restore/push outcomes.',
  monLogsKind:
    'النوع|Type|Kind',
  monLogsEmpty:
    'لا أحداث مراقبة بعد — ستظهر هنا بمجرد أول حدث (صيانة، انقطاع، اختبار، نسخة احتياطية).|Aucun événement de supervision — le premier (maintenance, déconnexion, test, sauvegarde) apparaîtra ici.|No monitoring events yet — the first one (maintenance, disconnect, test, backup) will appear here.',
  monLogsFilterAll:
    'كل الأنواع|Tous les types|All kinds',
  'monKind.maintenance':
    'نافذة صيانة|Fenêtre de maintenance|Maintenance window',
  'monKind.connection':
    'انقطاع اتصال|Déconnexion|Connection drop',
  'monKind.loadtest':
    'اختبار حمل|Test de charge|Load test',
  'monKind.backup':
    'نسخ احتياطي|Sauvegarde|Backup',
  'monKind.restore':
    'استعادة|Restauration|Restore',
  'monKind.push':
    'دفع نسخة خارجية|Envoi de sauvegarde|Backup push',
  'monKind.e2e':
    'زمن وصول|Latence E2E|E2E latency',
} as const;

export type MonitoringAdditionKey = keyof typeof I18N_ADDITIONS_07250;

/** Split each `ar|fr|en` pipe value into per-language partials. */
export function splitAdditions07250ByLanguage(): {
  ar: Partial<Record<TranslationKeys | MonitoringAdditionKey, string>>;
  fr: Partial<Record<TranslationKeys | MonitoringAdditionKey, string>>;
  en: Partial<Record<TranslationKeys | MonitoringAdditionKey, string>>;
} {
  const ar: Record<string, string> = {};
  const fr: Record<string, string> = {};
  const en: Record<string, string> = {};
  for (const [key, value] of Object.entries(I18N_ADDITIONS_07250)) {
    const parts = String(value).split('|');
    ar[key] = parts[0] ?? '';
    fr[key] = parts[1] ?? parts[0] ?? '';
    en[key] = parts[2] ?? parts[0] ?? '';
  }
  return { ar, fr, en } as ReturnType<typeof splitAdditions07250ByLanguage>;
}
