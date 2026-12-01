/**
 * API: WhatsApp Provider Settings
 * GET  — retorna config atual (manager+)
 * POST — salva nova config (manager+)
 */

import { NextRequest, NextResponse } from 'next/server'
import { saveProviderConfig, loadProviderConfig, updateProviderConfig, isOrgScoped, isSharedEvolutionUrl, findOrgByEvolutionInstance } from '@/lib/whatsapp-provider/factory'
import { newWebhookSecret } from '@/lib/webhook-auth'
import { isPublicUrl } from '@/lib/whatsapp-provider/evolution-url'
import { requireManager } from '@/lib/role-guard'
import { getCurrentUser } from '@/lib/clerk-auth'
import type { ProviderConfig } from '@/lib/whatsapp-provider/types'

/**
 * true/false = a instância existe/não existe na Evolution compartilhada; null = não deu para saber.
 * O dono é global por NOME (findOrgByEvolutionInstance ignora a URL), por isso vale para qualquer URL.
 * Usa o mesmo contrato que o app já usa para criar a instância (connectionState → 404 = não existe).
 */
async function sharedEvolutionInstanceExists(instance: string): Promise<boolean | null> {
  const base = process.env.EVOLUTION_API_URL?.replace(/\/+$/, '')
  // Sem Evolution compartilhada neste ambiente não há instância alheia para tomar
  if (!base || !process.env.EVOLUTION_API_KEY) return false
  try {
    const res = await fetch(`${base}/instance/connectionState/${encodeURIComponent(instance)}`, {
      headers: { apikey: process.env.EVOLUTION_API_KEY },
      signal: AbortSignal.timeout(10_000),
    })
    if (res.status === 404) return false
    return res.ok ? true : null
  } catch {
    return null
  }
}

const STRING_FIELDS = [
  'type', 'phoneNumberId', 'businessAccountId', 'accessToken', 'evolutionUrl', 'evolutionApiKey',
  'evolutionInstance', 'gptmakerAgentId', 'gptmakerJwtToken', 'gptmakerChannelId', 'chatwootUrl',
  'chatwootAccountId', 'chatwootApiToken', 'chatwootInboxId',
] as const

export async function GET() {
  const { error } = await requireManager()
  if (error) return error

  const user = await getCurrentUser()
  const orgId = user?.organizationId
  const config = await loadProviderConfig(orgId)

  // Token da URL do Agent Bot do Chatwoot (achado A2): gerado aqui para a UI mostrar a URL nova
  if (config?.chatwootUrl && !config.chatwootBotToken && isOrgScoped(orgId)) {
    config.chatwootBotToken = newWebhookSecret()
    await updateProviderConfig(orgId, { chatwootBotToken: config.chatwootBotToken })
  }

  // If no Redis config, fall back to env vars for Evolution (server-configured deployments)
  const effectiveConfig: Partial<ProviderConfig> = config ?? {}
  const evolutionUrlFromEnv = process.env.EVOLUTION_API_URL || ''
  const evolutionKeyFromEnv = process.env.EVOLUTION_API_KEY || ''
  // Instância do .env pertence a uma org específica — org nova não herda
  const evolutionInstanceFromEnv = isOrgScoped(orgId) ? '' : process.env.EVOLUTION_INSTANCE || ''

  const hasEnvEvolution = !!(evolutionUrlFromEnv && evolutionKeyFromEnv)
  const resolvedType = effectiveConfig.type || (hasEnvEvolution ? 'evolution' : 'meta')
  const rawEvolutionUrl = effectiveConfig.evolutionUrl || evolutionUrlFromEnv
  // Form mostra a URL pública; a interna (Docker) só é usada no servidor (toInternalEvolutionUrl)
  const resolvedEvolutionUrl = process.env.EVOLUTION_PUBLIC_URL && rawEvolutionUrl === evolutionUrlFromEnv
    ? process.env.EVOLUTION_PUBLIC_URL
    : rawEvolutionUrl
  const resolvedEvolutionInstance = effectiveConfig.evolutionInstance || evolutionInstanceFromEnv
  const resolvedEvolutionKeyExists = !!(effectiveConfig.evolutionApiKey || evolutionKeyFromEnv)

  const hasToken = !!(effectiveConfig.accessToken)
  const hasGptToken = !!(effectiveConfig.gptmakerJwtToken)
  const hasChatwootToken = !!(effectiveConfig.chatwootApiToken)

  return NextResponse.json({
    type: resolvedType,
    phoneNumberId: effectiveConfig.phoneNumberId || '',
    businessAccountId: effectiveConfig.businessAccountId || '',
    accessToken: '',
    tokenSaved: hasToken,
    tokenPreview: hasToken ? effectiveConfig.accessToken!.slice(0, 8) + '••••••' : '',
    evolutionUrl: resolvedEvolutionUrl,
    evolutionInstance: resolvedEvolutionInstance,
    evolutionApiKey: '',
    evolutionKeySaved: resolvedEvolutionKeyExists,
    gptmakerAgentId: effectiveConfig.gptmakerAgentId || '',
    gptmakerJwtToken: '',
    gptmakerJwtTokenSaved: hasGptToken,
    gptmakerJwtTokenPreview: hasGptToken ? effectiveConfig.gptmakerJwtToken!.slice(0, 8) + '••••••' : '',
    gptmakerDirectChannel: effectiveConfig.gptmakerDirectChannel ?? false,
    chatwootUrl: effectiveConfig.chatwootUrl || '',
    chatwootAccountId: effectiveConfig.chatwootAccountId || '',
    chatwootApiToken: '',
    chatwootApiTokenSaved: hasChatwootToken,
    chatwootApiTokenPreview: hasChatwootToken ? effectiveConfig.chatwootApiToken!.slice(0, 8) + '••••••' : '',
    chatwootInboxId: effectiveConfig.chatwootInboxId || '',
    chatwootBotToken: effectiveConfig.chatwootBotToken || '',
  })
}

export async function POST(req: NextRequest) {
  const { user: guardUser, error } = await requireManager()
  if (error) return error

  const user = await getCurrentUser()
  const orgId = user?.organizationId

  const body: ProviderConfig & { tokenSaved?: boolean; evolutionKeySaved?: boolean } = await req.json()

  // Campos que viram chave de posse, URL ou comparação (===) precisam ser string: um array passaria
  // na regex do nome da instância e furaria as comparações
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      STRING_FIELDS.some(f => body[f] !== undefined && typeof body[f] !== 'string')) {
    return NextResponse.json({ error: 'Corpo inválido: os campos de texto devem ser string.' }, { status: 400 })
  }

  if (!body.type || !['meta', 'evolution'].includes(body.type)) {
    return NextResponse.json({ error: 'type deve ser meta ou evolution' }, { status: 400 })
  }

  if (body.type === 'evolution') {
    if (!body.evolutionUrl) return NextResponse.json({ error: 'evolutionUrl é obrigatório' }, { status: 400 })
    if (!body.evolutionInstance) return NextResponse.json({ error: 'evolutionInstance é obrigatório' }, { status: 400 })
    // O nome vai no caminho da URL: "/", "?", "#", controle ou espaço nas pontas mudariam o endpoint
    // ou o dono da instância (a Evolution compartilhada recebe a chave global)
    if (!/^(?!\.{1,2}$)(?!\s)[^/\\?#%\x00-\x1f\x7f]+(?<!\s)$/.test(body.evolutionInstance)) {
      return NextResponse.json({ error: 'Nome da instância inválido: não use / \\ ? # % nem espaços no começo ou no fim.' }, { status: 400 })
    }
    const owner = await findOrgByEvolutionInstance(body.evolutionInstance)
    if (owner && owner !== orgId) {
      return NextResponse.json({ error: 'Essa instância já está em uso por outra organização. Escolha outro nome.' }, { status: 409 })
    }
    if (!body.evolutionApiKey) {
      const existing = await loadProviderConfig(orgId)
      body.evolutionApiKey = existing?.evolutionApiKey || ''
      // Sem chave própria a factory usa EVOLUTION_API_KEY (infra compartilhada) — UI já mostra "chave salva"
      if (!body.evolutionApiKey && !process.env.EVOLUTION_API_KEY) return NextResponse.json({ error: 'evolutionApiKey é obrigatório' }, { status: 400 })
    }
    // C2: a chave global só serve para a Evolution compartilhada
    if (!body.evolutionApiKey && !isSharedEvolutionUrl(body.evolutionUrl)) {
      return NextResponse.json({ error: 'Para usar um servidor Evolution próprio, informe a API key dele.' }, { status: 400 })
    }
    if (!isSharedEvolutionUrl(body.evolutionUrl) && !(await isPublicUrl(body.evolutionUrl))) {
      return NextResponse.json({ error: 'URL da Evolution inválida: use um endereço http(s) público (endereços internos não são aceitos).' }, { status: 400 })
    }
    // Instância que já existe na Evolution compartilhada e não é desta org (ex.: usada só pelo Make)
    // seria tomada por ela — com qualquer URL ou chave: o dono é registrado pelo nome e a org passa a
    // receber os eventos. Instância nova continua livre (é criada no QR); vincular existente é do super admin.
    if (!guardUser.isSuperAdmin) {
      const current = await loadProviderConfig(orgId)
      const isOwn = current?.type === 'evolution' && current.evolutionInstance === body.evolutionInstance
      if (!isOwn) {
        const exists = await sharedEvolutionInstanceExists(body.evolutionInstance)
        if (exists !== false) {
          return NextResponse.json({
            error: exists
              ? 'Essa instância já existe no servidor e não está vinculada a esta empresa. Escolha outro nome ou peça ao super admin para vinculá-la (inclusive para reconectar um número que foi desconectado ou trocado de instância).'
              : 'Não foi possível verificar a instância na Evolution. Tente de novo em instantes.',
          }, { status: exists ? 409 : 503 })
        }
      }
    }
  }

  // Chatwoot é chamado pelo servidor (chatwoot-bot): só endereço público, como a Evolution própria
  if (body.chatwootUrl && !(await isPublicUrl(body.chatwootUrl))) {
    return NextResponse.json({ error: 'URL do Chatwoot inválida: use um endereço http(s) público (endereços internos não são aceitos).' }, { status: 400 })
  }

  if (body.type === 'meta') {
    if (!body.phoneNumberId) return NextResponse.json({ error: 'phoneNumberId é obrigatório' }, { status: 400 })
    if (!body.accessToken) {
      const existing = await loadProviderConfig(orgId)
      body.accessToken = existing?.accessToken || ''
      if (!body.accessToken) return NextResponse.json({ error: 'accessToken é obrigatório' }, { status: 400 })
    }
  }

  // GPT Maker: keep existing token if not sent
  if (!body.gptmakerJwtToken) {
    const existing = await loadProviderConfig(orgId)
    body.gptmakerJwtToken = existing?.gptmakerJwtToken || ''
  }

  // Chatwoot: keep existing token if not sent
  if (!body.chatwootApiToken) {
    const existing = await loadProviderConfig(orgId)
    body.chatwootApiToken = existing?.chatwootApiToken || ''
  }

  // Preserve gptmakerChannelId from existing config if not sent
  let existingChannelId: string | undefined
  if (!body.gptmakerChannelId) {
    const existing = await loadProviderConfig(orgId)
    existingChannelId = existing?.gptmakerChannelId
  }

  const existing = await loadProviderConfig(orgId)
  // A3: sem token GPT Maker próprio, a org usa o token global (workspace da Optivra); só o
  // super admin pode apontar essa org para outro agente.
  if (!guardUser.isSuperAdmin && !body.gptmakerJwtToken && body.gptmakerAgentId &&
      body.gptmakerAgentId !== existing?.gptmakerAgentId) {
    return NextResponse.json({ error: 'Para trocar o Agent ID, informe o JWT Token do seu workspace GPT Maker.' }, { status: 400 })
  }

  const configToSave: ProviderConfig = {
    type: body.type,
    phoneNumberId: body.phoneNumberId,
    businessAccountId: body.businessAccountId,
    accessToken: body.accessToken,
    evolutionUrl: body.evolutionUrl,
    evolutionApiKey: body.evolutionApiKey,
    evolutionInstance: body.evolutionInstance,
    gptmakerAgentId: body.gptmakerAgentId || '',
    gptmakerJwtToken: body.gptmakerJwtToken || '',
    gptmakerDirectChannel: body.gptmakerDirectChannel ?? false,
    gptmakerChannelId: body.gptmakerChannelId || existingChannelId || '',
    chatwootUrl: body.chatwootUrl || '',
    chatwootAccountId: body.chatwootAccountId || '',
    chatwootApiToken: body.chatwootApiToken || '',
    chatwootInboxId: body.chatwootInboxId || '',
    // Campos que a UI não envia: preservar (antes eram apagados a cada salvamento)
    chatwootTeamId: existing?.chatwootTeamId,
    chatwootAssigneeId: existing?.chatwootAssigneeId,
    agentRouting: existing?.agentRouting,
    chatwootBotToken: existing?.chatwootBotToken,
    chatwootBotTokenActiveIn: existing?.chatwootBotTokenActiveIn,
  }

  await saveProviderConfig(configToSave, orgId)
  return NextResponse.json({ success: true })
}
