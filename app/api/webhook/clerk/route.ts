/**
 * Clerk Webhook Handler
 *
 * Syncs Clerk user events to the smartzap_users table.
 * Events handled: user.created, user.updated, user.deleted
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

/** Linha que já existe com o e-mail: só liga o clerk_user_id se o e-mail principal for verificado. */
async function linkExistingUser(payload: ClerkUserPayload): Promise<void> {
  const verifiedEmail = getVerifiedPrimaryEmail(payload)
  if (!verifiedEmail) return
  const { error } = await supabase
    .from('smartzap_users')
    .update({ clerk_user_id: payload.id })
    .eq('email', verifiedEmail)
    .is('clerk_user_id', null)
  if (error) throw error
}

function getFullName(payload: ClerkUserPayload): string {
  const parts = [payload.first_name, payload.last_name].filter(Boolean)
  return parts.join(' ') || ''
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

      // Erro de banco responde 500: o Clerk (svix) reenvia e o cadastro não se perde
      const { data: linked, error: linkedError } = await supabase
        .from('smartzap_users')
        .select('id')
        .eq('clerk_user_id', data.id)
        .maybeSingle()
      if (linkedError) throw linkedError
      if (linked) return NextResponse.json({ received: true })

      const { data: existing, error: existingError } = await supabase
        .from('smartzap_users')
        .select('id')
        .eq('email', email.toLowerCase())
        .maybeSingle()
      if (existingError) throw existingError

      if (!existing) {
        const slug = email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-')
        const trialEndsAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString()

        const { data: org, error: orgError } = await supabase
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
        if (orgError || !org) throw orgError ?? new Error('empresa não criada')

        const { error } = await supabase.from('smartzap_users').insert({
          email: email.toLowerCase(),
          name: name || email,
          role: 'manager',
          password_hash: '',
          clerk_user_id: data.id,
          organization_id: org.id,
          created_at: new Date(data.created_at).toISOString(),
        })
        if (error) {
          // Desfaz a empresa: o reenvio (ou a entrega concorrente que ganhou) cria/acha a certa,
          // sem deixar empresa órfã duplicada
          const { error: undoError } = await supabase.from('organizations').delete().eq('id', org.id)
          if (undoError) console.error(`[clerk-webhook] Empresa órfã ${org.id} não removida:`, undoError.message)
          // Duplicado (e-mail ou clerk_user_id gravado por outra entrega/convite no meio do caminho):
          // reenviar daria o mesmo erro para sempre; trata como "usuário já existe"
          if (error.code !== '23505') throw error
          await linkExistingUser(data)
          console.log(`[clerk-webhook] Usuário criado em paralelo, tratado como existente: ${email}`)
          return NextResponse.json({ received: true })
        }
        console.log(`[clerk-webhook] Usuário + org criados: ${email}`)
      } else {
        await linkExistingUser(data)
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
