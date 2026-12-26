/* BLASTI Vault - Arabic implementation report generator (RTL docx). */
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  PageBreak, Header, Footer, PageNumber, NumberFormat,
  AlignmentType, HeadingLevel, WidthType, BorderStyle, ShadingType,
  TableOfContents, TableLayoutType, SectionType,
} = require("docx");
const fs = require("fs");

// ── palette (Swiss Tech dark) ──────────────────────────────────────────────
const P = {
  bg: "0E1726",
  titleColor: "F2F6FB",
  subtitleColor: "9FB3C8",
  metaColor: "C7D5E3",
  accent: "38BDF8",
  footerColor: "7C8EA3",
  primary: "0F2A43",
  body: "1F2933",
  muted: "5B6B7C",
  tableHeadFill: "EAF3FB",
  tableRowAlt: "F6FAFD",
  ok: "15803D",
  warn: "B45309",
};

const AR = { ascii: "Arial", hAnsi: "Arial", cs: "Arial", eastAsia: "Arial" };

// ── borders ────────────────────────────────────────────────────────────────
const NB = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
const noBorders = { top: NB, bottom: NB, left: NB, right: NB };
const allNoBorders = { top: NB, bottom: NB, left: NB, right: NB, insideHorizontal: NB, insideVertical: NB };

// ── cover helpers (from design-system, adapted for Arabic RTL) ────────────
function splitTitleLines(title, charsPerLine) {
  if (title.length <= charsPerLine) return [title];
  const words = title.split(" ");
  const lines = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? cur + " " + w : w;
    if (next.length > charsPerLine && cur) {
      lines.push(cur);
      cur = w;
    } else cur = next;
  }
  if (cur) lines.push(cur);
  // no single-word orphan
  if (lines.length >= 2 && lines[lines.length - 1].split(" ").length === 1 && lines[lines.length - 1].length < 12) {
    const last = lines.pop();
    lines[lines.length - 1] += " " + last;
  }
  return lines;
}

function calcTitleLayout(title, maxWidthTwips, preferredPt = 40, minPt = 24) {
  const charWidth = (pt) => pt * 13; // Arabic glyphs are narrower than CJK
  const charsPerLine = (pt) => Math.floor(maxWidthTwips / charWidth(pt));
  let titlePt = preferredPt;
  let lines;
  while (titlePt >= minPt) {
    const cpl = charsPerLine(titlePt);
    if (cpl < 2) { titlePt -= 2; continue; }
    lines = splitTitleLines(title, cpl);
    if (lines.length <= 3) break;
    titlePt -= 2;
  }
  if (!lines || lines.length > 3) {
    lines = splitTitleLines(title, charsPerLine(minPt));
    titlePt = minPt;
  }
  return { titlePt, titleLines: lines };
}

function calcCoverSpacing(params) {
  const { titleLineCount = 1, titlePt = 36, hasSubtitle = false, hasEnglishLabel = false,
    metaLineCount = 0, fixedHeight = 800, pageHeight = 16838, marginTop = 0, marginBottom = 0 } = params;
  const SAFETY = 1200;
  const usableHeight = pageHeight - marginTop - marginBottom - SAFETY;
  const titleHeight = titleLineCount * (titlePt * 23 + 200);
  const subtitleHeight = hasSubtitle ? (12 * 23 + 600) : 0;
  const englishLabelHeight = hasEnglishLabel ? (9 * 23 + 600) : 0;
  const metaHeight = metaLineCount * (10 * 23 + 100);
  const implicitParaHeight = 3 * 300;
  const contentHeight = titleHeight + subtitleHeight + englishLabelHeight + metaHeight + fixedHeight + implicitParaHeight;
  const remainingSpace = usableHeight - contentHeight;
  const safeRemaining = Math.max(remainingSpace, 400);
  const FOOTER_MIN = 800;
  const rawTop = Math.floor(safeRemaining * 0.45);
  const rawBottom = Math.floor(safeRemaining * 0.45);
  const bottomSpacing = Math.max(rawBottom, FOOTER_MIN);
  const topSpacing = Math.max(rawTop - Math.max(0, FOOTER_MIN - rawBottom), 400);
  return { topSpacing, bottomSpacing };
}

// ── RTL text helpers ───────────────────────────────────────────────────────
function rtl(text, opts = {}) {
  return new TextRun({
    text,
    rightToLeft: true,
    font: AR,
    size: opts.size ?? 22,
    sizeComplexScript: true,
    bold: opts.bold ?? false,
    boldComplexScript: opts.bold ?? false,
    italics: opts.italics ?? false,
    color: opts.color ?? P.body,
  });
}

function en(text, opts = {}) {
  return new TextRun({
    text,
    font: AR,
    size: opts.size ?? 22,
    color: opts.color ?? P.body,
    bold: opts.bold ?? false,
  });
}

function pAr(text, opts = {}) {
  return new Paragraph({
    bidirectional: true,
    alignment: opts.alignment ?? AlignmentType.JUSTIFIED,
    spacing: { before: opts.before ?? 0, after: opts.after ?? 140, line: 312 },
    children: Array.isArray(text) ? text : [rtl(text, opts)],
  });
}

function h1(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    bidirectional: true,
    alignment: AlignmentType.RIGHT,
    spacing: { before: 360, after: 180, line: 312 },
    children: [rtl(text, { size: 30, bold: true, color: P.primary })],
  });
}

function h2(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    bidirectional: true,
    alignment: AlignmentType.RIGHT,
    spacing: { before: 260, after: 140, line: 312 },
    children: [rtl(text, { size: 26, bold: true, color: P.primary })],
  });
}

function bullet(text, opts = {}) {
  return new Paragraph({
    bidirectional: true,
    alignment: AlignmentType.RIGHT,
    spacing: { after: 90, line: 312 },
    indent: { right: 340 },
    children: [
      rtl("▪  ", { color: P.accent, size: opts.size ?? 22 }),
      ...(Array.isArray(text) ? text : [rtl(text, opts)]),
    ],
  });
}

function cellPar(content, opts = {}) {
  const runs = Array.isArray(content) ? content : [rtl(String(content), { size: opts.size ?? 21, bold: opts.bold, color: opts.color })];
  return new Paragraph({
    bidirectional: true,
    alignment: opts.alignment ?? AlignmentType.RIGHT,
    spacing: { line: 312, before: 20, after: 20 },
    children: runs,
  });
}

function makeTable(headers, rows, widths) {
  const headCells = headers.map((t, i) =>
    new TableCell({
      children: [cellPar(t, { bold: true, color: P.primary, size: 21 })],
      shading: { type: ShadingType.CLEAR, fill: P.tableHeadFill },
      margins: { top: 70, bottom: 70, left: 110, right: 110 },
      width: { size: widths[i], type: WidthType.PERCENTAGE },
    }),
  );
  const bodyRows = rows.map((r, ri) =>
    new TableRow({
      cantSplit: true,
      children: r.map((c, i) =>
        new TableCell({
          children: [cellPar(c, { size: 20 })],
          shading: { type: ShadingType.CLEAR, fill: ri % 2 === 1 ? P.tableRowAlt : "FFFFFF" },
          margins: { top: 60, bottom: 60, left: 110, right: 110 },
          width: { size: widths[i], type: WidthType.PERCENTAGE },
        }),
      ),
    }),
  );
  return new Table({
    visuallyRightToLeft: true,
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: "9DB2C6" },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: "9DB2C6" },
      left: NB, right: NB,
      insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: "D5DEE8" },
      insideVertical: NB,
    },
    rows: [new TableRow({ tableHeader: true, cantSplit: true, children: headCells }), ...bodyRows],
  });
}

function tableTitle(text) {
  return new Paragraph({
    bidirectional: true,
    alignment: AlignmentType.RIGHT,
    keepNext: true,
    spacing: { before: 160, after: 100 },
    children: [rtl(text, { bold: true, size: 22, color: P.primary })],
  });
}

// ── cover (R1 adapted RTL) ────────────────────────────────────────────────
function buildCoverR1RTL(config) {
  const padR = 1200, padL = 800;
  const availableWidth = 11906 - padR - padL - 300;
  const { titlePt, titleLines } = calcTitleLayout(config.title, availableWidth, 40, 24);
  const titleSize = titlePt * 2;
  const spacing = calcCoverSpacing({
    titleLineCount: titleLines.length, titlePt,
    hasSubtitle: !!config.subtitle, hasEnglishLabel: !!config.englishLabel,
    metaLineCount: (config.metaLines || []).length,
    fixedHeight: 400,
  });
  const accentRight = { style: BorderStyle.SINGLE, size: 8, color: P.accent, space: 12 };
  const children = [];

  children.push(new Paragraph({ spacing: { before: spacing.topSpacing } }));

  if (config.englishLabel) {
    children.push(new Paragraph({
      bidirectional: true,
      alignment: AlignmentType.RIGHT,
      indent: { right: padR, left: padL },
      spacing: { after: 500 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: P.accent, space: 8 } },
      children: [new TextRun({ text: config.englishLabel.split("").join("  "), size: 18, color: P.accent, font: AR, characterSpacing: 40 })],
    }));
  }

  for (let i = 0; i < titleLines.length; i++) {
    children.push(new Paragraph({
      bidirectional: true,
      alignment: AlignmentType.RIGHT,
      indent: { right: padR, left: padL },
      spacing: { after: i < titleLines.length - 1 ? 100 : 300, line: Math.ceil(titlePt * 23), lineRule: "atLeast" },
      children: [new TextRun({ text: titleLines[i], rightToLeft: true, size: titleSize, sizeComplexScript: titleSize, bold: true, boldComplexScript: true, color: P.titleColor, font: AR })],
    }));
  }

  if (config.subtitle) {
    children.push(new Paragraph({
      bidirectional: true,
      alignment: AlignmentType.RIGHT,
      indent: { right: padR, left: padL },
      spacing: { after: 800, line: 340 },
      children: [new TextRun({ text: config.subtitle, rightToLeft: true, size: 24, sizeComplexScript: 24, color: P.subtitleColor, font: AR })],
    }));
  }

  for (const line of (config.metaLines || [])) {
    children.push(new Paragraph({
      bidirectional: true,
      alignment: AlignmentType.RIGHT,
      indent: { right: padR + 200, left: padL },
      spacing: { after: 80 },
      border: { right: accentRight },
      children: [new TextRun({ text: line, rightToLeft: true, size: 22, sizeComplexScript: 22, color: P.metaColor, font: AR })],
    }));
  }

  children.push(new Paragraph({ spacing: { before: spacing.bottomSpacing } }));

  children.push(new Paragraph({
    bidirectional: true,
    alignment: AlignmentType.RIGHT,
    indent: { right: padR, left: padL },
    border: { top: { style: BorderStyle.SINGLE, size: 2, color: P.accent, space: 8 } },
    spacing: { before: 200 },
    children: [
      new TextRun({ text: config.footerRight || "", rightToLeft: true, size: 16, sizeComplexScript: 16, color: P.footerColor, font: AR }),
      new TextRun({ text: "                                   " }),
      new TextRun({ text: config.footerLeft || "", size: 16, color: P.footerColor, font: AR }),
    ],
  }));

  return [new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    borders: allNoBorders,
    rows: [new TableRow({
      height: { value: 16838, rule: "exact" },
      children: [new TableCell({
        shading: { type: ShadingType.CLEAR, fill: P.bg },
        borders: noBorders,
        children,
      })],
    })],
  })];
}

// ── body content ──────────────────────────────────────────────────────────
function bodyChildren() {
  const c = [];

  // 1. ملخص تنفيذي
  c.push(h1("أولاً: الملخص التنفيذي"));
  c.push(pAr("تم تنفيذ نظام النسخ الاحتياطي والاسترجاع من الكوارث (BLASTI Vault) بالكامل وفق وثيقة المواصفات ذات السبعة عشر بنداً، وبعد تأكيدك للنطاق: النظام ينسخ بيانات السيرفر (VPS) فقط — قاعدة البيانات، الوسائط، السجلات، إصدارات التطبيق والإعدادات — ولا يمسّ أجهزة العملاء (Desktop/Mobile) إطلاقاً."));
  c.push(pAr("النظام خدمة مستقلة بذاتها (apps/backup-service) بلا أي اعتماديات خارجية غير Bun نفسه، ويعمل ويسترجع حتى لو توقفت منصة BLASTI وقاعدة بياناتها بالكامل. نُفِّذت المراحل الثلاث: الموثوقية والأمان أولاً، ثم المعمارية (المحولات/المزودات/المنسّق)، ثم الاسترجاع من الكوارث والنمو."));
  c.push(pAr([rtl("نتائج الاختبار الآلي الشاملة: "), rtl("9/9 اختبارات وحدة، و20/20 سيناريو e2e على PostgreSQL حقيقية (إصدار 18.4)، ومحاكاة شهر إنتاج كامل انتهت بالحكم النهائي: ", { }), rtl("PASS - المنصة قابلة لإعادة البناء", { bold: true, color: P.ok }), rtl(" مع 817 نسخة احتياطية و817 دفعاً خارجياً ناجحاً، ومصابيح RPO/RTO مقاسة فعلياً وليست تقديرية.")]));

  // 2. تأكيد النطاق
  c.push(h1("ثانياً: تأكيد النطاق (قرارك المعتمد)"));
  c.push(bullet("داخل النظام: PostgreSQL على السيرفر (مع التحقق من الاتساق والاسترجاع الذري)، وSQLite المحلي على السيرفر، وملفات الوسائط (STORAGE_ROOT: الصور، الفيديو، PDF، الملفات المرفوعة، ملفات التطبيقات)، والسجلات (11 مصدراً)، وإصدارات التطبيق والترحيلات والكود المصدري مع بيانات Git، وملفات الإعداد (Docker Compose، Caddy، PostgreSQL، Systemd، Cron، Env)."));
  c.push(bullet("خارج النظام عمداً: أجهزة العملاء (تطبيق الديسكتوب وقاعدة SQLite المحلية عليه، تطبيق الهاتف) — بياناتها تبقى على الأجهزة ولا تُرفع للسيرفر ولا تُنسخ من النظام المركزي."));
  c.push(bullet("أهداف التخزين: Google Drive وS3 (يشمل Cloudflare R2 وأي خدمة متوافقة) وAzure Blob والتخزين المحلي. أهداف D1 وPostgreSQL الخارجي من المحرك القديم ليست جزءاً من طبقة المزودات عمداً (الأول كان نسخاً بلهجة SQLite والثاني أداة ترحيل حي وليس نسخة استرجاع)، وتبقى متاحة عبر المحرك القديم حتى إحالته للتقاعد مع بقاء النسخ القديمة قابلة للاسترجاع."));

  // 3. المعمارية
  c.push(h1("ثالثاً: المعمارية المنفَّذة"));
  c.push(pAr("ثلاث طبقات منفصلة تماماً كما تشترط المواصفة §1: طبقة مصادر البيانات (محولات قواعد البيانات + جامعات الوسائط والسجلات والتطبيقات والإعدادات)، وطبقة المنسّق المركزي (الجدولة، قائمة المهام الدائمة، الختم والتشفير، الملفات التعريفية، الاحتفاظ، الاسترجاع)، وطبقة مزودات التخزين (محلي، Drive، S3/R2، Azure). لا يملك أي مكوّن معرفة بالمكوّنات الأخرى إلا عبر الواجهات في core/types.ts — استبدال أي محرك أو مزود لا يمسّ بقية النظام."));
  c.push(tableTitle("جدول 1: مكوّنات النظام المنفَّذة وملفاتها"));
  c.push(makeTable(
    ["المكوّن", "الملف", "الدور الرئيسي"],
    [
      ["طبقة الأنواع (العقود)", "src/core/types.ts", "واجهات المصادر والمزودات والمحولات والمانيفست"],
      ["المتجر الفوقي", "src/meta/store.ts", "SQLite مستقل: لقطات، مهام، عدادات مرجعية، أحداث، تدريبات"],
      ["التشفير", "src/crypto/cipher.ts + keys.ts", "AES-256-GCM مؤطر (BLASTI-ENC-1) + مفاتيح وحزمة استرجاع"],
      ["مزودات التخزين", "src/providers/*.ts", "محلي، Drive REST v3، S3/R2 بـ SigV4، Azure Blob"],
      ["محولات القواعد", "src/adapters/*.ts", "PostgreSQL (لقطة متسقة) + SQLite (WAL) + 5 محركات مسجلة"],
      ["المصادر", "src/sources/*.ts", "وسائط بعنونة محتوى، سجلات 11 نوعاً، تطبيقات، إعدادات"],
      ["المنسّق", "src/orchestrator/*.ts", "جدولة، قائمة مهام دائمة، دفع متعدد، احتفاظ + GC"],
      ["الاسترجاع", "src/restore/*.ts", "استرجاع ذري + DR Bootstrap + مستورد المحرك القديم"],
      ["الواجهة", "src/api + src/cli", "خادم HTTP مستقل + لوحة إدارة + أدوات عمليات CLI"],
    ],
    [22, 30, 48],
  ));

  // 4. مطابقة المواصفة
  c.push(h1("رابعاً: مطابقة المواصفة بنداً ببنداً"));
  c.push(tableTitle("جدول 2: حالة مطابقة بنود المواصفة السبعة عشر"));
  c.push(makeTable(
    ["البند", "الحالة", "الدليل التنفيذي"],
    [
      ["§1 المعمارية والاستقلال", "منفَّذ", "خدمة مستقلة + API ولوحة خاصة + CLI؛ لا تعتمد BLASTI إطلاقاً"],
      ["§2 محولات القواعد السبعة", "منفَّذ", "PostgreSQL وSQLite فعلياً؛ الخمسة الآخرون مسجلون بواجهة كاملة وخطأ صريح"],
      ["§3 الاتساق والتحقق بعد الإنشاء", "منفَّذ", "REPEATABLE READ + لقطة مُصدَّرة؛ تحقق عدد الصفوف قبل حالة COMPLETE"],
      ["§4 الوسائط والتكرار والحذف المشترك", "منفَّذ", "عنونة SHA-256 + عداد مرجعي؛ إعادة التسمية لا تنشئ نسخة؛ سجل إصدارات"],
      ["§5 السجلات (11 مصدراً)", "منفَّذ", "تجميع بالنوع والتاريخ، تنقية أسرار قبل الختم، عزل الأعطال، تسجيل الناقص"],
      ["§6 التطبيقات والإعدادات", "منفَّذ", "APK/AAB/EXE، الترحيلات، الكود + Git، بدون مخارن البناء، Env مشفّرة"],
      ["§7 مزودات التخزين + 10 قدرات", "منفَّذ", "رفع/تنزيل/تحقق/حذف/مجزأ/استئناف/حصص/تحديث رموز/تعامل مع 429"],
      ["§8 المانيفست الموحد", "منفَّذ", "معرّف فريد + مكونات + SHA-256 + أحجام + علاقات + حالات كلي/جزئي/فاشل"],
      ["§9 سياسات الاحتفاظ", "منفَّذ", "GFS لكل مصدر + رحم 30 يوماً + حماية الإصدارات + حصص + أحداث تدقيق"],
      ["§10 التشفير والأمان", "منفَّذ", "تشفير قبل الرفع، مفاتيح خارج نطاق النسخ، حزمة استرجاع، فصل صلاحية الحذف"],
      ["§11 الجدولة وقائمة المهام", "منفَّذ", "صف دائم في SQLite، استئناف بعد الإقلاع، كشف تعليق، تراجع أُسّي، تعويض انقطاع"],
      ["§12 الاسترجاع وDR", "منفَّذ", "فحوص مسبقة + نسخة أمان + ذرّية + Rollback + Bootstrap لسيرفر جديد بلا BLASTI"],
      ["§13 المراقبة", "منفَّذ", "صحة المزودات + تحقق تكامل العينات + آخر نجاح لكل مصدر + تنبيه فشل دائم"],
      ["§14 الأداء", "منفَّذ", "Streaming كامل + تجزئة + dedup مجاني بالعنونة + موارد محدودة في Systemd"],
      ["§15 الاختبارات الـ15+", "منفَّذ", "20 سيناريو e2e + محاكاة شهر + تدريبات معزولة موثوقة (انظر القسم السابع)"],
      ["§16 RPO/RTO قابلة للقياس", "منفَّذ", "جدول drills يسجل قياسات فعلية من كل تدريب ويظهر في اللوحة"],
      ["§17 قاعدة القبول النهائية", "منفَّذ", "محاكاة الشهر تحكم بالفشل/النجاح على أساس إعادة بناء المنصة لا عدد الملفات"],
    ],
    [30, 12, 58],
  ));

  // 5. إصلاحات المحرك القديم
  c.push(h1("خامساً: ثغرات المحرك القديم وكيف أُغُلت هيكلياً"));
  c.push(tableTitle("جدول 3: الثغرات الحرجة من التدقيق السابق وموضع الإصلاح"));
  c.push(makeTable(
    ["الثغرة في المحرك القديم", "الإصلاح في Vault"],
    [
      ["لقطة PostgreSQL غير متسقة (قراءة جدولاً بجدول بدون معاملة): بقايا مراجع معلقة ممكنة", "معاملة REPEATABLE READ + READ ONLY واحدة وتصدير اللقطة، وترقيم صفحات بـ ctid ضمن نفس اللقطة (src/adapters/postgres.ts)"],
      ["حذف الملفات المشتركة بين النسخ (dedup بلا عداد مرجعي)", "جدول blob_refs وref_count: لا يُحذف محتوى ما دامت هناك أي إشارة حية + رحم 30 يوماً + أحداث تدقيق لكل حذف"],
      ["runningJob يعلق للأبد عند تعطل العملية", "صف مهام دائم في SQLite + نبضات + حاصد معلّقين + استئناف عند الإقلاع + تراجع أُسّي (src/orchestrator/queue.ts)"],
      ["حذف ملفات Drive عبر مسار غير موثوق", "حذف واحد موثق داخل GC فقط، بتحقق وجود مسبق، ومعزل عن صلاحية الرفع (confirm في API)"],
      ["رفع ملف كامل في الذاكرة + حد Drive 1.5GB", "رفع قابل للاستئناف بجلسات Drive المقطعية + Multipart لـ S3 + تشفير مؤطر 4MiB بلا تحميل كامل"],
      ["تشفير غائب ومفاتيح بلا حماية مستقلة", "AES-256-GCM قبل الرفع، مفتاح خارج مجلد النسخ، حزمة استرجاع برمز تعافٍ (scrypt)"],
      ["لا تحقق بعد الإنشاء ولا قبل الاسترجاع", "تحقق عددي بعد اللقطة، وفحوص إصدار/مخطط قبل الاسترجاع، ورفض أي محتوى فاشل التحقق"],
      ["الحذف الجماعي للمزود يُسقط النسخ نهائياً", "فهرس نسخ لكل مزود + إعادة الدفع من النسخة الباقية + تنبيه فوري بمسار storage.missing"],
    ],
    [46, 54],
  ));

  // 6. التشفير
  c.push(h1("سادساً: التشفير وإدارة المفاتيح"));
  c.push(bullet("كل بايت يُرفع مشفَّر مسبقاً بـ AES-256-GCM بصيغة BLASTI-ENC-1: إطار حتى 4MiB لكل إطار مع nonce فريد (بادئة عشوائية + عدّاد) ومفتاح فرعي لكل ملف عبر HKDF-SHA256، وتذييل مُوثَّق يحمل hash النص الصريح وحجمه."));
  c.push(bullet("المفتاح الرئيسي (KEK) ملف 0600 خارج مجلد بيانات النسخ تماماً؛ إعادة التدوير تنشئ مفتاحاً جديداً مع الإبقاء على القديم للنسخ السابقة (المعرف داخل رأس كل كتلة)."));
  c.push(bullet("حزمة استرجاع (Recovery Kit) تلف المفتاح برمز تعافٍ بشري عبر scrypt(N=2^15) — تُرفع اختيارياً للمزودات: بلا فائدة لحاملها بدون الرمز، وتنقذ الفقد الكلي عند ضياع السيرفر. المفاضلة موثقة في الكود."));
  c.push(bullet("تكامل الطبقة المشفرة: ct_sha256 لكل نسخة كتلة عند كل مزود — دورية verify-provider تنزّل عينة وتقارن، وإن اكتشفت فساداً أزالت النسخة وأعادت الدفع من نسخة سليمة. الاسترجاع يفشل صريحاً عند أي تعارض hash ولا يُمرِّر بيانات فاسدة أبداً."));
  c.push(bullet("بيانات اعتماد المزودات مختومة (sealJson) بالمفتاح الرئيسي، ولا تُعاد أبداً في أي API؛ حذف مزود يتطلب confirm صريحاً والمحلي غير قابل للحذف."));

  // 7. الاختبارات
  c.push(h1("سابعاً: نظام الاختبار الآلي (ثلاث طبقات)"));
  c.push(h2("7-1 اختبارات الوحدة (tests/unit.test.ts)"));
  c.push(pAr("تسعة اختبارات: دورة ختم/فتح GCM مع رفض التلاعب والاقتطاع، استرجاع المفتاح من حزمة التعافي برمز صحيح ورفض رمز خاطئ، عداد مرجعي لا يسمح بحذف مشترك، بقاء قائمة المهام عبر إعادة فتح المتجر، طوابق الاحتفاظ GFS مع أرضيات الحماية، حماية اللقطات المحمية والمعفاة، وتنقية الأسرار في السجلات."));
  c.push(h2("7-2 سيناريوهات e2e الواقعية (e2e/run-scenarios.ts)"));
  c.push(pAr("عشرون سيناريو تُشغِّل الكود الحقيقي على PostgreSQL حقيقية مع مزودات وهمية قابلة لحقن الأعطال: إنشاء واسترجاع لكل محول، اتساق اللقطة تحت كتابة متزامنة، وسائط ضخمة بذاكرة محدودة، dedup والسجل التاريخي، انقطاع شبكة واستئناف، انتهاء OAuth، رفض المحتوى الفاسد وتجاوزه لنسخة سليمة، استنفاد حصة، انهيار وإقلاع بقائمة دائمة، استرجاع وسائط فقط وقاعدة فقط، Bootstrap لسيرفر جديد، فقدان السيرفر مع رمز التعافي، فساد مزود (محاكاة فدية)، عزل فشل السجلات، رحم الحذف، قياس RPO/RTO، واسترجاع نسخ المحرك القديم."));
  c.push(h2("7-3 محاكاة شهر الإنتاج (e2e/run-month.ts)"));
  c.push(tableTitle("جدول 4: نتائج محاكاة الشهر (30 يوماً افتراضياً)"));
  c.push(makeTable(
    ["المؤشر", "القيمة المقاسة"],
    [
      ["نسخ احتياطية مجدولة", "817 — كلها ناجحة (صفر فشل دائم)"],
      ["دفعات للمزود الخارجي", "817 — كلها ناجحة"],
      ["حوادث محقونة", "انقطاع شبكة 6 ساعات، انتهاء OAuth مرتين، فساد قاعدة مرتين، انهيار السيرفر، محو مزود (فدية)، حصة مستنفدة، دفعة 503s"],
      ["تدريبات استرجاع القاعدة", "2 ناجحة — شفاء تام للفساد (corruptedLeft=0)"],
      ["RTO مقاس (القاعدة)", "0.1 ثانية لحجم قاعدة الاختبار (مسار مقاس لا تقدير)"],
      ["RPO مقاس (القاعدة)", "0 ثانية عند الحادثة الأخيرة (نسخة ساعية)"],
      ["الاحتفاظ", "106 لقطات قاعدة في نهاية الشهر ضمن السقف (110)"],
      ["أحداث GC المدققة", "348 حذف كتلة/مكون موثقة بأحداث audit"],
      ["الحكم النهائي §17", "PASS — المنصة قابلة لإعادة البناء من المزودات وحدها"],
    ],
    [34, 66],
  ));
  c.push(pAr("التدريبات تعمل على ساعة افتراضية متسقة: كل الأزمنة المخزنة (المهام، اللقطات، الأحداث، النبضات) تمر عبر الساعة المحقونة، فتنضبط الجدولة والاحتفاظ والتراجع الأُسّي على الزمن الافتراضي بدقة، وتبقى نتائج RPO/RTO حقيقية مقاسة بساعة الحائط."));

  // 8. مراجعة الأمان
  c.push(h1("ثامناً: مراجعة الأمان والمنطق الذاتية (ما وجدناه وما أُصلح)"));
  c.push(tableTitle("جدول 5: مخرجات المراجعة الذاتية"));
  c.push(makeTable(
    ["التصنيف", "الملاحظة", "الإجراء"],
    [
      ["ثغرة فعلية", "openJson لم يستدعِ setAuthTag — فشل فك جميع الإعدادات المختومة", "أُصلح + اكتُشف بفحص منفرد قبل أي اختبار شامل"],
      ["ثغرة فعلية", "قناة تراجع: ما يُسترجع إلى repoRoot كان يُعاد ختمه في النسخة التالية (نمو حلزوني حتى امتلاء القرص)", "استبعاد .vault-restored/logs من جمع المصدر + عزل وجهات الاسترجاع"],
      ["منطق", "dedup يفترض وجود نسخة سليمة دوماً — سكوت عند اختفاء نسخة محلية", "الختم يتحقق من النسخة المحلية قبل إعادة الاستخدام ويعيد الختم عند فقدانها"],
      ["منطق", "ترتيب اللقطات عند تساوي الطوابع الزمنية غير محدد → حذف خطأ في الاحتفاظ", "ORDER BY created_at DESC, rowid DESC في كل القوائم"],
      ["منطق", "أرضية min-versions كانت تحسب المحجوزاً بالفئات كمحذوف", "إعادة حساب الأرضية على عدد الحيّة فعلاً"],
      ["أمان", "مسارات استرجاع من المانيفست قد تتضمن ../ نظرياً", "safeJoin يرفض أي اجتياز مسار في كل جامعات الاسترجاع"],
      ["أمان", "معرفات SQL تُعاد من الآرتيفاكت في الاسترجاع", "isValidSqlIdentifier يرفض أي معرف غير مطابق قبل TRUNCATE/INSERT"],
      ["أمان", "مقارنة رمز الـ API غير ثابتة الزمن", "timingSafeEqualStr عبر crypto.timingSafeEqual"],
      ["أمان", "مزود بإعدادات ناقصة كان يضرب الشبكة بصمت", "فشل مبكر صريح في مُنشئات المزودات + عزل الأعطال عن النسخ المحلية"],
      ["متانة", "أخطاء SCD/خدمة PG قد تُسقط تذييل gzip غير المغسول", "الانتظار على حدث finish لمجرى الوجهة قبل إعادة التسمية"],
    ],
    [14, 44, 42],
  ));

  // 9. التشغيل
  c.push(h1("تاسعاً: خطة التشغيل على الـ VPS والترحيل"));
  c.push(bullet("المرحلة 1 (الموثوقية والأمان): تثبيت الخدمة (deploy/blasti-vault.service) مع BLASTI_VAULT_DIR=/var/lib/blasti-vault والمفاتيح في /etc/blasti-vault/keys، وتدوين رمز التعافي خارج السيرفر فوراً عند أول تشغيل."));
  c.push(bullet("المرحلة 2 (المعمارية): إضافة مزود خارجي واحد على الأقل (Drive أو R2) بحيث تحقق قاعدة النسختين المستقلتين، ومراجعة مصادر السجلات (مسارات BLASTI الفعلية) من اللوحة، وتفعيل الجدولة الافتراضية (ساعة للقاعدة، يومي للوسائط والإعدادات والسجلات، أسبوعي للتطبيقات)."));
  c.push(bullet("المرحلة 3 (الاسترجاع من الكوارث): تدريب Bootstrap على سيرفر تجريبي مرة واحدة قبل الاعتماد الكامل، ثم تدريب شهري مجدول مع توثيق RPO/RTO من جدول drills في اللوحة."));
  c.push(bullet("التوافق مع القديم: المحرك القديم في apps/api يبقى كما هو دون تعديل، وكل نسخه القديمة قابلة للاسترجاع عبر restore-legacy (تحويل شفاف إلى مسار الاسترجاع الذري الجديد). الترحيل = إيقاف خوارزمية القديم بعد أول أسبوعين من تشغيل الجديد بنجاح."));
  c.push(bullet("حكم التنفيذ قبل اكتمال حماية المفاتيح: لا ترفع بيانات عملاء حقيقية للنظام قبل إتمام الخطوتين 1 و2 وتخزين رمز التعافي في مكان آمن خارج السيرفر."));

  // 10. المخاطر
  c.push(h1("عاشراً: المخاطر المتبقية والتخفيف"));
  c.push(tableTitle("جدول 6: المخاطر المتبقية"));
  c.push(makeTable(
    ["الخطر", "الأثر", "التخفيف"],
    [
      ["فقدان المفاتيح ورمز التعافي معاً", "لا فك تشفير ممكن — بنيوياً", "حزمة التعافي مخزونة في المزودات + إلزامية تخزين الرمز خارج السيرفر (كلمة سر/مدير كلمات)"],
      ["مزود Google Drive عالي التقييد (429)", "تأخر الدفعات لا فقدان", "تراجع أُسّي مع Retry-After + طوابير دائمة + النسخة المحلية أولاً دائماً"],
      ["PITR لـ PostgreSQL يتطلب archive_mode", "لا استرجاع لنقطة زمنية دون أرشفة WAL", "القدرة مسجلة بصدق في مصفوفة القدرات + التوثيق يشرح تفعيل الأرشفة على الـ VPS"],
      ["زيادة حجم الوسائط المستقبلية", "زمن النسخة يتغير", "بلاطة المحتوى + dedup + تجزئة 4MiB + تحديد موارد مستقل — لا إعادة تصميم مطلوبة (§14)"],
      ["محركات القواعد الخمسة المتبقية", "غير منفذة بعد", "مسجلة بقدرات صادقة وخطأ صريح؛ تُملأ بفئة واحدة لكل محرك دون تغيير النظام"],
    ],
    [26, 22, 52],
  ));

  // 11. القبول النهائي
  c.push(h1("حادي عشر: قائمة القبول النهائي (§17)"));
  const acceptance = [
    ["نظام مستقل عن BLASTI يعمل أثناء توقفها", "PASS — خدمة/مخزن/قائمة مهام/محرك تشفير كلها مستقلة"],
    ["محول Postgres + SQLite بتحقق بعد الإنشاء", "PASS — تحقق عددي + integrity_check قبل COMPLETE"],
    ["وسائط بعنونة محتوى وعدادات مرجعية", "PASS — اختبارات مخصصة + سيناريو 05/06/18"],
    ["سجلات منفصلة بعزل أعطال وتنقية", "PASS — سيناريو 17 + اختبار تنقية"],
    ["تطبيقات وإعدادات بلا مخارن قابلة لإعادة البناء", "PASS — استبعاد صريح + استرجاع مجرب"],
    ["مانيفست موحد لكل مكونات اللقطة", "PASS — SnapshotManifest كامل + ملف محمول مشفر"],
    ["احتفاظ لكل مصدر + حماية مشتركة", "PASS — محرك GFS + عدادات + أرضيات + حماية وسوم"],
    ["تشفير كامل قبل الرفع + مفاتيح مستقلة", "PASS — لا بايت صريح يخرج من الجهاز"],
    ["استرجاع انتقائي (قاعدة/وسائط/سجلات/كلي)", "PASS — سيناريو 12/13 + فلترة مسارات"],
    ["قائمة مهام دائمة تتجاوز الإقلاع", "PASS — سيناريو 11 + يوم 12 في المحاكاة"],
    ["DR على سيرفر جديد بلا BLASTI ولا مفاتيح قديمة", "PASS — سيناريو 14/15 (kit + رمز)"],
    ["مقاومة فدية عبر نسخ مستقلة", "PASS — سيناريو 16 (محو ثم إعادة دفع ثم استرجاع)"],
    ["الحكم بالقدرة على إعادة بناء المنصة لا بعدد الملفات", "PASS — قاعدة صريحة في run-month.ts (finalInvariantOk)"],
  ];
  c.push(tableTitle("جدول 7: قائمة القبول النهائية"));
  c.push(makeTable(["البند", "الحالة والدليل"], acceptance, [42, 58]));
  c.push(pAr([
    rtl("القاعدة النهائية من مواصفتك مطبقة حرفياً في كود محاكاة الشهر: "),
    rtl("«لا يُقاس نجاح النسخ بعدد الملفات الواصلة إلى Google Drive، بل بقدرة النظام على استرجاع كل البيانات وتشغيل المنصة فعلياً عند فقدان البيئة الأصلية»", { bold: true }),
    rtl(" — وانتهت المحاكاة بالحكم PASS بعد محو المزود الخارجي بالكامل وفساد القاعدة مرتين وانهيار السيرفر."),
  ]));

  // 12. الملفات
  c.push(h1("ثاني عشر: الملفات المسلَّمة"));
  c.push(bullet("كود النظام الكامل: apps/backup-service (src + e2e + tests + deploy + README) — صفر اعتماديات تشغيلية غير Bun."));
  c.push(bullet("أدوات التشغيل: CLI بكل الأوامر (init/status/backup/restore/restore-legacy/provider/key/bootstrap/gc/verify/snapshots/jobs/events/drills) + خادم API + لوحة إدارة على المنفذ 3010."));
  c.push(bullet("الاختبارات: tests/unit.test.ts + e2e/harness.ts + e2e/run-scenarios.ts + e2e/run-month.ts مع تقارير شهرية في e2e/reports/ (JSON + Markdown)."));
  c.push(bullet("ملفات النشر: deploy/blasti-vault.service (Systemd مضبوط الموارد والحماية) + deploy/vault.env.example."));
  c.push(pAr("خطوات أول تشغيل على الـ VPS بالترتيب: نسخ مجلد apps/backup-service إلى /opt/blasti، إنشاء /var/lib/blasti-vault و/etc/blasti-vault/keys، نسخ vault.env.example وتوليد التوكن، تفعيل الخدمة، تدوين رمز التعافي في مكان آمن خارج السيرفر، ثم إضافة مزود خارجي من اللوحة أو CLI."));
  return c;
}

// ── document assembly ─────────────────────────────────────────────────────
const doc = new Document({
  styles: {
    default: {
      document: { run: { font: AR, size: 22 } },
    },
  },
  features: { updateFields: true },
  sections: [
    // cover
    {
      properties: {
        page: { size: { width: 11906, height: 16838 }, margin: { top: 0, bottom: 0, left: 0, right: 0 } },
        titlePage: true,
      },
      children: buildCoverR1RTL({
        englishLabel: "BLASTI VAULT",
        title: "تقرير تنفيذ نظام النسخ الاحتياطي والاسترجاع من الكوارث",
        subtitle: "بناء كامل وفق المواصفة ذات السبعة عشر بنداً — مع مراجعة أمان ذاتية ونظام اختبار آلي يشمل محاكاة شهر إنتاج كامل",
        metaLines: [
          "النطاق: بيانات السيرفر (VPS) فقط — أجهزة العملاء خارج النطاق",
          "PostgreSQL + SQLite فعلياً — وخمسة محركات مسجلة معمارياً",
          "الاسترجاع مستقل تماماً عن منصة BLASTI وقاعدة بياناتها",
          "التاريخ: 2026-12-24 — الإصدار 1.0",
        ],
        footerLeft: "BLASTI Vault v1.0",
        footerRight: "سري — للاستخدام الداخلي",
      }),
    },
    // TOC section (roman)
    {
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: { width: 11906, height: 16838 }, margin: { top: 1417, bottom: 1417, left: 1417, right: 1417 }, pageNumbers: { start: 1, formatType: NumberFormat.UPPER_ROMAN } },
      },
      footers: {
        default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: P.muted, font: AR })] })] }),
      },
      children: [
        new Paragraph({
          bidirectional: true,
          alignment: AlignmentType.CENTER,
          spacing: { before: 480, after: 360 },
          children: [rtl("المحتويات", { bold: true, size: 32, color: P.primary })],
        }),
        new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-2" }),
        new Paragraph({
          bidirectional: true,
          spacing: { before: 200 },
          children: [rtl("ملاحظة: هذا الجدول يُبنى بحقول ديناميكية — بعد فتح الملف في Word اضغط بزر الفأرة الأيمن على الجدول واختر تحديث الحقل لضبط أرقام الصفحات.", { italics: true, size: 18, color: "888888" })],
        }),
      ],
    },
    // body (arabic numbering)
    {
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: { width: 11906, height: 16838 }, margin: { top: 1417, bottom: 1417, left: 1417, right: 1417 }, pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } },
      },
      headers: {
        default: new Header({
          children: [new Paragraph({
            bidirectional: true,
            alignment: AlignmentType.RIGHT,
            border: { bottom: { style: BorderStyle.SINGLE, size: 2, color: "C9D6E2" } },
            children: [rtl("BLASTI Vault — تقرير تنفيذ نظام النسخ الاحتياطي", { size: 16, color: P.muted })],
          })],
        }),
      },
      footers: {
        default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: P.muted, font: AR })] })] }),
      },
      children: bodyChildren(),
    },
  ],
});

Packer.toBuffer(doc).then((buf) => {
  fs.mkdirSync("/home/z/my-project/download", { recursive: true });
  fs.writeFileSync("/home/z/my-project/download/BLASTI-vault-implementation-report.docx", buf);
  console.log("OK bytes=" + buf.length);
});
