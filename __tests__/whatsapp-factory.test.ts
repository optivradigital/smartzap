import { describe, it, expect, vi, beforeEach } from 'vitest'

const store = new Map<string, string>()
vi.mock('@/lib/redis', () => ({
  isRedisAvailable: () => true,
  redis: {
    get: async (k: string) => (store.has(k) ? JSON.parse(store.get(k)!) : null),
    set: async (k: string, v: unknown) => { store.set(k, JSON.stringify(v)); return 'OK' },
    keys: async (p: string) => [...store.keys()].filter(k => k.startsWith(p.replace('*', ''))),
  },
}))

import { loadProviderConfig, createWhatsAppProvider, findOrgByEvolutionInstance, isSharedEvolutionUrl, updateProviderConfig } from '@/lib/whatsapp-provider/factory'

beforeEach(() => {
  store.clear()
  process.env.EVOLUTION_API_URL = 'http://evo'
  process.env.EVOLUTION_API_KEY = 'k'
  process.env.EVOLUTION_INSTANCE = 'SmartZap'
  process.env.WHATSAPP_TOKEN = 'tok'
  process.env.WHATSAPP_PHONE_ID = '123'
})

describe('isolamento WhatsApp por org', () => {
  it('org sem config não herda a config global', async () => {
    store.set('whatsapp:provider:config', JSON.stringify({ type: 'evolution', evolutionInstance: 'SmartZap' }))
    expect(await loadProviderConfig('org_nova')).toBeNull()
  })

  it('org sem config não cai no número do .env', async () => {
    await expect(createWhatsAppProvider('org_nova')).rejects.toThrow(/não configurado/)
  })

  it('org evolution sem instância não usa a instância default', async () => {
    store.set('whatsapp:provider:config:org_a', JSON.stringify({ type: 'evolution' }))
    await expect(createWhatsAppProvider('org_a')).rejects.toThrow()
  })

  it('org legada só com credenciais Meta continua funcionando', async () => {
    store.set('settings:whatsapp:credentials:org_meta', JSON.stringify({ phoneNumberId: '999', accessToken: 'x' }))
    const p = await createWhatsAppProvider('org_meta')
    expect(p.type).toBe('meta')
  })

  it('URL pública da Evolution vira a interna', async () => {
    process.env.EVOLUTION_PUBLIC_URL = 'https://evolution.optivra.digital'
    store.set('whatsapp:provider:config:org_x', JSON.stringify({ type: 'evolution', evolutionUrl: 'https://evolution.optivra.digital/', evolutionInstance: 'x' }))
    expect((await loadProviderConfig('org_x'))?.evolutionUrl).toBe('http://evo')
  })

  it('sem org (legado) ainda usa o .env', async () => {
    const p = await createWhatsAppProvider(null)
    expect(p.type).toBe('evolution')
  })

  it('C2: URL externa sem chave própria nunca recebe a EVOLUTION_API_KEY', async () => {
    store.set('whatsapp:provider:config:org_atk', JSON.stringify({ type: 'evolution', evolutionUrl: 'https://atacante.example', evolutionInstance: 'x' }))
    expect((await loadProviderConfig('org_atk'))?.evolutionUrl).toBe('http://evo')
    const p = await createWhatsAppProvider('org_atk') as unknown as { baseUrl: string; apiKey: string }
    expect(p.baseUrl).toBe('http://evo')
    expect(p.apiKey).toBe('k')
  })

  it('C2: URL externa com chave própria continua valendo', async () => {
    store.set('whatsapp:provider:config:org_own', JSON.stringify({ type: 'evolution', evolutionUrl: 'https://evo.cliente.example', evolutionApiKey: 'propria', evolutionInstance: 'x' }))
    const p = await createWhatsAppProvider('org_own') as unknown as { baseUrl: string; apiKey: string }
    expect(p.baseUrl).toBe('https://evo.cliente.example')
    expect(p.apiKey).toBe('propria')
  })

  it('C2: URL pública da Evolution sem chave própria continua funcionando (vai para a interna)', async () => {
    process.env.EVOLUTION_PUBLIC_URL = 'https://evolution.optivra.digital'
    store.set('whatsapp:provider:config:org_pub', JSON.stringify({ type: 'evolution', evolutionUrl: 'https://evolution.optivra.digital', evolutionInstance: 'x' }))
    expect(isSharedEvolutionUrl('https://evolution.optivra.digital/')).toBe(true)
    expect(isSharedEvolutionUrl('https://atacante.example')).toBe(false)
    const p = await createWhatsAppProvider('org_pub') as unknown as { baseUrl: string }
    expect(p.baseUrl).toBe('http://evo')
  })

  it('updateProviderConfig grava só o patch, sem normalizar a URL salva', async () => {
    store.set('whatsapp:provider:config:org_u', JSON.stringify({ type: 'evolution', evolutionUrl: 'https://evolution.optivra.digital', evolutionInstance: 'x' }))
    await updateProviderConfig('org_u', { evolutionWebhookSecretActive: true })
    const saved = JSON.parse(JSON.parse(store.get('whatsapp:provider:config:org_u')!))
    expect(saved).toEqual({ type: 'evolution', evolutionUrl: 'https://evolution.optivra.digital', evolutionInstance: 'x', evolutionWebhookSecretActive: true })
  })

  it('findOrgByEvolutionInstance ignora configs meta com instância antiga', async () => {
    store.set('whatsapp:provider:config:org_meta', JSON.stringify({ type: 'meta', evolutionInstance: 'SmartZap' }))
    store.set('whatsapp:provider:config:org_evo', JSON.stringify({ type: 'evolution', evolutionInstance: 'SmartZap' }))
    expect(await findOrgByEvolutionInstance('SmartZap')).toBe('org_evo')
  })
})
