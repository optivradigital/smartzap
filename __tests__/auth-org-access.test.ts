import { describe, it, expect, vi, beforeEach } from 'vitest'

// Banco em memória: só o que clerk-auth e org-context usam (select/update + eq/is + maybeSingle)
type Row = Record<string, unknown>
const db: Record<string, Row[]> = {}
const updates: { table: string; patch: Row }[] = []

function from(table: string) {
  const filters: [string, unknown][] = []
  let patch: Row | null = null
  const rows = () => (db[table] || []).filter(r => filters.every(([c, v]) => (r[c] ?? null) === v))
  const builder = {
    select: () => builder,
    update: (p: Row) => { patch = p; return builder },
    eq: (c: string, v: unknown) => { filters.push([c, v]); return builder },
    is: (c: string, v: unknown) => { filters.push([c, v]); return builder },
    maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
    then: (resolve: (v: unknown) => unknown) => {
      if (patch) {
        rows().forEach(r => Object.assign(r, patch))
        updates.push({ table, patch })
      }
      return Promise.resolve({ data: null, error: null }).then(resolve)
    },
  }
  return builder
}

vi.mock('@/lib/supabase', () => ({ supabase: { from: (t: string) => from(t) } }))

let session: { userId: string | null; user: unknown } = { userId: null, user: null }
vi.mock('@clerk/nextjs/server', () => ({
  auth: async () => ({ userId: session.userId }),
  currentUser: async () => session.user,
}))
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }))

import { getCurrentUser } from '@/lib/clerk-auth'
import { canAccessOrgRecord, requireOrgRecord, isTemplateItemInOrg, SUPER_ADMIN_ORG } from '@/lib/org-context'

function clerk(id: string, email: string, status = 'verified') {
  return {
    id,
    primaryEmailAddressId: 'em_1',
    emailAddresses: [{ id: 'em_1', emailAddress: email, verification: { status } }],
  }
}
function login(id: string, email: string, status = 'verified') {
  session = { userId: id, user: clerk(id, email, status) }
}

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k]
  updates.length = 0
  session = { userId: null, user: null }
  db.smartzap_users = [
    { id: 'u1', email: 'ana@a.com', name: 'Ana', role: 'manager', organization_id: 'org_a', is_super_admin: false, clerk_user_id: 'user_ana' },
    { id: 'u2', email: 'velho@a.com', name: 'Velho', role: 'user', organization_id: 'org_a', is_super_admin: false, clerk_user_id: null },
    { id: 'u3', email: 'orfao@a.com', name: 'Órfão', role: 'manager', organization_id: null, is_super_admin: false, clerk_user_id: 'user_orfao' },
    { id: 'u4', email: 'root@optivra.digital', name: 'Root', role: 'super_admin', organization_id: null, is_super_admin: true, clerk_user_id: 'user_root' },
  ]
})

describe('getCurrentUser: sessão Clerk não basta', () => {
  it('acha o usuário pelo clerk_user_id', async () => {
    login('user_ana', 'ana@a.com')
    expect((await getCurrentUser())?.organizationId).toBe('org_a')
  })

  it('usuário Clerk sem linha no SmartZap não entra', async () => {
    login('user_sem_linha', 'alguem@exemplo.com')
    expect(await getCurrentUser()).toBeNull()
  })

  it('e-mail de outro usuário já ligado a outro clerk_user_id não dá acesso', async () => {
    // troca do e-mail principal no Clerk para o e-mail da Ana
    login('user_atacante', 'ana@a.com')
    expect(await getCurrentUser()).toBeNull()
  })

  it('usuário antigo sem clerk_user_id entra pelo e-mail verificado e fica ligado', async () => {
    login('user_velho', 'Velho@A.com')
    expect((await getCurrentUser())?.id).toBe('u2')
    expect(db.smartzap_users.find(r => r.id === 'u2')?.clerk_user_id).toBe('user_velho')
    // depois de ligado, outro id Clerk com o mesmo e-mail não entra mais
    login('user_outro', 'velho@a.com')
    expect(await getCurrentUser()).toBeNull()
  })

  it('e-mail não verificado não serve de fallback', async () => {
    login('user_velho', 'velho@a.com', 'unverified')
    expect(await getCurrentUser()).toBeNull()
    expect(updates).toHaveLength(0)
  })

  it('usuário comum sem empresa não entra (cairia nas credenciais globais)', async () => {
    login('user_orfao', 'orfao@a.com')
    expect(await getCurrentUser()).toBeNull()
  })

  it('super admin sem empresa continua entrando', async () => {
    login('user_root', 'root@optivra.digital')
    expect((await getCurrentUser())?.isSuperAdmin).toBe(true)
  })

  it('sem sessão: null', async () => {
    expect(await getCurrentUser()).toBeNull()
  })
})

describe('posse por empresa', () => {
  it('registro sem empresa só para o super admin sem empresa selecionada', () => {
    expect(canAccessOrgRecord('org_a', null)).toBe(false)
    expect(canAccessOrgRecord('org_a', undefined)).toBe(false)
    expect(canAccessOrgRecord(SUPER_ADMIN_ORG, null)).toBe(true)
  })

  it('registro de outra empresa é negado; da própria, liberado', () => {
    expect(canAccessOrgRecord('org_a', 'org_b')).toBe(false)
    expect(canAccessOrgRecord('org_a', 'org_a')).toBe(true)
  })

  it('item de projeto de template vale pela empresa do projeto', async () => {
    db.template_projects = [{ id: 'p_a', organization_id: 'org_a' }, { id: 'p_b', organization_id: 'org_b' }]
    db.template_project_items = [{ id: 'i_a', project_id: 'p_a' }, { id: 'i_b', project_id: 'p_b' }]
    expect(await isTemplateItemInOrg('i_a', 'org_a')).toBe(true)
    expect(await isTemplateItemInOrg('i_b', 'org_a')).toBe(false)
    expect(await isTemplateItemInOrg('nao_existe', 'org_a')).toBe(false)
    expect(await isTemplateItemInOrg('i_b', SUPER_ADMIN_ORG)).toBe(true)
  })

  it('requireOrgRecord: 401 sem usuário SmartZap, 404 fora da empresa, ok na própria', async () => {
    db.bot_conversations = [
      { id: 'c_a', organization_id: 'org_a' },
      { id: 'c_b', organization_id: 'org_b' },
      { id: 'c_null', organization_id: null },
    ]

    login('user_sem_linha', 'alguem@exemplo.com')
    expect((await requireOrgRecord('bot_conversations', 'c_a')).error?.status).toBe(401)

    login('user_ana', 'ana@a.com')
    expect((await requireOrgRecord('bot_conversations', 'c_b')).error?.status).toBe(404)
    expect((await requireOrgRecord('bot_conversations', 'c_null')).error?.status).toBe(404)
    expect((await requireOrgRecord('bot_conversations', 'nao_existe')).error?.status).toBe(404)
    expect(await requireOrgRecord('bot_conversations', 'c_a')).toEqual({ orgId: 'org_a', error: null })
  })
})
