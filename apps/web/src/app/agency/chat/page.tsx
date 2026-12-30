'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useAppStore } from '@/store/use-app-store'
import { Loader2 } from 'lucide-react'

/**
 * 0.7.17 — deep-link bridge for the internal agency chat
 * (#/agency/chat → view 'agency-chat'). Same pattern as the other agency
 * filesystem-route stubs.
 */
export default function AgencyChatPage() {
  const setView = useAppStore((s) => s.setView);
  const user = useAppStore((s) => s.user);
  const isAuthenticated = useAppStore((s) => s.isAuthenticated);
  const router = useRouter()

  useEffect(() => {
    if (!isAuthenticated || (user?.role !== 'AGENCY_STAFF' && user?.role !== 'AGENCY_OWNER')) {
      router.replace('/')
      return
    }
    setView('agency-chat')
    router.replace('/')
  }, [setView, router, user, isAuthenticated])

  return (
    <div className="flex items-center justify-center min-h-screen bg-background">
      <Loader2 className="h-8 w-8 animate-spin text-emerald-600" />
    </div>
  )
}
