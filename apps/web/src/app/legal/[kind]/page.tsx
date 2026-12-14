import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PublicLegalPage } from '@/components/legal/public-legal-page';

/**
 * 0.7.03 — REAL, CLEAN legal-page URLs (no # fragment).
 *
 * The public Privacy Policy / User Agreements / account-deletion pages are
 * now served at their own filesystem routes:
 *   /legal/privacy        — Privacy Policy
 *   /legal/terms          — User Agreements (Customer / Owner / Staff)
 *   /legal/delete-account — account-deletion instructions + functional flow
 *
 * Requirements implemented here:
 *   • PUBLIC — reachable by direct link with no session at all, and equally
 *     reachable while an account is open (the pages are role-agnostic and
 *     never gate on auth; PublicLegalPage renders the same reader either way).
 *   • The URL carries no '#' — shareable exactly as printed by the admin
 *     Legal & Agreements console and linked from the home-page footer.
 *   • generateStaticParams keeps the static export (Capacitor mobile build)
 *     working: the three pages are pre-rendered as /legal/<kind>.html.
 *
 * The in-SPA hash deep links (#/legal/<kind>) keep working in parallel for
 * native shells and legacy bookmarks — PublicLegalPage runs in hash mode
 * when rendered by the SPA root (no pathKind prop).
 */

const LEGAL_KINDS = ['privacy', 'terms', 'delete-account'] as const;
type LegalKind = (typeof LEGAL_KINDS)[number];

/** Bilingual static titles (SSR metadata — the client refines with i18n). */
const KIND_TITLES: Record<LegalKind, string> = {
  privacy: 'سياسة الخصوصية | Privacy Policy — BLASTI',
  terms: 'اتفاقية المستخدم | User Agreement — BLASTI',
  'delete-account': 'حذف الحساب | Delete Account — BLASTI',
};

const KIND_DESCRIPTIONS: Record<LegalKind, string> = {
  privacy:
    'سياسة الخصوصية لمنصة بلاصتي (BLASTI) — حماية المعطيات الشخصية وفق القانون الجزائري 18-07 و 25-11. Privacy Policy of the BLASTI platform.',
  terms:
    'اتفاقيات استخدام منصة بلاصتي (BLASTI) — العميل، صاحب الوكالة، والموظف. User Agreements of the BLASTI platform.',
  'delete-account':
    'كيفية حذف حسابك في منصة بلاصتي (BLASTI) وحذف معطياتك. How to delete your BLASTI account and data.',
};

export const dynamicParams = false;

export function generateStaticParams() {
  return LEGAL_KINDS.map((kind) => ({ kind }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ kind: string }>;
}): Promise<Metadata> {
  const { kind } = await params;
  const normalized = (kind ?? '').toLowerCase() as LegalKind;
  if (LEGAL_KINDS.includes(normalized)) {
    return {
      title: KIND_TITLES[normalized],
      description: KIND_DESCRIPTIONS[normalized],
      alternates: { canonical: `/legal/${normalized}` },
    };
  }
  return { title: 'BLASTI' };
}

export default async function LegalDocumentPage({
  params,
}: {
  params: Promise<{ kind: string }>;
}) {
  const { kind } = await params;
  const normalized = (kind ?? '').toLowerCase();
  if (!LEGAL_KINDS.includes(normalized as LegalKind)) notFound();
  return <PublicLegalPage pathKind={normalized as LegalKind} />;
}
