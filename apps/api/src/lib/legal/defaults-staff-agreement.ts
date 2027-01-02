// ─── Legal document defaults (master English text) ──────────────────────────
// 0.7.02 — Staff User Agreement — ANONYMOUS GUEST MODE (Zero-PII), section
// 1.4 of the uploaded comprehensive legal pack, pages 12–13. Transcribed from
// the pack; operator data stays dynamic via {{...}} placeholders.

import type { LegalDocDefault } from './defaults-customer-agreement'

export const staffAgreementDefault: LegalDocDefault = {
  docType: 'AGREEMENT_STAFF',
  title: 'Blasti Staff User Agreement — Anonymous Guest Mode (Zero-PII)',
  content: `Version: {{DOCUMENT_VERSION}} | Last Updated: {{LAST_UPDATED_DATE}} | Platform Release: 0.8.42 | Operator: {{OPERATOR_LEGAL_NAME}} — NIF: {{OPERATOR_NIF}} — Email: {{OPERATOR_EMAIL}} — Phone: {{OPERATOR_PHONE}}

1–2. Functional Account & No Employment Contract: Created by the Agency Owner using a functional username and password only, with no personal data or OTP. Governs software access only and does not alter employment governed exclusively by Algerian Labour Law No. 90-11.

3–4. Conduct, Confidentiality & Jurisdiction: Entering customer personal/medical data, falsifying tickets, or post-termination use is prohibited. Strict confidentiality applies. Deactivation permitted anytime. Liability governed by the Algerian Civil Code; Algerian courts have jurisdiction (excluding employment disputes).`,
}
