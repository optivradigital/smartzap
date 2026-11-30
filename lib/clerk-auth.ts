import { auth, currentUser } from '@clerk/nextjs/server'
import { supabase } from './supabase'
import type { SmartZapUser } from './multi-user-auth'
import { cookies } from 'next/headers'

const ACTIVE_ORG_COOKIE = 'smartzap_active_org'

type ClerkIdentity = {
  id: string
  primaryEmailAddressId: string | null
  emailAddresses: { id: string; emailAddress: string; verification: { status: string } | null }[]
}

const USER_COLUMNS = 'id, email, name, role, organization_id, is_super_admin'

/**
 * Linha de smartzap_users do usuário Clerk. A instância Clerk é compartilhada com o ExeQ, então
 * sessão válida não basta: só entra quem tem linha ligada a este clerk_user_id. Linha antiga sem
 * clerk_user_id é achada pelo e-mail principal VERIFICADO e ligada a este id na hora.
 */
export async function findSmartZapUserRow(clerkUser: ClerkIdentity) {
  const { data: byId } = await supabase
    .from('smartzap_users')
    .select(USER_COLUMNS)
    .eq('clerk_user_id', clerkUser.id)
    .maybeSingle()
  if (byId) return byId

  const primary = clerkUser.emailAddresses.find(e => e.id === clerkUser.primaryEmailAddressId)
  if (!primary || primary.verification?.status !== 'verified') return null

  const { data: byEmail } = await supabase
    .from('smartzap_users')
    .select(USER_COLUMNS)
    .eq('email', primary.emailAddress.toLowerCase())
    .is('clerk_user_id', null)
    .maybeSingle()
  if (!byEmail) return null

  await supabase
    .from('smartzap_users')
    .update({ clerk_user_id: clerkUser.id })
    .eq('id', byEmail.id)
    .is('clerk_user_id', null)
  return byEmail
}

export async function getCurrentUser(): Promise<SmartZapUser | null> {
  try {
    const { userId } = await auth()
    if (!userId) return null

    const clerkUser = await currentUser()
    if (!clerkUser) return null

    const user = await findSmartZapUserRow(clerkUser)
    if (!user) return null
    // Sem empresa, as credenciais caem nas globais (settings:whatsapp:credentials, .env): só o super admin.
    if (!user.is_super_admin && !user.organization_id) return null

    const isSuperAdmin = user.is_super_admin || false
    let effectiveOrgId: string | undefined = user.organization_id || undefined

    if (isSuperAdmin) {
      const cookieStore = await cookies()
      const activeOrg = cookieStore.get(ACTIVE_ORG_COOKIE)?.value
      if (activeOrg) effectiveOrgId = activeOrg
    }

    return {
      id: user.id,
      email: user.email,
      name: user.name || '',
      role: user.role as 'admin' | 'user',
      createdAt: '',
      organizationId: effectiveOrgId,
      isSuperAdmin,
    }
  } catch {
    return null
  }
}

export async function getActiveOrgId(): Promise<string | null> {
  try {
    const cookieStore = await cookies()
    return cookieStore.get(ACTIVE_ORG_COOKIE)?.value || null
  } catch {
    return null
  }
}
