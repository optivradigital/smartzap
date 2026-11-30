import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import http from 'node:http'

// DNS controlado pelo teste: nenhum nome é resolvido de verdade
let resolved: { address: string; family: number }[] = []
vi.mock('node:dns', () => ({
  lookup: (_h: string, _o: unknown, cb: (e: Error | null, a: unknown) => void) => cb(null, resolved),
}))
vi.mock('node:dns/promises', () => ({ lookup: async () => resolved }))

let incr: () => Promise<number>
const expire = vi.fn(async () => 1)
vi.mock('@/lib/redis', () => ({ redis: { incr: () => incr(), expire: () => expire() } }))

import { isPublicIp, isPublicUrl, evolutionFetch, publicFetch } from '@/lib/whatsapp-provider/evolution-url'
import { aiRateLimit, AI_REQUESTS_PER_HOUR } from '@/lib/ai-rate-limit'

const fetchMock = vi.fn(async () => new Response('compartilhada'))

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockClear()
  process.env.EVOLUTION_API_URL = 'http://evolution_api:8080'
  process.env.EVOLUTION_PUBLIC_URL = 'https://evolution.optivra.digital'
  resolved = [{ address: '93.184.216.34', family: 4 }]
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('SSRF: Evolution própria', () => {
  it('classifica endereços', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.18.0.2', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '::1', '::', 'fe80::1', 'fd00:ec2::254', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::a00:1', '2002:7f00:1::', 'nome']) {
      expect(isPublicIp(ip), ip).toBe(false)
    }
    for (const ip of ['8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700::1111']) expect(isPublicIp(ip), ip).toBe(true)
  })

  it('recusa no salvamento: IP interno (inclusive disfarçado), protocolo estranho e DNS para dentro', async () => {
    for (const url of ['http://127.0.0.1:8080', 'http://2130706433', 'http://0x7f.1', 'http://[::1]', 'http://[::ffff:10.0.0.1]',
      'http://169.254.169.254/latest', 'ftp://evo.cliente.com', 'file:///etc/passwd', 'nada']) {
      expect(await isPublicUrl(url), url).toBe(false)
    }
    expect(await isPublicUrl('https://evo.cliente.com')).toBe(true)
    resolved = [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]
    expect(await isPublicUrl('https://evo.cliente.com')).toBe(false)
  })

  it('compartilhada (interna ou pública) usa o fetch normal', async () => {
    for (const base of ['http://evolution_api:8080/', 'https://evolution.optivra.digital']) {
      await evolutionFetch(base, `${base}/x`)
    }
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('própria: bloqueia IP interno literal, outro caminho interno e DNS rebinding na conexão', async () => {
    for (const base of ['http://127.0.0.1:6379', 'http://[::1]']) {
      await expect(evolutionFetch(base, `${base}/x`)).rejects.toThrow(/não permitido/)
    }
    resolved = [{ address: '127.0.0.1', family: 4 }]
    await expect(evolutionFetch('http://rebind.test', 'http://rebind.test/x')).rejects.toThrow(/não permitido/)
    // Chatwoot (chatwoot-bot) usa o mesmo caminho: nem a Evolution compartilhada interna passa
    await expect(publicFetch('http://rebind.test/api/v1/accounts/1')).rejects.toThrow(/não permitido/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  const fakeServer = (statusCode: number, body = '') => vi.spyOn(http, 'request').mockImplementation(((_u: unknown, _o: unknown, cb: (r: unknown) => void) => {
    const res = Object.assign(new EventEmitter(), { statusCode, destroy: () => {} })
    return Object.assign(new EventEmitter(), {
      end: () => { cb(res); if (body) res.emit('data', Buffer.from(body)); res.emit('end') },
    })
  }) as never)

  it('própria: não segue redirect e usa conexão nova com lookup validado', async () => {
    const spy = fakeServer(302)
    await expect(evolutionFetch('http://evo.cliente.com', 'http://evo.cliente.com/x')).rejects.toThrow(/não permitido/)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][1]).toMatchObject({ agent: false, lookup: expect.any(Function) })
  })

  it('própria pública: devolve status e corpo', async () => {
    fakeServer(201, '{"ok":true}')
    const res = await evolutionFetch('http://evo.cliente.com', 'http://evo.cliente.com/x')
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ ok: true })
  })
})

describe('B5: limite de IA por empresa', () => {
  const user = { id: 'u1', organizationId: 'org_a' }

  it('libera até o limite, depois 429 com Retry-After', async () => {
    incr = async () => 1
    expect(await aiRateLimit(user)).toBeNull()
    expect(expire).toHaveBeenCalled()
    incr = async () => AI_REQUESTS_PER_HOUR
    expect(await aiRateLimit(user)).toBeNull()
    incr = async () => AI_REQUESTS_PER_HOUR + 1
    const res = await aiRateLimit(user)
    expect(res?.status).toBe(429)
    expect(Number(res?.headers.get('Retry-After'))).toBeGreaterThan(0)
  })

  it('Redis com erro ou travado: falha aberta', async () => {
    incr = async () => { throw new Error('down') }
    expect(await aiRateLimit(user)).toBeNull()
    vi.useFakeTimers()
    incr = () => new Promise(() => {})
    const pending = aiRateLimit(user)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await pending).toBeNull()
  })
})
