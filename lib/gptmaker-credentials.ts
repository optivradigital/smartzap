/**
 * Credenciais GPT Maker de uma org (achado A3).
 * O token global (GPTMAKER_JWT_TOKEN) é do workspace da Optivra: uma org só pode usá-lo se
 * estiver em GPTMAKER_GLOBAL_ORGS. Sem essa variável (transição), as rotas de tráfego real
 * (webhook, chatwoot-bot) mantêm o comportamento antigo e logam; `strict` nunca cai no global.
 */
import type { ProviderConfig } from '@/lib/whatsapp-provider/types'
import { warnOnce } from '@/lib/webhook-auth'

export function resolveGptMakerCreds(
  cfg: ProviderConfig | null | undefined,
  orgId: string | null | undefined,
  { strict = false }: { strict?: boolean } = {}
): { agentId?: string; token?: string } {
  const envAgent = process.env.GPTMAKER_AGENT_ID
  const envToken = process.env.GPTMAKER_JWT_TOKEN
  const agentId = cfg?.gptmakerAgentId || undefined
  const ownToken = cfg?.gptmakerJwtToken || undefined

  if (!orgId) return { agentId: agentId || envAgent, token: ownToken || envToken } // super admin sem org
  if (ownToken) return { agentId: agentId || envAgent, token: ownToken }

  const list = process.env.GPTMAKER_GLOBAL_ORGS
  if (list === undefined) {
    if (strict) return { agentId }
    warnOnce('gptmaker-global',
      '[seg][A3] GPTMAKER_GLOBAL_ORGS não definida — orgs sem token próprio ainda usam o token GPT Maker global (proteção INATIVA). Ver docs/seguranca-webhooks-ativacao.md')
    return { agentId: agentId || envAgent, token: envToken }
  }
  const allowed = list.split(',').map(s => s.trim()).includes(orgId)
  return allowed ? { agentId: agentId || envAgent, token: envToken } : { agentId }
}
