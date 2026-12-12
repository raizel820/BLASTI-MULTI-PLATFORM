// ─── Legal document defaults (master English text) ──────────────────────────
// Customer (end-user) agreement for the Blasti queue-management platform.
// Version 2.0 master (0.7.00 refresh) crafted against Algerian law:
// Law 18-07 (personal data) as amended by Law 25-11 of 2025, Law 18-05
// (e-commerce), Law 09-03 (consumer protection), Law 15-04 (electronic
// signature and certification), Civil Code. Arabic/French translations live
// in ./ar-defaults.ts and ./fr-defaults.ts and are merged by ./index.ts.
//
// OPERATOR DYNAMIC DATA: the OPERATOR IDENTIFICATION block carries {{...}}
// placeholders resolved at serve time from the server-stored operator
// identity (Admin → Legal & Agreements) — changes apply automatically.

export interface LegalDocDefault {
  docType: string
  title: string
  content: string
}

export const customerAgreementDefault: LegalDocDefault = {
  docType: 'AGREEMENT_CUSTOMER',
  title: 'Blasti Customer Agreement (Terms of Use)',
  content: `This Customer Agreement ("Agreement") is a binding electronic contract between you ("Customer") and the Operator of Blasti (legal details published on blastidz.online). By creating an account, ticking the consent box, or using the Platform, you accept this Agreement and the Privacy Policy. Governed by Algerian law (Law 18-07/25-11, Law 18-05, Law 09-03, Law 15-04, and the Civil Code).

OPERATOR IDENTIFICATION (LEGAL NOTICE)
The Operator of the Platform is: {{OPERATOR_LEGAL_NAME}} — NIF: {{OPERATOR_NIF}} — Commercial Register (RC): {{OPERATOR_RC}} — Auto-entrepreneur card: {{OPERATOR_AUTO_ENTREPRENEUR}} — Registered address: {{OPERATOR_ADDRESS}} — Contact: {{OPERATOR_EMAIL}}. These identifiers are maintained on the Platform servers and are updated automatically in this document whenever they change.

1. ELIGIBILITY & ACCOUNT
You must have legal capacity (parental consent for minors) and provide accurate details. One account per person; you are responsible for safeguarding your credentials.

2. TECHNICAL INTERMEDIARY
Blasti provides queue-management software only. The service contract is formed directly between you and the Agency, which bears sole liability for service quality, pricing, and Law No. 09-03 consumer obligations.

3. TICKETS & NO-SHOWS
Waiting times are estimates only. Repeated unjustified absences ("no-shows") may result in booking restrictions by the Agency.

4. PAYMENTS & WITHDRAWAL
Prices are displayed in Algerian Dinars (DZD). Electronic payments are processed via certified Algerian providers (CIB / EDAHABIA via Chargily); Blasti does not store card data. Refunds and statutory withdrawal rights (Laws 18-05 and 09-03) are exercised directly against the relevant supplier.

5. ELECTRONIC EVIDENCE
Under Laws 18-05 and 15-04, electronic acceptances and notices have the same evidential value as paper documents.

6. PROHIBITED CONDUCT
You must not use false identities, automated bots, bad-faith bookings, resell tickets, bypass security, reverse-engineer the Platform, or violate Algerian law or public order.

7. IP, LIABILITY & FORCE MAJEURE
All Platform IP belongs to Blasti (personal non-commercial license). Blasti's liability is limited to direct, proven damage (excluding indirect damages, Agency acts, and force majeure), without prejudice to mandatory consumer protections under Law No. 09-03.

8. TERMINATION & JURISDICTION
You may delete your account anytime in-app or via blastidz.online. Governed by Algerian law; unresolved disputes fall under competent Algerian courts (subject to Law No. 09-03 consumer jurisdiction rules).`,
}
