/**
 * Clerk Webhook Handler
 *
 * Syncs Clerk user events to the smartzap_users table.
 * Events handled: user.created, user.updated, user.deleted
 * user.created is ignored for organization guests (ExeQ shares this Clerk instance).
 *
 * Setup: configure the webhook URL in Clerk Dashboard
 *   https://dashboard.clerk.com → Webhooks → Add endpoint
 *   URL: https://smartzap.optivra.digital/api/webhook/clerk
 *   Events: user.created, user.updated, user.deleted
 *
 * Required env var: CLERK_WEBHOOK_SECRET (from Clerk Dashboard → Webhooks → Signing Secret)
 */

import { NextRequest, NextResponse } from 'next/server'
import { Webhook } from 'svix'
import { clerkClient } from '@clerk/nextjs/server'
import { supabase } from '@/lib/supabase'

export const dynamic = 'force-dynamic'

interface ClerkEmailAddress {
  email_address: string
  id: string
  verification: { status: string } | null
}

interface ClerkUserPayload {
  id: string
  email_addresses: ClerkEmailAddress[]
  primary_email_address_id: string
  first_name: string | null
  last_name: string | null
  created_at: number
  updated_at: number
}

function getPrimaryEmail(payload: ClerkUserPayload): string {
  const primary = payload.email_addresses.find(
    (e) => e.id === payload.primary_email_address_id
  )
  return primary?.email_address ?? payload.email_addresses[0]?.email_address ?? ''
}

// Mesma regra do login (lib/clerk-auth.ts): só o e-mail principal VERIFICADO liga uma linha
// existente a um clerk_user_id; sem isso, qualquer um com o e-mail alheio assumiria a conta.
function getVerifiedPrimaryEmail(payload: ClerkUserPayload): string | null {
  const primary = payload.email_addresses.find(
    (e) => e.id === payload.primary_email_address_id
  )
  return primary?.verification?.status === 'verified' ? primary.email_address.toLowerCase() : null
}

function getFullName(payload: ClerkUserPayload): string {
  const parts = [payload.first_name, payload.last_name].filter(Boolean)
  return parts.join(' ') || ''
}

// O ExeQ usa a mesma instância Clerk e cria usuários só por convite de Organization; o SmartZap
// não usa Organizations. No user.created o convite pode estar pendente (membership ainda não
// existe) ou já aceito, por isso consulta os dois. Erro aqui vira 500 e o Clerk reenvia.
async function isOrganizationGuest(userId: string): Promise<boolean> {
  const { users } = await clerkClient()
  const [memberships, invitations] = await Promise.all([
    users.getOrganizationMembershipList({ userId, limit: 1 }),
    users.getOrganizationInvitationList({ userId, limit: 100 }),
  ])

  return (
    memberships.data.length > 0 ||
    invitations.data.some((i) => i.status === 'pending' || i.status === 'accepted')
  )
}

export async function POST(req: NextRequest) {
  const webhookSecret = process.env.CLERK_WEBHOOK_SECRET

  if (!webhookSecret) {
    console.error('[clerk-webhook] CLERK_WEBHOOK_SECRET não configurado')
    return NextResponse.json({ error: 'Webhook secret not configured' }, { status: 500 })
  }

  const svixId = req.headers.get('svix-id')
  const svixTimestamp = req.headers.get('svix-timestamp')
  const svixSignature = req.headers.get('svix-signature')

  if (!svixId || !svixTimestamp || !svixSignature) {
    return NextResponse.json({ error: 'Missing svix headers' }, { status: 400 })
  }

  const body = await req.text()

  let event: { type: string; data: ClerkUserPayload }
  try {
    const wh = new Webhook(webhookSecret)
    event = wh.verify(body, {
      'svix-id': svixId,
      'svix-timestamp': svixTimestamp,
      'svix-signature': svixSignature,
    }) as { type: string; data: ClerkUserPayload }
  } catch (err) {
    console.error('[clerk-webhook] Assinatura inválida:', err)
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  const { type, data } = event
  console.log(`[clerk-webhook] Evento: ${type} — userId: ${data.id}`)

  try {
    if (type === 'user.created') {
      const email = getPrimaryEmail(data)
      const name = getFullName(data)

      const { data: linked } = await supabase
        .from('smartzap_users')
        .select('id')
        .eq('clerk_user_id', data.id)
        .maybeSingle()
      if (linked) return NextResponse.json({ received: true })

      const { data: existing } = await supabase
        .from('smartzap_users')
        .select('id')
        .eq('email', email.toLowerCase())
        .single()

      if (!existing) {
        if (await isOrganizationGuest(data.id)) {
          console.log(`[clerk-webhook] Convidado de organização ignorado — userId: ${data.id}`)
          return NextResponse.json({ received: true })
        }

        const slug = email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-')
        const trialEndsAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString()

        const { data: org } = await supabase
          .from('organizations')
          .insert({
            name: name || email,
            slug: `${slug}-${data.id.slice(-6)}`,
            plan: 'basic',
            trial_ends_at: trialEndsAt,
            subscription_status: 'trial',
          })
          .select('id')
          .single()

        const { error } = await supabase.from('smartzap_users').insert({
          email: email.toLowerCase(),
          name: name || email,
          role: 'manager',
          password_hash: '',
          clerk_user_id: data.id,
          organization_id: org?.id ?? null,
          created_at: new Date(data.created_at).toISOString(),
        })
        if (error) {
          console.error('[clerk-webhook] Erro ao criar usuário:', error.message)
        } else {
          console.log(`[clerk-webhook] Usuário + org criados: ${email}`)
        }
      } else {
        const verifiedEmail = getVerifiedPrimaryEmail(data)
        if (verifiedEmail) {
          await supabase
            .from('smartzap_users')
            .update({ clerk_user_id: data.id })
            .eq('email', verifiedEmail)
            .is('clerk_user_id', null)
        }
        console.log(`[clerk-webhook] Usuário já existe: ${email}`)
      }
    }

    if (type === 'user.updated') {
      const name = getFullName(data)

      if (name) {
        await supabase
          .from('smartzap_users')
          .update({ name })
          .eq('clerk_user_id', data.id)
      }
    }

    // user.deleted: we keep the smartzap_users record for audit/data integrity
    // but could add soft-delete here if needed

    return NextResponse.json({ received: true })
  } catch (err) {
    console.error('[clerk-webhook] Erro interno:', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
