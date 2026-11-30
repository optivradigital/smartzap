import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/webhook/clerk/route'

const m = vi.hoisted(() => ({
  existing: null as { id: string } | null,
  insert: vi.fn(),
  update: vi.fn(),
  memberships: vi.fn(),
  invitations: vi.fn(),
}))

// A assinatura não é o que está em teste: o corpo passa direto.
vi.mock('svix', () => ({
  Webhook: class {
    verify(body: string) {
      return JSON.parse(body)
    }
  },
}))

vi.mock('@clerk/nextjs/server', () => ({
  clerkClient: async () => ({
    users: {
      getOrganizationMembershipList: m.memberships,
      getOrganizationInvitationList: m.invitations,
    },
  }),
}))

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: (table: string) => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: m.existing }) }) }),
      insert: (row: unknown) => {
        m.insert(table, row)
        return Object.assign(Promise.resolve({ error: null }), {
          select: () => ({ single: async () => ({ data: { id: 'org_db' } }) }),
        })
      },
      update: (row: unknown) => {
        m.update(table, row)
        return { eq: () => ({ is: async () => ({ error: null }) }) }
      },
    }),
  },
}))

function userCreated() {
  return POST(
    new NextRequest('http://localhost/api/webhook/clerk', {
      method: 'POST',
      headers: { 'svix-id': 'id', 'svix-timestamp': '1', 'svix-signature': 'sig' },
      body: JSON.stringify({
        type: 'user.created',
        data: {
          id: 'user_123456',
          email_addresses: [{ id: 'e1', email_address: 'Ana@Exemplo.com' }],
          primary_email_address_id: 'e1',
          first_name: 'Ana',
          last_name: null,
          created_at: 0,
          updated_at: 0,
        },
      }),
    })
  )
}

const list = (...data: object[]) => ({ data, totalCount: data.length })
const insertedTables = () => m.insert.mock.calls.map(([table]) => table)

describe('webhook Clerk: user.created', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv('CLERK_WEBHOOK_SECRET', 'whsec_teste')
    m.existing = null
    m.memberships.mockResolvedValue(list())
    m.invitations.mockResolvedValue(list())
  })

  it('cadastro normal cria empresa em trial e usuário manager', async () => {
    expect((await userCreated()).status).toBe(200)
    expect(insertedTables()).toEqual(['organizations', 'smartzap_users'])
    expect(m.insert.mock.calls[1][1]).toMatchObject({
      email: 'ana@exemplo.com',
      role: 'manager',
      organization_id: 'org_db',
    })
  })

  it.each(['pending', 'accepted'])('ignora convite de organização %s', async (status) => {
    m.invitations.mockResolvedValue(list({ status }))
    expect((await userCreated()).status).toBe(200)
    expect(m.insert).not.toHaveBeenCalled()
  })

  it('ignora quem já é membro de organização', async () => {
    m.memberships.mockResolvedValue(list({ id: 'orgmem_1' }))
    expect((await userCreated()).status).toBe(200)
    expect(m.insert).not.toHaveBeenCalled()
  })

  it.each(['revoked', 'expired'])('convite %s não bloqueia o cadastro', async (status) => {
    m.invitations.mockResolvedValue(list({ status }))
    await userCreated()
    expect(insertedTables()).toEqual(['organizations', 'smartzap_users'])
  })

  it.each(['memberships', 'invitations'] as const)(
    'falha na consulta de %s responde 500 sem criar nada',
    async (call) => {
      m[call].mockRejectedValue(new Error('Clerk fora do ar'))
      expect((await userCreated()).status).toBe(500)
      expect(m.insert).not.toHaveBeenCalled()
    }
  )

  it('usuário existente só vincula o clerk_user_id, sem consultar a Clerk', async () => {
    m.existing = { id: 'u1' }
    expect((await userCreated()).status).toBe(200)
    expect(m.update).toHaveBeenCalledWith('smartzap_users', { clerk_user_id: 'user_123456' })
    expect(m.insert).not.toHaveBeenCalled()
    expect(m.memberships).not.toHaveBeenCalled()
    expect(m.invitations).not.toHaveBeenCalled()
  })
})
