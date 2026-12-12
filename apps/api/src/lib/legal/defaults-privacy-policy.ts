// ─── Legal document defaults (master English text) ──────────────────────────
// 0.7.02 — Privacy Policy — ANONYMOUS GUEST MODE (Zero-PII), section 1.1 of
// the uploaded comprehensive legal pack (الحزمة القانونية الشاملة), page 11.
// Transcribed from the pack; operator data stays dynamic via {{...}}.
//
// OPERATOR DYNAMIC DATA: the header carries {{...}} placeholders resolved at
// serve time from the server-stored operator identity (Admin → Legal &
// Agreements) — changes apply automatically, no republication.

import type { LegalDocDefault } from './defaults-customer-agreement'

export const privacyPolicyDefault: LegalDocDefault = {
  docType: 'PRIVACY_POLICY',
  title: 'Blasti Privacy Policy — Anonymous Guest Mode (Zero-PII)',
  content: `Version: {{DOCUMENT_VERSION}} | Last Updated: {{LAST_UPDATED_DATE}} | Operator: {{OPERATOR_LEGAL_NAME}} ({{OPERATOR_LEGAL_STATUS}}) — Card/RC: {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — Bank account (RIB): {{OPERATOR_RIB}} — NIF: {{OPERATOR_NIF}} — Address: {{OPERATOR_ADDRESS}} — Email: {{OPERATOR_EMAIL}} — Phone: {{OPERATOR_PHONE}} — DPO: {{DPO_NAME}} ({{DPO_EMAIL}})

1. Scope & Privacy by Design: This Policy governs Blasti (blastidz.online) in Anonymous Guest Mode (Zero-PII), designed in accordance with data minimization under Algerian Law No. 18-07 as amended by Law No. 25-11, Law No. 18-05, and Presidential Decree No. 20-05. No customer or staff personal data are collected or stored on operational servers.

2. Data Not Collected (Zero-PII Commitment): Customer names, phone numbers, emails, photos, accounts, OTP codes, sensitive health data (Art. 18), persistent IP logs, advertising trackers, and staff personal identities are neither collected nor stored on operational servers.

3. Limited Technical & Commercial Data: Operational servers process only: (a) anonymous guest ticket numbers stored locally on the customer's device; (b) public commercial agency data (trade name, hours, services, technical agency code, and hashed password); (c) functional staff accounts (e.g., guichet_1); (d) stateless anonymous WebSocket broadcasts of the currently called ticket; (e) ephemeral RAM-only anti-spam rate limiting without disk IP storage; (f) statutory agency tax invoicing data (Executive Decree 05-468), stored and processed exclusively locally in Algeria outside operational servers.

4. Prohibition & Hosting: Entering personal or medical data in any field is prohibited and deleted upon detection. Servers at {{HOSTING_PROVIDER_NAME}} ({{HOSTING_COUNTRY}}) host strictly non-personal technical/commercial data, with zero cross-border personal data transfers (Art. 44). Transition to Full Mode requires prior ANPDP compliance.

5. Retention, Security & Rights: Guest tickets are purged daily at midnight; local Algerian tax invoices are retained for 10 years. Security includes TLS and password hashing (Art. 38). Access, rectification, erasure, and objection rights (Arts. 32–36) regarding local invoicing records are exercised via {{DPO_EMAIL}} (30-day response), with the right to complain to ANPDP and 5-day breach notification (Law 25-11).`,
}
