// ─── Legal document defaults (master English text) ──────────────────────────
// 0.7.02 — Customer Agreement — ANONYMOUS GUEST MODE (Zero-PII), section 1.2
// of the uploaded comprehensive legal pack, pages 11–12. Transcribed from the
// pack; operator data stays dynamic via {{...}} placeholders.

export interface LegalDocDefault {
  docType: string
  title: string
  content: string
}

export const customerAgreementDefault: LegalDocDefault = {
  docType: 'AGREEMENT_CUSTOMER',
  title: 'Blasti Customer Agreement — Anonymous Guest Mode (Zero-PII)',
  content: `Version: {{DOCUMENT_VERSION}} | Last Updated: {{LAST_UPDATED_DATE}} | Platform Release: 0.8.20 | Operator: {{OPERATOR_LEGAL_NAME}} — Card/RC: {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — Bank account (RIB): {{OPERATOR_RIB}} — NIF: {{OPERATOR_NIF}} — Address: {{OPERATOR_ADDRESS}} — Email: {{OPERATOR_EMAIL}} — Phone: {{OPERATOR_PHONE}}

1. Guest Use & Platforms: Queue tickets are issued free of charge in anonymous guest mode without account registration across Web, Android (Google Play edition and Direct APK), Electron Desktop, and Kiosk/TV displays. Tickets are stored locally on your device. Legal capacity (or parental consent for minors) is required.

2. Technical Intermediary: Blasti provides queue software only. The service contract is formed directly with the Agency, which bears sole liability for service quality, pricing, closing-time schedules, and Law No. 09-03 consumer duties.

3–4. Tickets, Alerts & Prohibited Conduct: Waiting times are estimates only; agencies may enable automatic closing-time stop/resume rules or QR check-in. Android turn alerts use native system notifications (optional full-screen lock-screen call wakeups apply only to the Direct APK edition, never required on Google Play). Fake bookings, automated bots, ticket resale, entering personal/medical data, bypassing security, and reverse-engineering are strictly prohibited.

5–6. Evidence, Liability & Jurisdiction: Electronic acceptances have full evidential value (Laws 18-05 and 15-04). All IP belongs to Blasti. Liability is limited to direct proven damage, without prejudice to Law 09-03. Governed by Algerian law and competent Algerian courts.`,
}
