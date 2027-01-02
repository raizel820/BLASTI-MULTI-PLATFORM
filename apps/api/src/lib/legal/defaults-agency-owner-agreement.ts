// ─── Legal document defaults (master English text) ──────────────────────────
// 0.7.02 — Agency Owner Agreement — ANONYMOUS GUEST MODE (Zero-PII), section
// 1.3 of the uploaded comprehensive legal pack, page 12. Transcribed from the
// pack; operator data stays dynamic via {{...}} placeholders.

import type { LegalDocDefault } from './defaults-customer-agreement'

export const agencyOwnerAgreementDefault: LegalDocDefault = {
  docType: 'AGREEMENT_AGENCY_OWNER',
  title: 'Blasti Agency Owner Agreement — Anonymous Guest Mode (Zero-PII)',
  content: `Version: {{DOCUMENT_VERSION}} | Last Updated: {{LAST_UPDATED_DATE}} | Platform Release: 0.8.42 | Operator: {{OPERATOR_LEGAL_NAME}} — Card/RC: {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — Bank account (RIB): {{OPERATOR_RIB}} — NIF: {{OPERATOR_NIF}} — Address: {{OPERATOR_ADDRESS}} — Email: {{OPERATOR_EMAIL}} — Phone: {{OPERATOR_PHONE}}

1–2. Eligibility & Zero-PII Rules: The Agency warrants legal registration in Algeria (RC, professional license, artisan or auto-entrepreneur card, NIF/NIS) and provides tax records locally in Algeria for invoicing only. Public profiles are restricted to trade name, hours, automatic closing-time stop/resume schedules, and DZD tariffs; entering customer personal names, phones, or medical data is prohibited. Staff accounts must remain strictly functional.

3–4. E-Commerce, Subscriptions & Invoicing: Compliance with Laws 18-05 (excluding Arts. 3 & 5 prohibited activities) and 09-03. DZD subscriptions paid via CIB/EDAHABIA (Chargily) or local transfer renew manually (no auto-debit); app-store subscriptions follow store rules. Local Algerian invoicing complies with Executive Decrees 05-468 and 19-89.

5–6. Devices, LAN Sync, Liability & Termination: The Agency secures local Electron desktops, printers, pairing tokens, and displays ticket numbers only on TV screens; paired desktop nodes synchronize via HMAC-SHA256 authenticated LAN election beacons and offline-first sync with the Algerian National Node. Blasti's annual liability is capped at fees paid over the preceding 12 months (excluding gross negligence). Deleting the owner's personal account requires deleting or transferring any active agency first. 30-day statistics export upon termination. Governed by Algerian law and courts.`,
}
