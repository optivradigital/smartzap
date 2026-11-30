import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/webhook/clerk/route'

const m = vi.hoisted(() => ({
  linked: null as { id: string } | null,
  existing: null as { id: string } | null,
  insert: vi.fn(),
  update: vi.fn(),
  is: vi.fn(),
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
      select: () => ({
        eq: (column: string) => {
          const result = async () => ({ data: column === 'clerk_user_id' ? m.linked : m.existing })
          return { single: result, maybeSingle: result }
        },
      }),
      insert: (row: unknown) => {
        m.insert(table, row)
        return Object.assign(Promise.resolve({ error: null }), {
          select: () => ({ single: async () => ({ data: { id: 'org_db' } }) }),
        })
      },
      update: (row: unknown) => ({
        eq: (...filter: unknown[]) => {
          m.update(table, row, ...filter)
          return Object.assign(Promise.resolve({ error: null }), {
            is: async (...isFilter: unknown[]) => {
              m.is(...isFilter)
              return { error: null }
            },
          })
        },
      }),
    }),
  },
}))

function send(type: 'user.created' | 'user.updated', verification = 'verified') {
  return POST(
    new NextRequest('http://localhost/api/webhook/clerk', {
      method: 'POST',
      headers: { 'svix-id': 'id', 'svix-timestamp': '1', 'svix-signature': 'sig' },
      body: JSON.stringify({
        type,
        data: {
          id: 'user_123456',
          email_addresses: [
            { id: 'e1', email_address: 'Ana@Exemplo.com', verification: { status: verification } },
          ],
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

const userCreated = (verification?: string) => send('user.created', verification)
const list = (...data: object[]) => ({ data, totalCount: data.length })
const insertedTables = () => m.insert.mock.calls.map(([table]) => table)

describe('webhook Clerk: user.created', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv('CLERK_WEBHOOK_SECRET', 'whsec_teste')
    m.linked = null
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
    expect(m.update).toHaveBeenCalledWith(
      'smartzap_users',
      { clerk_user_id: 'user_123456' },
      'email',
      'ana@exemplo.com'
    )
    expect(m.is).toHaveBeenCalledWith('clerk_user_id', null)
    expect(m.insert).not.toHaveBeenCalled()
    expect(m.memberships).not.toHaveBeenCalled()
    expect(m.invitations).not.toHaveBeenCalled()
  })

  it('e-mail não verificado não vincula nem cria', async () => {
    m.existing = { id: 'u1' }
    expect((await userCreated('unverified')).status).toBe(200)
    expect(m.update).not.toHaveBeenCalled()
    expect(m.insert).not.toHaveBeenCalled()
  })

  it('clerk_user_id já ligado a uma linha não altera nada', async () => {
    m.linked = { id: 'u1' }
    expect((await userCreated()).status).toBe(200)
    expect(m.update).not.toHaveBeenCalled()
    expect(m.insert).not.toHaveBeenCalled()
  })

  it('user.updated troca o nome pelo clerk_user_id, nunca pelo e-mail', async () => {
    expect((await send('user.updated')).status).toBe(200)
    expect(m.update.mock.calls).toEqual([
      ['smartzap_users', { name: 'Ana' }, 'clerk_user_id', 'user_123456'],
    ])
  })
})
