// ─── Legal document defaults (master English text) ──────────────────────────
// Staff user agreement. Version 2.0 master (0.7.00 refresh) crafted against
// Algerian law: Law 18-07 (personal data) as amended by Law 25-11 of 2025,
// Law 18-05 (e-commerce), Law 15-04 (electronic signature and certification),
// Civil Code, Labour Law 90-11 of 21 April 1990. Arabic/French translations
// live in ./ar-defaults.ts and ./fr-defaults.ts (merged by ./index.ts).
//
// OPERATOR DYNAMIC DATA: {{...}} placeholders are resolved at serve time
// from the server-stored operator identity — changes apply automatically.

import type { LegalDocDefault } from './defaults-customer-agreement'

export const staffAgreementDefault: LegalDocDefault = {
  docType: 'AGREEMENT_STAFF',
  title: 'Blasti Staff User Agreement',
  content: `This Agreement governs the use of a Staff sub-account on Blasti by the authorized employee or representative ("Staff User"), concluded with the Operator of Blasti (blastidz.online). Governed by Algerian law (Law 18-07/25-11, Law 18-05, Law 15-04, and the Civil Code).

OPERATOR IDENTIFICATION (LEGAL NOTICE)
The Operator of the Platform is: {{OPERATOR_LEGAL_NAME}} — NIF: {{OPERATOR_NIF}} — Commercial Register (RC): {{OPERATOR_RC}} — Auto-entrepreneur card: {{OPERATOR_AUTO_ENTREPRENEUR}} — Registered address: {{OPERATOR_ADDRESS}} — Contact: {{OPERATOR_EMAIL}}. These identifiers are maintained on the Platform servers and are updated automatically in this document whenever they change.

1. PERSONAL ACCOUNT
Created and managed by the Agency Owner. Strictly personal: never share credentials or OTP codes, and report any suspected compromise immediately.

2. NOT AN EMPLOYMENT CONTRACT
Governs software access only and does not create or modify any employment relationship, which remains exclusively governed by Algerian Labour Law (Law No. 90-11 of 21 April 1990). Blasti is not a party to your employment.

3. PROHIBITED CONDUCT
You must not access unauthorized data, falsify or delete tickets/records in bad faith, mistreat customers, export or screenshot customer data outside your duties, compromise Platform security, or use the account after your relationship with the Agency ends.

4. CONFIDENTIALITY & DATA PROTECTION
Strict confidentiality applies to all customer and Agency data and survives account deactivation. You must comply with Law 18-07/25-11 and immediately refer customer data-rights requests to the Agency Owner.

5. SUSPENSION, LIABILITY & JURISDICTION
Deactivation may occur at any time by the Agency Owner or Blasti. Liability is governed by the Algerian Civil Code for intentional misconduct or gross negligence. Account-related disputes fall under Algerian law and courts (employment disputes are excluded).`,
}
