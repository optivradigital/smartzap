import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHmac } from 'crypto'
import { NextRequest } from 'next/server'

// ── Mocks: Redis em memória, banco e sessão ──────────────────────────────────
const store = new Map<string, string>()
vi.mock('@/lib/redis', () => ({
  isRedisAvailable: () => true,
  redis: {
    get: async (k: string) => (store.has(k) ? JSON.parse(store.get(k)!) : null),
    set: async (k: string, v: unknown) => { store.set(k, JSON.stringify(v)); return 'OK' },
    keys: async (p: string) => [...store.keys()].filter(k => k.startsWith(p.replace('*', ''))),
    exists: async (k: string) => (store.has(k) ? 1 : 0),
  },
}))
const chain: Record<string, unknown> = {}
for (const m of ['select', 'eq', 'neq', 'update', 'upsert']) chain[m] = () => chain
chain.single = async () => ({ data: null })
vi.mock('@/lib/supabase', () => ({ supabase: { from: () => chain } }))
vi.mock('@/lib/supabase-db', () => ({
  settingsDb: { get: async () => 'verify-token', set: async () => {} },
  botDb: {},
  botConversationDb: { getByContact: async () => null, create: async () => ({ id: 'c1', status: 'active' }) },
  botMessageDb: { create: async () => {}, getByConversation: async () => [], updateStatus: async () => {} },
}))
let currentUser: { organizationId: string; role: string; isSuperAdmin?: boolean } | null = null
vi.mock('@/lib/clerk-auth', () => ({ getCurrentUser: async () => currentUser }))

const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
vi.stubGlobal('fetch', fetchMock)

const cfgKey = (org: string) => `whatsapp:provider:config:${org}`
const setCfg = (org: string, cfg: object) => store.set(cfgKey(org), JSON.stringify(cfg))
const getCfg = (org: string) => {
  const v = JSON.parse(store.get(cfgKey(org))!)
  return typeof v === 'string' ? JSON.parse(v) : v
}
const req = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://app.test${url}`, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  })
const flush = () => new Promise(r => setTimeout(r, 0))

beforeEach(() => {
  store.clear()
  fetchMock.mockClear()
  currentUser = { organizationId: 'org_a', role: 'manager' }
  process.env.EVOLUTION_API_URL = 'http://evo'
  process.env.EVOLUTION_API_KEY = 'global-key'
  process.env.EVOLUTION_PUBLIC_URL = 'https://evolution.optivra.digital'
  process.env.GPTMAKER_AGENT_ID = 'agente-global'
  process.env.GPTMAKER_JWT_TOKEN = 'token-global'
  delete process.env.GPTMAKER_GLOBAL_ORGS
  delete process.env.META_APP_SECRET
})

// ── C2 e A3: POST /api/whatsapp/provider ─────────────────────────────────────
describe('POST /api/whatsapp/provider', async () => {
  const { POST } = await import('@/app/api/whatsapp/provider/route')
  const base = { type: 'evolution', evolutionInstance: 'inst_a' }

  it('C2: recusa URL externa sem chave própria', async () => {
    const res = await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'https://atacante.example' }))
    expect(res.status).toBe(400)
    expect(store.has(cfgKey('org_a'))).toBe(false)
  })

  it('C2: aceita a URL pública compartilhada sem chave e URL própria com chave', async () => {
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'https://evolution.optivra.digital' }))).status).toBe(200)
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'https://evo.cliente.example', evolutionApiKey: 'propria' }))).status).toBe(200)
  })

  it('A3: manager sem token próprio não troca o Agent ID; manter o mesmo continua salvando', async () => {
    setCfg('org_a', { ...base, evolutionUrl: 'http://evo', gptmakerAgentId: 'agente-da-org' })
    const troca = await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo', gptmakerAgentId: 'agente-alheio' }))
    expect(troca.status).toBe(400)
    const mesmo = await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo', gptmakerAgentId: 'agente-da-org' }))
    expect(mesmo.status).toBe(200)
    const comToken = await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo', gptmakerAgentId: 'novo', gptmakerJwtToken: 'meu-token' }))
    expect(comToken.status).toBe(200)
  })

  it('A3: super admin pode apontar o Agent ID', async () => {
    currentUser = { organizationId: 'org_a', role: 'manager', isSuperAdmin: true }
    const res = await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo', gptmakerAgentId: 'agente-x' }))
    expect(res.status).toBe(200)
  })

  it('preserva segredos e campos só-servidor ao salvar pela UI', async () => {
    setCfg('org_a', { ...base, evolutionUrl: 'http://evo', evolutionWebhookSecret: 's', evolutionWebhookSecretActive: true,
      chatwootBotToken: 'cw', chatwootBotTokenActive: true, agentRouting: { default: 'x' }, chatwootTeamId: '3' })
    await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo', chatwootBotToken: 'injetado' }))
    const saved = getCfg('org_a')
    expect(saved).toMatchObject({ evolutionWebhookSecret: 's', evolutionWebhookSecretActive: true,
      chatwootBotToken: 'cw', chatwootBotTokenActive: true, agentRouting: { default: 'x' }, chatwootTeamId: '3' })
  })
})

// ── A1: POST /api/webhook ────────────────────────────────────────────────────
describe('POST /api/webhook', async () => {
  const { POST } = await import('@/app/api/webhook/route')
  const upsert = { event: 'messages.upsert', instance: 'inst_a',
    data: { key: { id: 'm1', remoteJid: '5511999999999@s.whatsapp.net', fromMe: false }, message: { conversation: 'oi' } } }
  const evoCfg = { type: 'evolution', evolutionUrl: 'http://evo', evolutionInstance: 'inst_a', gptmakerAgentId: 'ag', gptmakerJwtToken: 'tk' }

  it('Evolution sem segredo ativo: aceita (transição) e responde pelo agente da org', async () => {
    setCfg('org_a', evoCfg)
    expect((await POST(req('/api/webhook', upsert))).status).toBe(200)
    await flush()
    expect(fetchMock).toHaveBeenCalled()
  })

  it('Evolution: 1ª chamada com o segredo certo ativa; depois sem segredo dá 401 e não envia nada', async () => {
    setCfg('org_a', { ...evoCfg, evolutionWebhookSecret: 'seg' })
    expect((await POST(req('/api/webhook?secret=seg', upsert))).status).toBe(200)
    expect(getCfg('org_a').evolutionWebhookSecretActive).toBe(true)
    await flush()
    fetchMock.mockClear()
    expect((await POST(req('/api/webhook', upsert))).status).toBe(401)
    expect((await POST(req('/api/webhook?secret=errado', { ...upsert, event: 'messages.update', data: [] }))).status).toBe(401)
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('Evolution: status de instância que não é de nenhuma org é ignorado', async () => {
    const res = await POST(req('/api/webhook', { event: 'messages.update', instance: 'desconhecida',
      data: [{ key: { id: 'x', fromMe: true }, update: { status: 'READ' } }] }))
    expect(res.status).toBe(200)
  })

  const meta = JSON.stringify({ object: 'whatsapp_business_account', entry: [] })
  const sig = (s: string) => 'sha256=' + createHmac('sha256', s).update(meta).digest('hex')

  it('Meta sem META_APP_SECRET: aceita (inativa)', async () => {
    expect((await POST(req('/api/webhook', meta))).status).toBe(200)
  })

  it('Meta com META_APP_SECRET: 401 sem assinatura válida, 200 com ela', async () => {
    process.env.META_APP_SECRET = 'app-secret'
    expect((await POST(req('/api/webhook', meta))).status).toBe(401)
    expect((await POST(req('/api/webhook', meta, { 'x-hub-signature-256': sig('outro') }))).status).toBe(401)
    expect((await POST(req('/api/webhook', meta, { 'x-hub-signature-256': sig('app-secret') }))).status).toBe(200)
  })
})

// ── A2: POST /api/chatwoot-bot ───────────────────────────────────────────────
describe('POST /api/chatwoot-bot', async () => {
  const { POST } = await import('@/app/api/chatwoot-bot/route')
  const msg = { event: 'message_created', message_type: 'incoming', content: 'oi', id: 1, conversation: { id: 7 } }
  const cwCfg = { type: 'evolution', gptmakerAgentId: 'ag', gptmakerJwtToken: 'tk',
    chatwootUrl: 'https://cw.example', chatwootAccountId: '1', chatwootApiToken: 'api', chatwootBotToken: 'tok' }

  it('token certo ativa; depois sem token dá 401', async () => {
    setCfg('org_a', cwCfg)
    expect((await POST(req('/api/chatwoot-bot?orgId=org_a&token=tok', msg))).status).toBe(200)
    expect(getCfg('org_a').chatwootBotTokenActive).toBe(true)
    expect((await POST(req('/api/chatwoot-bot?orgId=org_a', { ...msg, id: 2 }))).status).toBe(401)
    expect((await POST(req('/api/chatwoot-bot?orgId=org_a&token=tox', { ...msg, id: 3 }))).status).toBe(401)
  })

  it('sem token ativo ainda aceita (transição)', async () => {
    setCfg('org_a', cwCfg)
    expect((await POST(req('/api/chatwoot-bot?orgId=org_a', msg))).status).toBe(200)
    expect(getCfg('org_a').chatwootBotTokenActive).toBeUndefined()
  })
})

// ── A3: POST /api/gptmaker/simulate ──────────────────────────────────────────
describe('POST /api/gptmaker/simulate', async () => {
  const { POST } = await import('@/app/api/gptmaker/simulate/route')
  it('org sem token próprio não usa o token global', async () => {
    setCfg('org_a', { type: 'evolution', gptmakerAgentId: 'agente-alheio' })
    const res = await POST(req('/api/gptmaker/simulate', { phone: '5511999999999', message: 'oi' }))
    expect(res.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

// ── B1: GET /api/webhook/info ────────────────────────────────────────────────
describe('GET /api/webhook/info', async () => {
  const { GET } = await import('@/app/api/webhook/info/route')
  it('anônimo recebe 401', async () => {
    currentUser = null
    expect((await GET()).status).toBe(401)
  })
  it('manager não vê o verify token; super admin vê', async () => {
    expect((await (await GET()).json()).webhookToken).toBe('')
    currentUser = { organizationId: 'org_a', role: 'manager', isSuperAdmin: true }
    expect((await (await GET()).json()).webhookToken).toBe('verify-token')
  })
})
