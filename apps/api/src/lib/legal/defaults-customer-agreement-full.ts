// ─── Legal document defaults (master English text) ──────────────────────────
// 0.7.02 — Customer Agreement — FULL STANDARD MODE (Full Mode), section 2.2
// of the uploaded comprehensive legal pack, page 13. Transcribed from the
// pack; operator data stays dynamic via {{...}} placeholders.

import type { LegalDocDefault } from './defaults-customer-agreement'

export const customerAgreementFullDefault: LegalDocDefault = {
  docType: 'AGREEMENT_CUSTOMER_FULL',
  title: 'Blasti Customer Agreement — Full Standard Mode (Full Mode)',
  content: `Version: {{DOCUMENT_VERSION}} | Last Updated: {{LAST_UPDATED_DATE}} | Platform Release: 0.8.40 | Operator: {{OPERATOR_LEGAL_NAME}} — Card/RC: {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — Bank account (RIB): {{OPERATOR_RIB}} — NIF: {{OPERATOR_NIF}} — Address: {{OPERATOR_ADDRESS}} — Email: {{OPERATOR_EMAIL}} — Phone: {{OPERATOR_PHONE}}

1–3. Account, Intermediary & Tickets: Legal capacity (parental consent for minors), one account per person, safeguarding credentials/OTP. Blasti is a technical intermediary across Web, Android (Google Play and Direct APK editions), and Desktop; Agencies bear sole Law 09-03 liability. Estimated wait times; agencies may apply automatic closing-time stop/resume policies and repeated no-shows may trigger booking limits. Entering medical/health or third-party data in chat or reviews is strictly prohibited.

4–8. Payments, Alerts, Evidence, Conduct & Termination: Paid services (where enabled — excluded from the Google Play edition where required by store policy) are billed in DZD via Chargily (CIB/EDAHABIA); statutory withdrawal/refund rights (Laws 18-05 & 09-03) apply directly against the supplier. Turn-call notifications rely on FCM and device OS permissions (battery optimization exemptions and optional Direct APK full-screen permission may improve reliability). Electronic evidence (Law 15-04). No fake accounts, bots, or ticket resale. Liability limited to direct proven damage. Self-service account deletion is available anytime at /legal/delete-account (with or without login via OTP); Algerian law and courts.`,
}
