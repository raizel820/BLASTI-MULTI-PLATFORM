// ─── Legal document defaults (master English text) ──────────────────────────
// Agency Owner (business) agreement. Version 2.0 master (0.7.00 refresh)
// crafted against Algerian law: Law 18-07 as amended by Law 25-11 of 2025,
// Law 18-05 (e-commerce), Law 09-03 (consumer protection), Law 15-04,
// Civil Code and Commercial Code. Arabic/French translations live in
// ./ar-defaults.ts and ./fr-defaults.ts (merged by ./index.ts).
//
// OPERATOR DYNAMIC DATA: {{...}} placeholders are resolved at serve time
// from the server-stored operator identity — changes apply automatically.

import type { LegalDocDefault } from './defaults-customer-agreement'

export const agencyOwnerAgreementDefault: LegalDocDefault = {
  docType: 'AGREEMENT_AGENCY_OWNER',
  title: 'Blasti Agency Owner Agreement (Business Terms of Service)',
  content: `This commercial contract ("Agreement") is concluded between the registered business or institution ("Agency") and the Operator of Blasti (legal details published on blastidz.online). Governed by Algerian law (Law 18-07/25-11, Law 18-05, Law 09-03, Law 15-04, Civil Code, and Commercial Code).

OPERATOR IDENTIFICATION (LEGAL NOTICE)
The Operator of the Platform is: {{OPERATOR_LEGAL_NAME}} — NIF: {{OPERATOR_NIF}} — Commercial Register (RC): {{OPERATOR_RC}} — Auto-entrepreneur card: {{OPERATOR_AUTO_ENTREPRENEUR}} — Registered address: {{OPERATOR_ADDRESS}} — Contact: {{OPERATOR_EMAIL}}. These identifiers are maintained on the Platform servers and are updated automatically in this document whenever they change.

1. ELIGIBILITY
You warrant that you are legally constituted in Algeria (RC, professional license, or auto-entrepreneur card, plus NIF/NIS where applicable) and authorized to bind the Agency.

2. SERVICES & STAFF ACCOUNTS
You administer your branches and Staff sub-accounts, ensure Staff accept the Staff Agreement and Privacy Policy, and remain fully liable for all acts performed through Staff accounts.

3. E-COMMERCE & CONSUMER DUTIES (LAWS 18-05 & 09-03)
Your public profile (DZD tariffs, hours, services) must be truthful. When selling online, you act as the legal "e-supplier" responsible for pre-contractual disclosures, electronic invoicing (Executive Decree 19-89), and consumer rights, excluding prohibited activities under Articles 3 and 5 of Law No. 18-05.

4. SUBSCRIPTIONS & TAXES
Billed in DZD via certified providers (CIB / EDAHABIA via Chargily on the web, or app-store billing where applicable). Auto-renews unless cancelled prior to renewal. Each party handles its own tax obligations.

5. DEVICES & LOCAL NETWORK
You are solely responsible for physical security, OS updates, local network isolation, and pairing tokens of connected devices (PCs, kiosks, TVs, printers).

6. CUSTOMER DATA & ANPDP
The Agency acts as an independent Data Controller for its Customers and undertakes full compliance with Law 18-07/25-11 (ANPDP filings, DPO where required, minimal data on TV displays, no unauthorized marketing export).

7. IP, INDEMNITY & LIABILITY
Limited subscription-term license. You indemnify Blasti against third-party claims arising from your services or legal breaches. Except for intentional misconduct or gross negligence, Blasti's annual aggregate liability is capped at subscription fees paid over the preceding 12 months, excluding indirect damages.

8. TERMINATION & EXPORT
Suspension permitted for non-payment after notice or material breach. Upon termination, the Agency has thirty (30) days to export core operational data. Governed by Algerian law and competent Algerian courts.`,
}
