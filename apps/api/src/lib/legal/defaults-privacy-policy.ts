// ─── Legal document defaults (master English text) ──────────────────────────
// Platform privacy policy — applies to all account types (customers, agency
// owners, staff) and to data collected through devices. Version 3.0 master
// (0.7.00 refresh) drafted against Algerian law: Law 18-07 of 10 June 2018
// (ANPDP) AS AMENDED AND SUPPLEMENTED by Law 25-11 of 2025, Law 18-05 of
// 10 May 2018 (e-commerce), Law 09-03 of 25 February 2009 (consumer
// protection), Law 15-04 of 1 February 2015 (electronic signature and
// certification), Presidential Decree 20-05 of 20 January 2020
// (information-systems security).
//
// OPERATOR DYNAMIC DATA: the OPERATOR IDENTIFICATION block carries
// {{...}} placeholders resolved at serve time from the server-stored operator
// identity (Admin → Legal & Agreements). Changing the stored values updates
// every rendered document automatically — the DB row keeps the template.

import type { LegalDocDefault } from './defaults-customer-agreement'

export const privacyPolicyDefault: LegalDocDefault = {
  docType: 'PRIVACY_POLICY',
  title: 'Blasti Privacy Policy',
  content: `This Privacy Policy ("Policy") explains how the operator of the Blasti platform ("Blasti", "we", "us", or "the Operator") collects, processes, stores, and protects the personal data of users of the Blasti website (blastidz.online), mobile applications, desktop applications, and connected agency devices (collectively, the "Platform"), including Customers, Agency Owners, and Staff Users.

This Policy is drafted in accordance with the laws of the People's Democratic Republic of Algeria, in particular Law No. 18-07 of 10 June 2018 on the protection of natural persons in the processing of personal data, as amended and supplemented by Law No. 25-11 of 2025, Law No. 18-05 of 10 May 2018 on electronic commerce, Law No. 09-03 of 25 February 2009 on consumer protection and the repression of fraud, Law No. 15-04 of 1 February 2015 on electronic signature and certification, and Presidential Decree No. 20-05 of 20 January 2020 on the security of information systems.

OPERATOR IDENTIFICATION (LEGAL NOTICE)
The Data Controller is: {{OPERATOR_LEGAL_NAME}} — Tax Identification Number (NIF): {{OPERATOR_NIF}} — Commercial Register (RC): {{OPERATOR_RC}} — Auto-entrepreneur card: {{OPERATOR_AUTO_ENTREPRENEUR}} — Registered address: {{OPERATOR_ADDRESS}} — Contact: {{OPERATOR_EMAIL}} — Data Protection Officer (DPO): {{DPO_CONTACT}}. These identifiers are maintained by the Operator on the Platform servers and are updated automatically in this document whenever they change.

1. DATA CONTROLLER & DATA PROTECTION OFFICER (DPO)
The Data Controller is the Operator of the Blasti Platform, whose full legal identity, commercial/professional registration details, physical address, official support channels, and Data Protection Officer (DPO) contact details are published in the Legal Notice and Support section on blastidz.online.

Blasti submits the declarations and prior authorization requests required by Law No. 18-07 (as amended by Law No. 25-11) to the National Authority for the Protection of Personal Data ("ANPDP"), maintains a record of processing activities, and conducts Data Protection Impact Assessments (DPIAs) where required. For customer data processed by an Agency within its own premises and operations, the Agency acts as an independent Data Controller (see Section 7).

2. CATEGORIES OF PERSONAL DATA WE COLLECT
Depending on your account type and use of the Platform, we collect and process:
- Personal & Account Data: full name, username, email address, mobile phone number, hashed password (irreversible hash), physical address (provided by Agencies or optionally by Customers), wilaya/commune, preferred language, and Platform User ID.
- Location Data: approximate location (e.g., wilaya/commune or coarse device location, where permitted) to display nearby Agencies and services.
- Photos & Media: profile images or Agency business photos voluntarily uploaded by users.
- Verification & Security Data: one-time verification codes (OTP) sent via SMS, WhatsApp, or email, delivery status, authentication logs, and IP addresses at security-relevant events.
- Tickets & App Activity Data: tickets and reservations, selected services, counters, timestamps, waiting/serving durations, cancellations, no-show flags, visit history, ratings/reviews, favourites, in-app search history, and app interaction events.
- Financial & Purchase History: subscription tiers, purchase history, billing identifiers, and transaction references processed via certified Algerian payment providers (CIB / EDAHABIA via Chargily). Blasti never collects or stores full payment card numbers or secret codes.
- App Info, Performance & Device IDs: device identifiers (including FCM push notification tokens and pairing tokens for kiosks, PCs, TVs, and printers), app version, OS/platform, crash logs, diagnostics, and other app performance metrics.
- Agency & Staff Data: agency registration details, branches, opening hours, operational analytics, staff roles, permissions, and staff activity logs.

3. PURPOSES AND LEGAL BASES
We process personal data strictly for specified, explicit, and legitimate purposes:
1. Account Creation, Authentication & Security: performance of the User Agreement and explicit consent at registration.
2. Queue & Reservation Services: issuing tickets, real-time queue tracking, and transactional turn notifications (performance of the Agreement).
3. Billing & Accounting: processing subscriptions/paid services and complying with Algerian commercial and tax obligations.
4. Diagnostics, Performance & Improvement: analyzing crash logs, diagnostics, and aggregated usage statistics (legitimate interest).
5. Security & Fraud Prevention: protecting Platform integrity and fulfilling legal obligations.
6. Direct Marketing (Optional): sent strictly with your separate, prior, and withdrawable opt-in consent (Article 37 of Law No. 18-07 and Articles 30-31 of Law No. 18-05).

4. CONSENT
At account creation, we obtain your free, specific, and informed consent via a mandatory checkbox and record consent metadata (document version, timestamp) as proof under Law No. 18-07. Where the Personal Data Protection Mode described by the Operator is active, IP addresses are not recorded with consent proofs or security events (see Section 9).

5. DATA SHARING
We do not sell your personal data. Data is shared strictly on a need-to-know basis with: (a) the specific Agency where you take a ticket or reservation; (b) certified Algerian payment providers (Chargily, CIB / EDAHABIA); (c) communications and cloud infrastructure providers (SMS, WhatsApp, email, push notifications, hosting) bound by strict confidentiality obligations; and (d) competent public authorities upon lawful request.

6. CROSS-BORDER DATA TRANSFERS
In compliance with Article 44 of Law No. 18-07 (as amended by Law No. 25-11), no personal data is transferred outside Algeria unless the destination ensures an adequate level of protection, prior authorization is granted by the ANPDP, or a statutory exception applies, always subject to appropriate safeguards.

7. RESPONSIBILITIES OF AGENCIES
Each Agency acts as an independent Data Controller for its customer relationship and in-premise queue displays (TV screens/kiosks), and is contractually bound to comply with Law No. 18-07/25-11, including data minimisation on public displays.

8. DATA RETENTION
- Account Data: retained for the life of the active account, then deleted or anonymized upon account deletion (except statutory records).
- OTP & Verification Logs: OTP codes expire within minutes; delivery logs up to 12 months.
- Tickets, Activity & Search History: retained up to 24 months after last activity, then deleted or anonymized (unless deleted earlier at your request).
- Billing & Accounting Records: retained for the statutory period under Algerian commercial and tax laws (up to 10 years).
- Security, Crash & Consent Logs: security/crash logs up to 12 months; consent proof up to 10 years.

9. SECURITY & DATA BREACH NOTIFICATION
We implement technical and organizational safeguards under Article 38 of Law No. 18-07, including encryption in transit (HTTPS/TLS), password hashing, access controls, backups, and audit logging. In the event of a personal data breach posing a risk to your rights, Blasti notifies the ANPDP within five (5) days and affected users as required by Law No. 25-11. When the Operator activates the Personal Data Protection Mode, IP-address recording is suspended Platform-wide and only strictly necessary technical indicators are retained.

10. YOUR RIGHTS & ACCOUNT DELETION
Under Articles 34-36 of Law No. 18-07, you have the right to information, access, rectification, erasure, and objection, free of charge.
- Account Deletion: you may permanently delete your account and personal data at any time via Profile Settings > Delete Account inside the app, or via the dedicated web deletion page on blastidz.online.
- Requests are processed within one (1) month. You may also lodge a complaint with the ANPDP (anpdp.dz).

11. MINORS, COOKIES & UPDATES
The Platform is not intended for unaccompanied minors (parental consent required under Article 7 of Law No. 18-07). Only strictly necessary technical cookies/local storage are used (no advertising trackers). Material updates are notified in-app prior to taking effect. Contact: official channels published on blastidz.online.`,
}
