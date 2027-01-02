// ─── Legal document defaults (master English text) ──────────────────────────
// 0.7.02 — Agency Owner Agreement with Processor Annex — FULL STANDARD MODE
// (Full Mode), section 2.3 of the uploaded comprehensive legal pack, page 14.
// Transcribed from the pack; operator data stays dynamic via {{...}}.

import type { LegalDocDefault } from './defaults-customer-agreement'

export const agencyOwnerAgreementFullDefault: LegalDocDefault = {
  docType: 'AGREEMENT_AGENCY_OWNER_FULL',
  title: 'Blasti Agency Owner Agreement with Processor Annex — Full Standard Mode (Full Mode)',
  content: `Version: {{DOCUMENT_VERSION}} | Last Updated: {{LAST_UPDATED_DATE}} | Platform Release: 0.8.41 | Operator: {{OPERATOR_LEGAL_NAME}} — Card/RC: {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — Bank account (RIB): {{OPERATOR_RIB}} — NIF: {{OPERATOR_NIF}} — Address: {{OPERATOR_ADDRESS}} — Email: {{OPERATOR_EMAIL}} — Phone: {{OPERATOR_PHONE}}

1–5. Eligibility, Staff, E-Commerce, Subscriptions & Devices: Legal registration in Algeria warranted; full liability for Staff accounts; compliance with Laws 18-05 (excluding Arts. 3 & 5 prohibited activities) and 09-03; local security for Electron desktops, paired kiosks/TVs, printers, and HMAC-SHA256 LAN sync beacons. DZD subscriptions via Chargily (manual renewal for CIB/EDAHABIA) or app stores; invoicing under Executive Decrees 05-468 and 19-89. Closing-time auto-stop/resume rules remain the Agency's operational responsibility.

6. Data Protection, Dual-Node Hosting & Processor Annex (Art. 38): The Agency is an independent Data Controller for its customers (ANPDP filings, DPO where required, minimal TV display). Acting as Data Processor (Art. 38), Blasti stores primary databases and customer records on the Algerian National Node (blastidz.online), keeps the auxiliary Oracle node (downloads.blastidz.online) strictly zero-DB/zero-PII (public mirror + web export + release signing only), processes data solely on documented Agency instructions, enforces Art. 38 and Decree 20-05 security, assists with data-subject requests, and notifies breaches promptly to support 5-day ANPDP reporting.

7–8. Liability, Account Deletion & Export: Mutual legal indemnity; Blasti's annual aggregate liability capped at subscription fees paid over the preceding 12 months (excluding gross negligence). Owners must transfer or delete active agencies before deleting their personal account. 30-day core data export upon termination. Algerian law and courts.`,
}
