/**
 * generate-audit-report.js — builds BLASTI-Engine-Audit-v0.7.10.docx
 * Cover: recipe R1 (Pure Paragraph Left), palette DS-1 Deep Sea.
 * Sections: cover (margin 0) -> front matter (TOC, Roman) -> body (Arabic from 1).
 * English report: Times New Roman body, Arial headings, no CJK indent.
 */
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  Header, Footer, PageNumber, NumberFormat, AlignmentType, HeadingLevel,
  WidthType, BorderStyle, ShadingType, SectionType, TableLayoutType,
  TableOfContents, PageBreak,
} = require("docx");
const fs = require("fs");
const C = require("./report-content.js");

// ── Palette DS-1 Deep Sea ────────────────────────────────────────────────────
const P = {
  bg: "0B1C2C", accent: "529286",
  cover: { titleColor: "FFFFFF", subtitleColor: "B0B8C0", metaColor: "90989F", footerColor: "687078" },
  table: { headerBg: "529286", headerText: "FFFFFF", accentLine: "529286", innerLine: "BECFCC", surface: "E8ECEB" },
  headingDark: "0B1C2C",
};

const NB = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
const noBorders = { top: NB, bottom: NB, left: NB, right: NB };
const allNoBorders = { top: NB, bottom: NB, left: NB, right: NB, insideHorizontal: NB, insideVertical: NB };

// ── Cover helpers (from design-system.md) ────────────────────────────────────
function splitTitleLines(title, charsPerLine) {
  if (title.length <= charsPerLine) return [title];
  const breakAfter = new Set([..."，。、；：！？", ..."的与和及之在于为", ..."-_—–·/", ..." \t"]);
  const lines = [];
  let remaining = title;
  while (remaining.length > charsPerLine) {
    let breakAt = -1;
    for (let i = charsPerLine; i >= Math.floor(charsPerLine * 0.6); i--) {
      if (i < remaining.length && breakAfter.has(remaining[i - 1])) { breakAt = i; break; }
    }
    if (breakAt === -1) {
      const limit = Math.min(remaining.length, Math.ceil(charsPerLine * 1.3));
      for (let i = charsPerLine + 1; i < limit; i++) {
        if (breakAfter.has(remaining[i - 1])) { breakAt = i; break; }
      }
    }
    if (breakAt === -1) {
      breakAt = charsPerLine;
      const prevChar = remaining[breakAt - 1];
      const nextChar = remaining[breakAt];
      if (prevChar && nextChar && !breakAfter.has(prevChar) && !breakAfter.has(nextChar) &&
          /[\u4e00-\u9fff]/.test(prevChar) && /[\u4e00-\u9fff]/.test(nextChar)) breakAt -= 1;
    }
    lines.push(remaining.slice(0, breakAt).trim());
    remaining = remaining.slice(breakAt).trim();
  }
  if (remaining) lines.push(remaining);
  if (lines.length > 1 && lines[lines.length - 1].length <= 2) {
    const last = lines.pop();
    lines[lines.length - 1] += last;
  }
  return lines;
}

function calcTitleLayout(title, maxWidthTwips, preferredPt = 40, minPt = 24) {
  // English chars are ~half CJK width; use pt*11 as char width for Latin text.
  const charWidth = (pt) => pt * 11;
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
  const {
    titleLineCount = 1, titlePt = 36, hasSubtitle = false, hasEnglishLabel = false,
    metaLineCount = 0, fixedHeight = 800, pageHeight = 16838, marginTop = 0, marginBottom = 0,
  } = params;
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
  const midSpacing = Math.max(safeRemaining - topSpacing - bottomSpacing, 0);
  return { topSpacing, midSpacing, bottomSpacing };
}

function buildCoverR1(config) {
  const PC = config.palette;
  const padL = 1200, padR = 800;
  const availableWidth = 11906 - padL - padR - 300;
  const { titlePt, titleLines } = calcTitleLayout(config.title, availableWidth, 40, 24);
  const titleSize = titlePt * 2;
  const spacing = calcCoverSpacing({
    titleLineCount: titleLines.length, titlePt,
    hasSubtitle: !!config.subtitle, hasEnglishLabel: !!config.englishLabel,
    metaLineCount: (config.metaLines || []).length,
    fixedHeight: 400,
  });
  const accentLeft = { style: BorderStyle.SINGLE, size: 8, color: PC.accent, space: 12 };
  const children = [];
  children.push(new Paragraph({ spacing: { before: spacing.topSpacing } }));
  if (config.englishLabel) {
    children.push(new Paragraph({
      indent: { left: padL, right: padR }, spacing: { after: 500 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: PC.accent, space: 8 } },
      children: [new TextRun({ text: config.englishLabel.split("").join("  "),
        size: 18, color: PC.accent, font: { ascii: "Calibri", eastAsia: "SimHei" }, characterSpacing: 40 })],
    }));
  }
  for (let i = 0; i < titleLines.length; i++) {
    children.push(new Paragraph({
      indent: { left: padL },
      spacing: { after: i < titleLines.length - 1 ? 100 : 300, line: Math.ceil(titlePt * 23), lineRule: "atLeast" },
      children: [new TextRun({ text: titleLines[i], size: titleSize, bold: true,
        color: PC.titleColor, font: { eastAsia: "SimHei", ascii: "Arial" } })],
    }));
  }
  if (config.subtitle) {
    children.push(new Paragraph({
      indent: { left: padL }, spacing: { after: 800 },
      children: [new TextRun({ text: config.subtitle, size: 24, color: PC.subtitleColor,
        font: { eastAsia: "Microsoft YaHei", ascii: "Arial" } })],
    }));
  }
  for (const line of (config.metaLines || [])) {
    children.push(new Paragraph({
      indent: { left: padL + 200 }, spacing: { after: 80 },
      border: { left: accentLeft },
      children: [new TextRun({ text: line, size: 24, color: PC.metaColor,
        font: { eastAsia: "Microsoft YaHei", ascii: "Arial" } })],
    }));
  }
  children.push(new Paragraph({ spacing: { before: spacing.bottomSpacing } }));
  children.push(new Paragraph({
    indent: { left: padL, right: padR },
    border: { top: { style: BorderStyle.SINGLE, size: 2, color: PC.accent, space: 8 } },
    spacing: { before: 200 },
    children: [
      new TextRun({ text: config.footerLeft || "", size: 16, color: PC.footerColor, font: { ascii: "Arial" } }),
      new TextRun({ text: "                                        " }),
      new TextRun({ text: config.footerRight || "", size: 16, color: PC.footerColor, font: { ascii: "Arial" } }),
    ],
  }));
  return [new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    borders: allNoBorders,
    rows: [new TableRow({
      height: { value: 16838, rule: "exact" },
      children: [new TableCell({
        shading: { type: ShadingType.CLEAR, fill: PC.bg }, borders: noBorders,
        verticalAlign: "top",
        children,
      })],
    })],
  })];
}

// ── Body builders ────────────────────────────────────────────────────────────
const FONT_BODY = { ascii: "Times New Roman", eastAsia: "Times New Roman" };
const FONT_HEAD = { ascii: "Arial", eastAsia: "Arial" };

function h1(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    spacing: { before: 360, after: 160, line: 312 },
    children: [new TextRun({ text, bold: true, size: 32, color: P.headingDark, font: FONT_HEAD })],
  });
}
function h2(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    spacing: { before: 260, after: 120, line: 312 },
    children: [new TextRun({ text, bold: true, size: 28, color: P.headingDark, font: FONT_HEAD })],
  });
}
function body(text, opts = {}) {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    spacing: { line: 312, after: 120 },
    children: [new TextRun({ text, size: 24, color: "000000", font: FONT_BODY, ...opts })],
  });
}
// Finding paragraph: bold lead with ID + title, then evidence sentences.
function finding(id, title, paragraphs) {
  return [
    new Paragraph({
      alignment: AlignmentType.JUSTIFIED,
      spacing: { line: 312, before: 160, after: 60 },
      children: [
        new TextRun({ text: id + " — " + title + ". ", bold: true, size: 24, color: P.headingDark, font: FONT_BODY }),
      ],
      keepNext: true,
    }),
    body(paragraphs),
  ];
}
function tableCaption(text) {
  return new Paragraph({
    keepNext: true,
    spacing: { before: 160, after: 80 },
    children: [new TextRun({ text, bold: true, size: 21, color: P.headingDark, font: FONT_HEAD })],
  });
}
function dataTable(spec) {
  const { header, widths, rows } = spec;
  const mkCell = (text, isHeader, w, zebra) => new TableCell({
    width: { size: w, type: WidthType.PERCENTAGE },
    margins: { top: 60, bottom: 60, left: 100, right: 100 },
    shading: isHeader
      ? { type: ShadingType.CLEAR, fill: P.table.headerBg }
      : (zebra ? { type: ShadingType.CLEAR, fill: P.table.surface } : undefined),
    children: [new Paragraph({
      spacing: { line: 312 },
      children: [new TextRun({
        text, bold: isHeader, size: isHeader ? 21 : 20,
        color: isHeader ? P.table.headerText : "000000",
        font: isHeader ? FONT_HEAD : FONT_BODY,
      })],
    })],
  });
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: P.table.accentLine },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: P.table.accentLine },
      left: NB, right: NB,
      insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: P.table.innerLine },
      insideVertical: NB,
    },
    rows: [
      new TableRow({
        tableHeader: true, cantSplit: true,
        children: header.map((t, i) => mkCell(t, true, widths[i], false)),
      }),
      ...rows.map((r, ri) => new TableRow({
        cantSplit: true,
        children: r.map((t, i) => mkCell(t, false, widths[i], ri % 2 === 1)),
      })),
    ],
  });
}

function findingBlock(f) {
  return finding(f.id, f.title, f.body);
}

// ── Assemble body children ───────────────────────────────────────────────────
const bodyChildren = [];

// 1. Executive Summary
bodyChildren.push(h1("1. Executive Summary"));
C.EXEC_SUMMARY.forEach((t) => bodyChildren.push(body(t)));

// 2. Scope
bodyChildren.push(h1("2. Scope, Sources and Audit Method"));
C.SCOPE.forEach((t) => bodyChildren.push(body(t)));

// 3. Version bump
bodyChildren.push(h1("3. Version Bump to 0.7.10"));
C.VERSION_BUMP.forEach((t) => bodyChildren.push(body(t)));
bodyChildren.push(tableCaption(C.VERSION_TABLE.caption));
bodyChildren.push(dataTable(C.VERSION_TABLE));

// 4. Analytics engine audit
bodyChildren.push(h1("4. Analytics Engine Audit Across Platforms"));
bodyChildren.push(h2("4.1 Architecture and Data Flow"));
C.ANALYTICS_ARCH.forEach((t) => bodyChildren.push(body(t)));
bodyChildren.push(h2("4.2 Platform Parity"));
bodyChildren.push(body(`The parity matrix below is the audit result at version 0.7.10. The single fully-parity endpoint is the legacy dashboard; everything added since task 54-a is cloud-only, which is by design but worth stating explicitly: an agency owner working from the desktop during an internet outage sees the 7d/30d/90d/12m dashboard and the live stats, and nothing newer.`));
bodyChildren.push(tableCaption(C.PARITY_TABLE.caption));
bodyChildren.push(dataTable(C.PARITY_TABLE));
bodyChildren.push(h2("4.3 Findings"));
bodyChildren.push(body(`Ten findings follow, ordered by structural importance rather than severity label. Each carries its file and line evidence; none requires a redesign of the data model.`));
C.ANALYTICS_FINDINGS.forEach((f) => bodyChildren.push(...findingBlock(f)));
bodyChildren.push(h2("4.4 Recommendations"));
C.ANALYTICS_RECS.forEach((t) => bodyChildren.push(body(t)));

// 5. ETA engine audit
bodyChildren.push(h1("5. Smart ETA Engine Audit"));
bodyChildren.push(h2("5.1 Architecture and the Three Layers"));
C.ETA_ARCH.forEach((t) => bodyChildren.push(body(t)));
bodyChildren.push(h2("5.2 Design Strengths Worth Keeping"));
C.ETA_STRENGTHS.forEach((t) => bodyChildren.push(body(t)));
bodyChildren.push(h2("5.3 Verified Algorithmic Findings"));
bodyChildren.push(body(`The four findings in this section were reproduced numerically by executing the real @blasti/eta-core package with controlled inputs (probe scripts kept at scripts/eta-audit-probe.mjs and scripts/eta-audit-probe2.mjs). The measured values quoted below are from those runs, not estimates.`));
C.ETA_ALGO_FINDINGS.forEach((f) => bodyChildren.push(...findingBlock(f)));
bodyChildren.push(h2("5.4 Integration and Wiring Findings"));
C.ETA_WIRING_FINDINGS.forEach((f) => bodyChildren.push(...findingBlock(f)));
bodyChildren.push(h2("5.5 Performance Findings"));
C.ETA_PERF.forEach((t) => bodyChildren.push(body(t)));
bodyChildren.push(h2("5.6 Improvement Roadmap"));
bodyChildren.push(body(`The roadmap consolidates the fifteen ETA findings and the analytics recommendations into one prioritized plan. Effort classes: small means under half a day of focused work, medium means one to three days including tests, large means a coordinated refactor across platforms.`));
bodyChildren.push(tableCaption(C.ROADMAP_TABLE.caption));
bodyChildren.push(dataTable(C.ROADMAP_TABLE));

// 6. Fixes applied
bodyChildren.push(h1("6. Fixes Applied at 0.7.10"));
C.FIXES_INTRO.forEach((t) => bodyChildren.push(body(t)));
bodyChildren.push(tableCaption(C.FIXES_TABLE.caption));
bodyChildren.push(dataTable(C.FIXES_TABLE));

// 7. Year-long validation
bodyChildren.push(h1("7. Year-Long Validation of the Remediated Engine"));
C.SIM_INTRO.forEach((t) => bodyChildren.push(body(t)));
bodyChildren.push(tableCaption(C.SIM_TABLE.caption));
bodyChildren.push(dataTable(C.SIM_TABLE));
bodyChildren.push(h2("7.1 Learning Curve and Real-World Conditions"));
C.SIM_LEARNING.forEach((t) => bodyChildren.push(body(t)));

// 8. Consolidated index
bodyChildren.push(h1("8. Consolidated Findings Index"));
C.CONSOLIDATED_INTRO.forEach((t) => bodyChildren.push(body(t)));
bodyChildren.push(tableCaption(C.CONSOLIDATED_TABLE.caption));
bodyChildren.push(dataTable(C.CONSOLIDATED_TABLE));

// 9. Conclusion
bodyChildren.push(h1("9. Conclusion"));
C.CONCLUSION_UPDATED.forEach((t) => bodyChildren.push(body(t)));

// ── Footers / headers ────────────────────────────────────────────────────────
function pageNumFooter() {
  return new Footer({
    children: [new Paragraph({
      alignment: AlignmentType.CENTER,
      children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: "808080", font: FONT_BODY })],
    })],
  });
}
function docHeader() {
  return new Header({
    children: [new Paragraph({
      alignment: AlignmentType.CENTER,
      border: { bottom: { style: BorderStyle.SINGLE, size: 2, color: P.table.innerLine, space: 4 } },
      children: [new TextRun({ text: "BLASTI Engineering Audit — Analytics and ETA Engines (v0.7.10)", size: 18, color: "808080", font: FONT_BODY })],
    })],
  });
}

// ── Document ─────────────────────────────────────────────────────────────────
const pgSize = { width: 11906, height: 16838 };
const pgMargin = { top: 1440, bottom: 1440, left: 1701, right: 1417 };

const doc = new Document({
  creator: "BLASTI Engineering",
  title: "BLASTI Analytics and ETA Engine Audit v0.7.10",
  styles: {
    default: {
      document: {
        run: { font: FONT_BODY, size: 24, color: "000000" },
        paragraph: { spacing: { line: 312 } },
      },
      heading1: {
        run: { font: FONT_HEAD, size: 32, bold: true, color: P.headingDark },
        paragraph: { spacing: { before: 360, after: 160, line: 312 }, outlineLevel: 0 },
      },
      heading2: {
        run: { font: FONT_HEAD, size: 28, bold: true, color: P.headingDark },
        paragraph: { spacing: { before: 260, after: 120, line: 312 }, outlineLevel: 1 },
      },
    },
  },
  sections: [
    { // Section 1: Cover
      properties: {
        page: { size: pgSize, margin: { top: 0, bottom: 0, left: 0, right: 0 } },
      },
      children: buildCoverR1({
        title: "Analytics and ETA Engine Audit",
        subtitle: "Multi-platform review of the analytics engine and the Smart ETA Engine v2.0",
        englishLabel: "BLASTI ENGINEERING AUDIT",
        metaLines: [
          "Repository: github.com/raizel820/BLASTI-MULTI-PLATFORM",
          "Release: v0.7.10 (Android versionCode 7010)",
          "Scope: apps/api, apps/web, apps/desktop, apps/mobile, packages",
          "Date: December 20, 2026",
        ],
        footerLeft: "BLASTI Multi-Platform",
        footerRight: "Internal engineering document",
        palette: { bg: P.bg, titleColor: P.cover.titleColor, subtitleColor: P.cover.subtitleColor, metaColor: P.cover.metaColor, footerColor: P.cover.footerColor, accent: P.accent },
      }),
    },
    { // Section 2: Front matter (TOC) — Roman
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: pgSize, margin: pgMargin, pageNumbers: { start: 1, formatType: NumberFormat.UPPER_ROMAN } },
      },
      footers: { default: pageNumFooter() },
      children: [
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 480, after: 360 },
          children: [new TextRun({ text: "Table of Contents", bold: true, size: 32, color: P.headingDark, font: FONT_HEAD })],
        }),
        new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-2" }),
        new Paragraph({
          spacing: { before: 200 },
          children: [new TextRun({
            text: "Note: This Table of Contents is generated via field codes. To ensure page number accuracy after editing, please right-click the TOC and select \"Update Field.\"",
            italics: true, size: 18, color: "888888", font: FONT_BODY,
          })],
        }),
      ],
    },
    { // Section 3: Body — Arabic from 1
      properties: {
        type: SectionType.NEXT_PAGE,
        page: { size: pgSize, margin: pgMargin, pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } },
      },
      headers: { default: docHeader() },
      footers: { default: pageNumFooter() },
      children: bodyChildren,
    },
  ],
});

Packer.toBuffer(doc).then((buf) => {
  const out = "/home/z/my-project/download/BLASTI-Engine-Audit-v0.7.10.docx";
  fs.writeFileSync(out, buf);
  console.log("WROTE", out, buf.length, "bytes");
});
