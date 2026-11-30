import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/webhook/clerk/route'

const m = vi.hoisted(() => ({
  linked: null as { id: string } | null,
  existing: null as { id: string } | null,
  lookupError: null as { message: string } | null,
  insertError: {} as Record<string, { message: string; code?: string }>,
  insert: vi.fn(),
  remove: vi.fn(),
  update: vi.fn(),
  is: vi.fn(),
}))

// A assinatura não é o que está em teste: o corpo passa direto.
vi.mock('svix', () => ({
  Webhook: class {
    verify(body: string) {
      return JSON.parse(body)
    }
  },
}))

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: (table: string) => ({
      select: () => ({
        eq: (column: string) => {
          const result = async () => ({ data: column === 'clerk_user_id' ? m.linked : m.existing, error: m.lookupError })
          return { single: result, maybeSingle: result }
        },
      }),
      insert: (row: unknown) => {
        m.insert(table, row)
        const error = m.insertError[table] ?? null
        return Object.assign(Promise.resolve({ error }), {
          select: () => ({ single: async () => ({ data: error ? null : { id: 'org_db' }, error }) }),
        })
      },
      delete: () => ({
        eq: async (...filter: unknown[]) => {
          m.remove(table, ...filter)
          return { error: null }
        },
      }),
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
const insertedTables = () => m.insert.mock.calls.map(([table]) => table)

describe('webhook Clerk: user.created', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv('CLERK_WEBHOOK_SECRET', 'whsec_teste')
    m.linked = null
    m.existing = null
    m.lookupError = null
    m.insertError = {}
  })

  it('falha ao gravar o usuário responde 500 (reenvio) e desfaz a empresa criada', async () => {
    m.insertError = { smartzap_users: { message: 'falhou' } }
    expect((await userCreated()).status).toBe(500)
    expect(insertedTables()).toEqual(['organizations', 'smartzap_users'])
    expect(m.remove).toHaveBeenCalledWith('organizations', 'id', 'org_db')
  })

  it('e-mail/clerk_user_id duplicado no meio do caminho: 200 sem empresa órfã, liga a linha existente', async () => {
    m.insertError = { smartzap_users: { message: 'duplicate key', code: '23505' } }
    expect((await userCreated()).status).toBe(200)
    expect(m.remove).toHaveBeenCalledWith('organizations', 'id', 'org_db')
    expect(m.update).toHaveBeenCalledWith('smartzap_users', { clerk_user_id: 'user_123456' }, 'email', 'ana@exemplo.com')
    expect(m.is).toHaveBeenCalledWith('clerk_user_id', null)
  })

  it('falha ao criar a empresa responde 500 e não cria usuário sem empresa', async () => {
    m.insertError = { organizations: { message: 'falhou' } }
    expect((await userCreated()).status).toBe(500)
    expect(insertedTables()).toEqual(['organizations'])
  })

  it('erro na consulta responde 500 sem criar nada', async () => {
    m.lookupError = { message: 'timeout' }
    expect((await userCreated()).status).toBe(500)
    expect(m.insert).not.toHaveBeenCalled()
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

  it('usuário existente só vincula o clerk_user_id', async () => {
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
