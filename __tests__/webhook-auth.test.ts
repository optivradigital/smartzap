import { describe, it, expect, beforeEach } from 'vitest'
import { createHmac } from 'crypto'
import { verifyMetaSignature, checkSharedSecret } from '@/lib/webhook-auth'
import { resolveGptMakerCreds } from '@/lib/gptmaker-credentials'

const sign = (body: string, secret: string) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')

describe('verifyMetaSignature (A1)', () => {
  const body = '{"object":"whatsapp_business_account"}'
  it('sem segredo configurado fica inativa (null)', () => {
    expect(verifyMetaSignature(body, null, '')).toBeNull()
  })
  it('aceita assinatura certa, inclusive do 2º app da lista', () => {
    expect(verifyMetaSignature(body, sign(body, 's1'), 's1')).toBe(true)
    expect(verifyMetaSignature(body, sign(body, 's2'), 's1, s2')).toBe(true)
  })
  it('recusa assinatura errada, ausente ou de corpo alterado', () => {
    expect(verifyMetaSignature(body, sign(body, 'outro'), 's1')).toBe(false)
    expect(verifyMetaSignature(body, null, 's1')).toBe(false)
    expect(verifyMetaSignature(body + ' ', sign(body, 's1'), 's1')).toBe(false)
  })
})

describe('checkSharedSecret (A1/A2)', () => {
  beforeEach(() => { process.env.NEXT_PUBLIC_APP_URL = 'https://smartzap.example' })
  const prod = ['smartzap.example']
  it('sem segredo ativo aceita em transição', () => {
    expect(checkSharedSecret(undefined, null, undefined)).toBe('transitional')
    expect(checkSharedSecret('abc', 'errado', [])).toBe('transitional')
  })
  it('segredo certo ativa; depois só passa com ele', () => {
    expect(checkSharedSecret('abc', 'abc', [])).toBe('activate')
    expect(checkSharedSecret('abc', 'abc', prod)).toBe('ok')
    expect(checkSharedSecret('abc', null, prod)).toBe('reject')
    expect(checkSharedSecret('abc', 'abd', prod)).toBe('reject')
  })
  it('ativação de outro ambiente (teste) não vale aqui', () => {
    expect(checkSharedSecret('abc', null, ['smartzap-teste.example'])).toBe('transitional')
  })
})

describe('resolveGptMakerCreds (A3)', () => {
  beforeEach(() => {
    process.env.GPTMAKER_AGENT_ID = 'agente-global'
    process.env.GPTMAKER_JWT_TOKEN = 'token-global'
    delete process.env.GPTMAKER_GLOBAL_ORGS
  })
  it('token próprio da org tem prioridade', () => {
    expect(resolveGptMakerCreds({ type: 'evolution', gptmakerAgentId: 'a', gptmakerJwtToken: 't' }, 'org_a'))
      .toEqual({ agentId: 'a', token: 't' })
  })
  it('strict (simulate) nunca usa o token global com org', () => {
    expect(resolveGptMakerCreds({ type: 'evolution', gptmakerAgentId: 'alheio' }, 'org_a', { strict: true }).token).toBeUndefined()
    expect(resolveGptMakerCreds(null, 'org_a', { strict: true }).token).toBeUndefined()
  })
  it('sem GPTMAKER_GLOBAL_ORGS (transição) mantém o comportamento antigo nas rotas de tráfego', () => {
    expect(resolveGptMakerCreds(null, 'org_a')).toEqual({ agentId: 'agente-global', token: 'token-global' })
  })
  it('com GPTMAKER_GLOBAL_ORGS, só as orgs da lista usam o token global', () => {
    process.env.GPTMAKER_GLOBAL_ORGS = 'org_demi, org_aurora'
    expect(resolveGptMakerCreds(null, 'org_demi').token).toBe('token-global')
    expect(resolveGptMakerCreds({ type: 'evolution', gptmakerAgentId: 'x' }, 'org_intrusa').token).toBeUndefined()
    expect(resolveGptMakerCreds(null, 'org_demi', { strict: true }).token).toBe('token-global')
  })
  it('super admin sem org continua usando o .env', () => {
    expect(resolveGptMakerCreds(null, null, { strict: true })).toEqual({ agentId: 'agente-global', token: 'token-global' })
  })
})
