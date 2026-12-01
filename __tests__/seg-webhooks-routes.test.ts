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
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))
let currentUser: { organizationId: string; role: string; isSuperAdmin?: boolean } | null = null
vi.mock('@/lib/clerk-auth', () => ({ getCurrentUser: async () => currentUser }))

const fetchMock = vi.fn(async (_url: unknown, _init?: { body?: string }) => new Response('{}', { status: 200 }))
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
  process.env.NEXT_PUBLIC_APP_URL = 'https://smartzap.example'
  fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }))
})
const evoAuthKey = (i: string) => `whatsapp:evolution:webhook-auth:${i}`
const getEvoAuth = (i: string) => {
  const v = JSON.parse(store.get(evoAuthKey(i))!)
  return typeof v === 'string' ? JSON.parse(v) : v
}

// ── C2 e A3: POST /api/whatsapp/provider ─────────────────────────────────────
describe('POST /api/whatsapp/provider', async () => {
  const { POST } = await import('@/app/api/whatsapp/provider/route')
  const base = { type: 'evolution', evolutionInstance: 'inst_a' }
  const instanceState = (status: number) => fetchMock.mockImplementation(async (url: unknown) =>
    new Response('{}', { status: String(url).includes('/instance/connectionState/') ? status : 200 }))
  beforeEach(() => { instanceState(404) }) // instância ainda não existe na Evolution compartilhada

  it('C2: recusa URL externa sem chave própria', async () => {
    const res = await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'https://atacante.example' }))
    expect(res.status).toBe(400)
    expect(store.has(cfgKey('org_a'))).toBe(false)
  })

  it('C2: aceita a URL pública compartilhada sem chave e URL própria com chave', async () => {
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'https://evolution.optivra.digital' }))).status).toBe(200)
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'https://evo.cliente.example', evolutionApiKey: 'propria' }))).status).toBe(200)
  })

  it('SSRF: recusa URL própria interna mesmo com chave própria', async () => {
    for (const evolutionUrl of ['http://169.254.169.254', 'http://127.0.0.1:3002', 'http://[::1]']) {
      expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl, evolutionApiKey: 'propria' }))).status).toBe(400)
    }
    expect(store.has(cfgKey('org_a'))).toBe(false)
  })

  it('recusa nome de instância que mudaria o endpoint; aceita espaços e colchetes no meio', async () => {
    for (const evolutionInstance of ['a/../b', 'outra?x', 'outra#', 'a%2Fb', '..', 'inst\ta', 'inst_a ', ' inst_a']) {
      expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionInstance, evolutionUrl: 'http://evo' }))).status, evolutionInstance).toBe(400)
    }
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionInstance: '[Lima] Aurora v2.1', evolutionUrl: 'http://evo' }))).status).toBe(200)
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

  it('instância já existente na Evolution compartilhada e sem dono: só o super admin vincula', async () => {
    instanceState(200)
    const res = await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo' }))
    expect(res.status).toBe(409)
    expect(store.has(cfgKey('org_a'))).toBe(false)
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://evo/instance/connectionState/inst_a')

    currentUser = { organizationId: 'org_a', role: 'manager', isSuperAdmin: true }
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo' }))).status).toBe(200)
  })

  it('a org regrava a própria instância; chave na Evolution compartilhada não pula a checagem', async () => {
    instanceState(200)
    setCfg('org_a', { ...base, evolutionUrl: 'http://evo' })
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo' }))).status).toBe(200)
    setCfg('org_a', { type: 'meta', evolutionInstance: 'inst_a' }) // config Meta com instância antiga não conta
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo' }))).status).toBe(409)
    // chave inventada na Evolution compartilhada não pula a checagem (pública ou interna)
    for (const evolutionUrl of ['http://evo', 'https://evolution.optivra.digital']) {
      const res = await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl, evolutionApiKey: 'inventada' }))
      expect(res.status, evolutionUrl).toBe(409)
      expect((await res.json()).error).toMatch(/super admin/)
    }
    expect(getCfg('org_a').type).toBe('meta')
    // o dono é global por nome: servidor próprio ou variação da URL compartilhada também não toma o nome
    for (const evolutionUrl of ['https://evo.cliente.example', 'http://evo/', 'https://EVOLUTION.optivra.digital/']) {
      expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl, evolutionApiKey: 'propria' }))).status, evolutionUrl).toBe(409)
    }
    expect(getCfg('org_a').type).toBe('meta')
    // nome livre no servidor compartilhado: servidor próprio com chave própria salva
    instanceState(404)
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'https://evo.cliente.example', evolutionApiKey: 'propria' }))).status).toBe(200)
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toBe('http://evo/instance/connectionState/inst_a')
  })

  it('sem Evolution compartilhada no ambiente não há o que checar (não responde 503)', async () => {
    instanceState(200)
    delete process.env.EVOLUTION_API_URL
    delete process.env.EVOLUTION_API_KEY
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'https://evo.cliente.example', evolutionApiKey: 'propria' }))).status).toBe(200)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('recusa campos de posse/URL que não sejam string (array furaria a regex e o ===)', async () => {
    setCfg('org_b', { type: 'evolution', evolutionUrl: 'http://evo', evolutionInstance: 'inst_b' })
    for (const extra of [{ evolutionInstance: ['inst_b'] }, { evolutionUrl: ['http://evo'] }, { evolutionApiKey: { a: 1 } },
      { chatwootUrl: ['https://cw.example'] }, { gptmakerAgentId: ['x'] }, { type: ['evolution'] }]) {
      expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo', ...extra }))).status, JSON.stringify(extra)).toBe(400)
    }
    for (const body of [null, ['x'], 'x']) expect((await POST(req('/api/whatsapp/provider', JSON.stringify(body)))).status).toBe(400)
    expect(store.has(cfgKey('org_a'))).toBe(false)
  })

  it('Evolution fora do ar na checagem: 503, não salva', async () => {
    instanceState(500)
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo' }))).status).toBe(503)
    expect(store.has(cfgKey('org_a'))).toBe(false)
  })

  it('SSRF: recusa URL interna do Chatwoot', async () => {
    for (const chatwootUrl of ['http://169.254.169.254', 'http://127.0.0.1:3002', 'http://10.0.0.5', 'file:///etc/passwd']) {
      expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo', chatwootUrl }))).status, chatwootUrl).toBe(400)
    }
    expect(store.has(cfgKey('org_a'))).toBe(false)
    expect((await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo', chatwootUrl: 'https://cw.example' }))).status).toBe(200)
  })

  it('preserva segredos e campos só-servidor ao salvar pela UI', async () => {
    setCfg('org_a', { ...base, evolutionUrl: 'http://evo',
      chatwootBotToken: 'cw', chatwootBotTokenActiveIn: ['smartzap.example'], agentRouting: { default: 'x' }, chatwootTeamId: '3' })
    await POST(req('/api/whatsapp/provider', { ...base, evolutionUrl: 'http://evo', chatwootBotToken: 'injetado', chatwootBotTokenActiveIn: [] }))
    const saved = getCfg('org_a')
    expect(saved).toMatchObject({
      chatwootBotToken: 'cw', chatwootBotTokenActiveIn: ['smartzap.example'], agentRouting: { default: 'x' }, chatwootTeamId: '3' })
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
    setCfg('org_a', evoCfg)
    store.set(evoAuthKey('inst_a'), JSON.stringify({ secret: 'seg' }))
    expect((await POST(req('/api/webhook?secret=seg', upsert))).status).toBe(200)
    expect(getEvoAuth('inst_a').activeIn).toEqual(['smartzap.example'])
    await flush()
    fetchMock.mockClear()
    expect((await POST(req('/api/webhook', upsert))).status).toBe(401)
    expect((await POST(req('/api/webhook?secret=errado', { ...upsert, event: 'messages.update', data: [] }))).status).toBe(401)
    await flush()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('Evolution: ativação feita no ambiente de teste não recusa nada na produção', async () => {
    setCfg('org_a', evoCfg)
    store.set(evoAuthKey('inst_a'), JSON.stringify({ secret: 'seg' }))
    process.env.NEXT_PUBLIC_APP_URL = 'https://smartzap-teste.example'
    await POST(req('/api/webhook?secret=seg', upsert))
    expect(getEvoAuth('inst_a').activeIn).toEqual(['smartzap-teste.example'])
    process.env.NEXT_PUBLIC_APP_URL = 'https://smartzap.example'
    expect((await POST(req('/api/webhook', { ...upsert, data: { ...upsert.data, key: { ...upsert.data.key, id: 'm2' } } }))).status).toBe(200)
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
    expect(getCfg('org_a').chatwootBotTokenActiveIn).toEqual(['smartzap.example'])
    expect((await POST(req('/api/chatwoot-bot?orgId=org_a', { ...msg, id: 2 }))).status).toBe(401)
    expect((await POST(req('/api/chatwoot-bot?orgId=org_a&token=tox', { ...msg, id: 3 }))).status).toBe(401)
  })

  it('sem token ativo ainda aceita (transição)', async () => {
    setCfg('org_a', cwCfg)
    expect((await POST(req('/api/chatwoot-bot?orgId=org_a', msg))).status).toBe(200)
    expect(getCfg('org_a').chatwootBotTokenActiveIn).toBeUndefined()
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

// ── A1: GET /api/whatsapp/status regrava o webhook sempre com o segredo da instância ──
describe('GET /api/whatsapp/status', async () => {
  const { GET } = await import('@/app/api/whatsapp/status/route')
  const webhookSetCalls = () => fetchMock.mock.calls.filter(c => String(c[0]).includes('/webhook/set/'))
  beforeEach(() => {
    process.env.EVOLUTION_WEBHOOK_BASE_URL = 'https://smartzap.example'
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url)
      if (u.includes('/instance/connectionState/')) return new Response(JSON.stringify({ instance: { state: 'open' } }))
      if (u.includes('/instance/fetchInstances')) return new Response('[]')
      return new Response('{}')
    })
  })

  it('super admin sem org (config global com instância de uma org) usa o segredo da instância', async () => {
    currentUser = { organizationId: '', role: 'super_admin', isSuperAdmin: true }
    setCfg('org_a', { type: 'evolution', evolutionUrl: 'http://evo', evolutionInstance: 'inst_a' })
    store.set('whatsapp:provider:config', JSON.stringify({ type: 'evolution', evolutionUrl: 'http://evo', evolutionInstance: 'inst_a' }))
    store.set(evoAuthKey('inst_a'), JSON.stringify({ secret: 'seg', activeIn: ['smartzap.example'] }))
    await GET()
    await flush()
    const body = JSON.parse(webhookSetCalls()[0][1]!.body!)
    expect(body.url).toBe('https://smartzap.example/api/webhook?secret=seg')
    expect(body.webhook_by_events).toBe(false)
  })

  it('duas orgs com a mesma instância regravam com o mesmo segredo', async () => {
    setCfg('org_a', { type: 'evolution', evolutionUrl: 'http://evo', evolutionInstance: 'inst_x' })
    setCfg('org_b', { type: 'evolution', evolutionUrl: 'http://evo', evolutionInstance: 'inst_x' })
    await GET()
    currentUser = { organizationId: 'org_b', role: 'manager' }
    await GET()
    await flush()
    const urls = webhookSetCalls().map(c => JSON.parse(c[1]!.body!).url)
    expect(urls).toHaveLength(2)
    expect(urls[0]).toContain('?secret=')
    expect(urls[0]).toBe(urls[1])
  })
})

describe('EvolutionProvider.configureWebhook', async () => {
  const { EvolutionProvider } = await import('@/lib/whatsapp-provider/evolution')
  it('devolve false quando a Evolution recusa (ex.: v2 com corpo v1)', async () => {
    fetchMock.mockImplementation(async () => new Response('{"message":"bad"}', { status: 400 }))
    expect(await new EvolutionProvider('http://evo', 'k', 'i').configureWebhook('https://app', 's')).toBe(false)
  })
  it('devolve true quando aceita', async () => {
    expect(await new EvolutionProvider('http://evo', 'k', 'i').configureWebhook('https://app', 's')).toBe(true)
  })
})
