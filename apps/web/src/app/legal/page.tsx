'use client'

/**
 * /legal — friendly entry point that forwards to the Privacy Policy.
 * /legal/privacy is the canonical shareable URL (no # fragment); this stub
 * only exists so a bare /legal link never 404s. Same loader-redirect pattern
 * as the auth filesystem routes.
 */
import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2 } from 'lucide-react'

export default function LegalIndexPage() {
  const router = useRouter()

  useEffect(() => {
    router.replace('/legal/privacy')
  }, [router])

  return (
    <div className="flex items-center justify-center min-h-dvh bg-background">
      <Loader2 className="h-8 w-8 animate-spin text-emerald-600" />
    </div>
  )
}
