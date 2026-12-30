'use client'

// 0.6.142 — physical static-export route for the Branches Profile view.
// Mirrors the other /agency/* shims: guard, set the view, bounce to '/' where
// the hash-routed SPA renders AgencyBranchesProfile.

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useAppStore } from '@/store/use-app-store'
import { Loader2 } from 'lucide-react'

export default function AgencyBranchesProfilePage() {
  const setView = useAppStore((s) => s.setView);
  const user = useAppStore((s) => s.user);
  const isAuthenticated = useAppStore((s) => s.isAuthenticated);
  const router = useRouter()

  useEffect(() => {
    if (!isAuthenticated || (user?.role !== 'AGENCY_STAFF' && user?.role !== 'AGENCY_OWNER')) {
      router.replace('/')
      return
    }
    setView('agency-branches-profile')
    router.replace('/')
  }, [setView, router, user, isAuthenticated])

  return (
    <div className="flex items-center justify-center min-h-screen bg-background">
      <Loader2 className="h-8 w-8 animate-spin text-emerald-600" />
    </div>
  )
}
