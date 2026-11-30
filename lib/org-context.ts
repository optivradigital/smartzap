/**
 * Organization Context Helper
 * 
 * Gets the current user's organization_id from their session.
 * Used by API routes to scope all database queries to the correct org.
 */

import { NextResponse } from 'next/server'
import { getCurrentUser } from './clerk-auth'
import { supabase } from './supabase'

export const SUPER_ADMIN_ORG = '*'  // Sentinel for super admin (sees all)

/**
 * Get organization ID for the current request.
 * Returns null if not authenticated.
 * Returns the selected org when a super admin has one active via cookie.
 * Returns SUPER_ADMIN_ORG ('*') only when super admin has no org selected (sees all).
 */
export async function getRequestOrgId(): Promise<string | null> {
  const user = await getCurrentUser()
  if (!user) return null
  if (user.isSuperAdmin) return user.organizationId || SUPER_ADMIN_ORG
  return user.organizationId || null
}

/**
 * Apply organization filter to a Supabase query builder.
 * Super admins bypass the filter (see all orgs).
 */
export function applyOrgFilter<T>(
  query: T & { eq: (col: string, val: string) => T },
  orgId: string
): T {
  if (orgId === SUPER_ADMIN_ORG) return query
  return query.eq('organization_id', orgId)
}

/**
 * O registro (organization_id dele) pode ser visto pela empresa da requisição?
 * Registro sem empresa só para o super admin sem empresa selecionada.
 */
export function canAccessOrgRecord(orgId: string, recordOrgId: string | null | undefined): boolean {
  if (orgId === SUPER_ADMIN_ORG) return true
  return !!recordOrgId && recordOrgId === orgId
}

type OrgTable = 'campaigns' | 'contacts' | 'bot_conversations' | 'template_projects'

export async function isRecordInOrg(table: OrgTable, id: string, orgId: string): Promise<boolean> {
  const { data } = await supabase.from(table).select('organization_id').eq('id', id).maybeSingle()
  return !!data && canAccessOrgRecord(orgId, data.organization_id)
}

/** Item de projeto de template: a empresa é a do projeto dele. */
export async function isTemplateItemInOrg(itemId: string, orgId: string): Promise<boolean> {
  const { data } = await supabase.from('template_project_items').select('project_id').eq('id', itemId).maybeSingle()
  return !!data && isRecordInOrg('template_projects', data.project_id, orgId)
}

type OrgGuard = { orgId: string; error: null } | { orgId: null; error: NextResponse }

/** 401 sem usuário SmartZap; 404 quando o registro não é da empresa (não revela se existe). */
export async function requireOrgRecord(table: OrgTable, id: string): Promise<OrgGuard> {
  const orgId = await getRequestOrgId()
  if (!orgId) return { orgId: null, error: NextResponse.json({ error: 'Não autenticado' }, { status: 401 }) }
  if (!(await isRecordInOrg(table, id, orgId))) {
    return { orgId: null, error: NextResponse.json({ error: 'Não encontrado' }, { status: 404 }) }
  }
  return { orgId, error: null }
}
