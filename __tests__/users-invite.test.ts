import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// smartzap_users em memória: o POST busca por e-mail, insere e, se o convite falhar, apaga
let rows: Record<string, unknown>[] = []
const deleted: string[] = []
vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: () => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: null }) }) }),
      insert: (row: Record<string, unknown>) => ({
        select: () => ({
          single: async () => {
            const r = { id: 'novo', ...row }
            rows.push(r)
            return { data: r, error: null }
          },
        }),
      }),
      delete: () => ({ eq: async (_c: string, id: string) => { deleted.push(id); rows = rows.filter(r => r.id !== id) } }),
    }),
  },
}))

vi.mock('@/lib/role-guard', () => ({
  requireManager: async () => ({ user: { id: 'm1', organizationId: 'org_a', isSuperAdmin: false }, error: null }),
}))

let inviteError: unknown = null
let existingUsers: unknown[] = []
vi.mock('@clerk/nextjs/server', () => ({
  clerkClient: async () => ({
    invitations: { createInvitation: async () => { if (inviteError) throw inviteError } },
    users: { getUserList: async () => ({ data: existingUsers }) },
  }),
}))

import { POST } from '@/app/api/auth/users/route'

const post = () =>
  POST(new NextRequest('http://x/api/auth/users', {
    method: 'POST',
    body: JSON.stringify({ email: 'Pessoa@Forma.com', name: 'Pessoa', role: 'user' }),
  }))

beforeEach(() => {
  rows = []
  deleted.length = 0
  inviteError = null
  existingUsers = []
})

describe('POST /api/auth/users (convite)', () => {
  it('convite enviado: cria a linha na empresa do manager', async () => {
    const res = await post()
    expect(res.status).toBe(201)
    expect((await res.json()).invited).toBe(true)
    expect(rows[0]).toMatchObject({ email: 'pessoa@forma.com', organization_id: 'org_a', password_hash: '' })
  })

  it('e-mail já tem conta no Clerk (ex.: ExeQ): mantém a linha e avisa', async () => {
    inviteError = { errors: [{ message: 'already exists' }] }
    existingUsers = [{ id: 'user_exeq' }]
    const res = await post()
    const body = await res.json()
    expect(res.status).toBe(201)
    expect(body.invited).toBe(false)
    expect(body.message).toMatch(/primeiro login/)
    expect(deleted).toHaveLength(0)
    expect(rows).toHaveLength(1)
  })

  it('outro erro do Clerk: reverte a linha', async () => {
    inviteError = { errors: [{ message: 'quota' }] }
    const res = await post()
    expect(res.status).toBe(422)
    expect(deleted).toEqual(['novo'])
    expect(rows).toHaveLength(0)
  })
})
