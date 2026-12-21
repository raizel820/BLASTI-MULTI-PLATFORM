/**
 * ensure-pdp-customer-names.ts — one-shot boot repair (0.7.12).
 *
 * 0.7.00-0.7.11 created PDP-mode customer accounts with the CONSTANT
 * placeholder `fullName: 'Customer'`. Every surface renders
 * `fullName || username`, so all those accounts displayed "Customer"
 * instead of the unique, owner-chosen username — the exact regression the
 * PDP contract forbids ("the username is chosen by the account owner and
 * must never be replaced").
 *
 * The generator fix lives in routes/auth.ts (fullName = normalizedUsername
 * under the mode). This repair rewrites the ROWS that were already created
 * with the placeholder. Safe by construction:
 *   · role CUSTOMER only (PDP owner rows already carried the username)
 *   · fullName is EXACTLY the placeholder 'Customer'
 *   · email IS NULL — the PDP-mode signature (normal-mode signups always
 *     carry a verified email; profile edits cannot produce this exact
 *     combination)
 * and the replacement value is the account's own username — under the mode
 * real-name usernames are rejected server-side, so it is non-identifying
 * by the mode's own rule.
 *
 * Idempotent: re-running matches nothing. Failures log and never block boot.
 */
import { db } from '@blasti/db'

let done = false

export async function ensurePdpCustomerNames(): Promise<void> {
  if (done) return
  done = true
  try {
    const repaired: { id: string; username: string }[] = await db.$queryRaw`
      UPDATE "User"
      SET "fullName" = username, "updatedAt" = NOW()
      WHERE role = 'CUSTOMER'
        AND "fullName" = 'Customer'
        AND email IS NULL
      RETURNING id, username`
    if (repaired.length > 0) {
      console.log(`[ensure-pdp-customer-names] repaired ${repaired.length} PDP-era account(s): restored the owner-chosen username as the account name`)
    }
  } catch (error) {
    console.warn('[ensure-pdp-customer-names] repair skipped (non-blocking):', error instanceof Error ? error.message : error)
  }
}
