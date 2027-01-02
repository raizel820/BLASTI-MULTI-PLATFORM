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
  content: `Version: {{DOCUMENT_VERSION}} | Last Updated: {{LAST_UPDATED_DATE}} | Platform Release: 0.8.40 | ANPDP Ref: {{ANPDP_REF_NUMBER}} | Operator: {{OPERATOR_LEGAL_NAME}} ({{OPERATOR_LEGAL_STATUS}}) — Card/RC: {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — Bank account (RIB): {{OPERATOR_RIB}} — NIF: {{OPERATOR_NIF}} — Address: {{OPERATOR_ADDRESS}} — Email: {{OPERATOR_EMAIL}} — Phone: {{OPERATOR_PHONE}} — DPO: {{DPO_NAME}} ({{DPO_EMAIL}})

1. Legal Framework & Roles: Drafted under Law No. 18-07 as amended by Law No. 25-11, Laws 18-05, 09-03, 15-04, and Presidential Decree 20-05. Covers Web, Android (Google Play edition and Direct APK), Electron Desktop, and connected Kiosk/TV/Printer devices. Blasti acts as Data Controller for platform accounts, security, and billing, and as Data Processor (Art. 38) for Agency-level customer processing.

2. Data Collected & Legal Bases: Identity/account data (name, phone, email, optional avatar, hashed password, wilaya/commune), OTP codes, push notification tokens (FCM), device registration metadata for security/anti-fraud, ticket/no-show/chat history, reviews (excluding prohibited health data), Chargily payment references (CIB/EDAHABIA, no card storage), diagnostic/security logs (with rolling retention & password-gated cleanup), and agency/staff records. Processed under Art. 7 (contract performance, legal obligations, legitimate security interest, and recorded explicit consent). Marketing requires separate withdrawable consent (Art. 37).

3. Dual-Node Architecture, Sharing & International Transfers (Arts. 44 & 45): No data sales and no advertising trackers. All primary databases, accounts, queues, and personal data reside on the Algerian National Node (blastidz.online) at {{HOSTING_PROVIDER_NAME}} in {{HOSTING_COUNTRY}}. The auxiliary Oracle node (downloads.blastidz.online) is strictly zero-database and zero-PII: it never stores user accounts, tickets, or personal records, and handles only public non-personal snapshots, static web-export builds, and APK/AAB cryptographic release signing. Data is shared only with the relevant Agency, Chargily, communications providers ({{COMMUNICATION_PROVIDERS}}), hosting provider, and lawful authorities. Under Art. 44, no personal-data transfer to a foreign country occurs without prior ANPDP authorization and adequate protection (or an explicit Art. 45 exception), under reference {{ANPDP_REF_NUMBER}}.

4. Mobile Notifications (Android 14+ / 15 / 16): Turn-call alerts use Firebase Cloud Messaging (FCM) and native Android notifications (CallStyle incoming-call banners when unlocked in background). On the Direct APK edition only, the optional USE_FULL_SCREEN_INTENT permission enables lock-screen call wakeups (revocable anytime in Android Settings); it is excluded from the Google Play edition in compliance with Google Play policies.

5. Retention, Security, Account Deletion & Rights: Account data for account life; OTP, diagnostic vaults, and security logs up to 12 months (or earlier via retention cleanup); queue history up to 24 months; billing and consent proofs up to 10 years. Security complies with Art. 38 (TLS, HMAC-SHA256 authenticated LAN sync beacons, AES-256-GCM encrypted release keys, processing & breach registers, 5-day ANPDP breach notification under Law 25-11). Self-service account deletion (with or without login via OTP) is available anytime at /legal/delete-account: personal identifiers, avatars, push tokens, device registrations, favorites, notifications, pending alert jobs, and credentials are erased immediately, while anonymized ticket/billing/audit proofs remain where legally required. Exercise access, rectification, erasure, and objection rights via {{DPO_EMAIL}} (30-day response) or complain to ANPDP. Parental consent required for minors; strictly necessary technical cookies only.`,
}
