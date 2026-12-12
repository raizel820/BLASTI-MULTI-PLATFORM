// ─── Legal document defaults (master English text) ──────────────────────────
// 0.7.02 — Privacy Policy — FULL STANDARD MODE (Full Mode), section 2.1 of
// the uploaded comprehensive legal pack (الحزمة القانونية الشاملة), page 13.
// Transcribed from the pack; operator data stays dynamic via {{...}}.
//
// OPERATOR DYNAMIC DATA: the header carries {{...}} placeholders resolved at
// serve time from the server-stored operator identity (Admin → Legal &
// Agreements) — changes apply automatically, no republication.

import type { LegalDocDefault } from './defaults-customer-agreement'

export const privacyPolicyFullDefault: LegalDocDefault = {
  docType: 'PRIVACY_POLICY_FULL',
  title: 'Blasti Privacy Policy — Full Standard Mode (Full Mode)',
  content: `Version: {{DOCUMENT_VERSION}} | Last Updated: {{LAST_UPDATED_DATE}} | ANPDP Ref: {{ANPDP_REF_NUMBER}} | Operator: {{OPERATOR_LEGAL_NAME}} ({{OPERATOR_LEGAL_STATUS}}) — Card/RC: {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — Bank account (RIB): {{OPERATOR_RIB}} — NIF: {{OPERATOR_NIF}} — Address: {{OPERATOR_ADDRESS}} — Email: {{OPERATOR_EMAIL}} — Phone: {{OPERATOR_PHONE}} — DPO: {{DPO_NAME}} ({{DPO_EMAIL}})

1. Legal Framework & Roles: Drafted under Law No. 18-07 as amended by Law No. 25-11, Laws 18-05, 09-03, 15-04, and Presidential Decree 20-05. Blasti acts as Data Controller for platform accounts, security, and billing, and as Data Processor (Art. 38) for Agency-level customer processing.

2. Data Collected & Legal Bases: Identity/account data (name, phone, email, hashed password, wilaya/commune), OTP codes, ticket/no-show history, reviews (excluding prohibited health data), Chargily payment references (CIB/EDAHABIA, no card storage), security/IP logs, and agency/staff records. Processed under Art. 7 (contract performance, legal obligations, legitimate security interest, and recorded explicit consent). Marketing requires separate withdrawable consent (Art. 37).

3. Sharing & International Transfers (Arts. 44 & 45): No data sales. Shared only with the relevant Agency, Chargily, communications providers ({{COMMUNICATION_PROVIDERS}}), hosting provider ({{HOSTING_PROVIDER_NAME}} in {{HOSTING_COUNTRY}}), and lawful authorities. Under Art. 44, no transfer to a foreign country occurs without prior ANPDP authorization and an adequate protection level (or an explicit Art. 45 statutory exception), under reference {{ANPDP_REF_NUMBER}}.

4. Retention, Security & Rights: Account data for account life; OTP and security logs up to 12 months; queue history up to 24 months; billing and consent proofs up to 10 years. Security complies with Art. 38 (TLS, processing & breach registers, 5-day ANPDP breach notification under Law 25-11). Exercise access, rectification, erasure, and objection rights via {{DPO_EMAIL}} (30-day response) or complain to ANPDP. Parental consent required for minors; strictly necessary technical cookies only.`,
}
