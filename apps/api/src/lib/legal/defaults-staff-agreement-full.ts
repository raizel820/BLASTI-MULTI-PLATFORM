// ─── Legal document defaults (master English text) ──────────────────────────
// 0.7.02 — Staff User Agreement — FULL STANDARD MODE (Full Mode), section 2.4
// of the uploaded comprehensive legal pack, page 14. Transcribed from the
// pack; operator data stays dynamic via {{...}} placeholders.

import type { LegalDocDefault } from './defaults-customer-agreement'

export const staffAgreementFullDefault: LegalDocDefault = {
  docType: 'AGREEMENT_STAFF_FULL',
  title: 'Blasti Staff User Agreement — Full Standard Mode (Full Mode)',
  content: `Version: {{DOCUMENT_VERSION}} | Last Updated: {{LAST_UPDATED_DATE}} | Platform Release: 0.8.42 | Operator: {{OPERATOR_LEGAL_NAME}} — NIF: {{OPERATOR_NIF}} — Email: {{OPERATOR_EMAIL}} — Phone: {{OPERATOR_PHONE}}

1–2. Personal Account & No Employment Contract: Strictly personal sub-account managed by the Agency Owner; never share credentials or OTP codes. Does not create or modify employment governed exclusively by Law No. 90-11.

3–5. Conduct, Confidentiality & Jurisdiction: No unauthorized access, ticket falsification, exporting/screenshotting customer data, or entering unauthorized health data. Strict confidentiality survives deactivation; refer customer rights requests immediately to the Agency Owner. Deactivation anytime; Algerian Civil Code and courts (employment disputes excluded).`,
}
